#!/usr/bin/env python3
"""Probe the installed Pi RPC CLI against a deterministic loopback SSE provider."""

import contextlib
import json
import os
from pathlib import Path
import queue
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


EXTENSION = """
import { appendFileSync, existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

export default function (pi) {
  const trace = (event) => appendFileSync(process.env.PROBE_TRACE, event + "\\n");
  async function waitForRelease() {
    for (let remaining = 1000; remaining > 0; remaining -= 1) {
      if (existsSync(process.env.PROBE_RELEASE)) return;
      await delay(10);
    }
    throw new Error("Probe harness did not release the tool");
  }

  pi.registerTool({
    name: "probe_echo",
    label: "Echo",
    description: "Return the provided fixture label",
    parameters: {
      type: "object",
      properties: { label: { type: "string" } },
      required: ["label"],
    },
    executionMode: "sequential",
    async execute(_toolCallId, { label }) {
      trace("start:" + label);
      if (process.env.PROBE_HOLD && label === "a") await waitForRelease();
      trace("end:" + label);
      return { content: [{ type: "text", text: label }], details: {} };
    },
  });

  pi.on("session_start", (_event, ctx) => {
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom" && entry.customType === "probe-park") {
        trace("restore:" + entry.data.marker);
      }
    }
  });
  pi.on("tool_call", async (event, ctx) => {
    const label = event.input.label;
    trace("hook:" + label);
    if (!process.env.PROBE_PARK || label !== "a") return;
    if (process.env.PROBE_HOLD) await waitForRelease();
    pi.appendEntry("probe-park", { marker: "persisted decision" });
    if (process.env.PROBE_ABORT) ctx.abort();
    ctx.shutdown();
    return { block: true, reason: "Waiting on the fixture decision", terminate: true };
  });
  pi.on("agent_end", () => trace("agent_end"));
  pi.on("agent_settled", () => trace("agent_settled"));
}
"""


@contextlib.contextmanager
def provider(labels):
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            requests.append(json.loads(body))
            if len(requests) == 1 and labels:
                delta = {
                    "role": "assistant",
                    "tool_calls": [
                        {
                            "index": index,
                            "id": f"call_{label}",
                            "type": "function",
                            "function": {
                                "name": "probe_echo",
                                "arguments": json.dumps({"label": label}),
                            },
                        }
                        for index, label in enumerate(labels)
                    ],
                }
                reason = "tool_calls"
            else:
                delta = {"role": "assistant", "content": "Synthetic result"}
                reason = "stop"
            frames = [
                {"choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
                {"choices": [{"index": 0, "delta": {}, "finish_reason": reason}]},
                {
                    "choices": [],
                    "usage": {"prompt_tokens": 21, "completion_tokens": 4, "total_tokens": 25},
                },
            ]
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for frame in frames:
                frame.update(
                    id="loopback", object="chat.completion.chunk", created=1, model="fixture"
                )
                self.wfile.write(("data: " + json.dumps(frame) + "\n\n").encode())
            self.wfile.write(b"data: [DONE]\n\n")

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/v1", requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


class Pi:
    def __init__(self, directory, *args, **fixture_env):
        self.events = []
        self.replies = queue.Queue()
        self.stderr = directory / "stderr"
        env = {
            "HOME": str(directory),
            "PATH": os.environ["PATH"],
            "PROBE_TRACE": str(directory / "trace"),
            "PROBE_RELEASE": str(directory / "release"),
            **fixture_env,
        }
        executable = os.environ.get("PI_BIN") or shutil.which("pi")
        if not executable:
            raise RuntimeError("Set PI_BIN or install Pi on PATH")
        with self.stderr.open("wb") as log:
            self.process = subprocess.Popen(
                [
                    executable, "--mode", "rpc",
                    "--agent-dir", str(directory / "agent"),
                    "--session-dir", str(directory / "sessions"),
                    "--provider", "localprobe", "--model", "fixture",
                    "--no-context-files", "--no-extensions", "--no-skills",
                    "--no-prompt-templates", "--no-mcp", "--no-builtin-tools",
                    "-e", str(directory / "probe.mjs"),
                    *args,
                ],
                cwd=directory,
                env=env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=log,
                text=True,
            )

        def receive():
            for line in self.process.stdout:
                self.replies.put(line)
            self.replies.put(None)

        self.reader = threading.Thread(target=receive, daemon=True)
        self.reader.start()

    def send(self, request_id, command, **data):
        self.process.stdin.write(json.dumps({"id": request_id, "type": command, **data}) + "\n")
        self.process.stdin.flush()

    def wait_for(self, predicate):
        for event in self.events:
            if predicate(event):
                return event
        remaining = time.monotonic() + 8
        while True:
            try:
                line = self.replies.get(timeout=max(0, remaining - time.monotonic()))
            except queue.Empty:
                self.fail("Timed out while waiting for an RPC event")
            if line is None:
                self.fail("Pi terminated before the expected RPC event")
            event = json.loads(line)
            self.events.append(event)
            if predicate(event):
                return event

    def command(self, command, **data):
        self.send(command, command, **data)
        reply = self.wait_for(lambda event: event.get("id") == command)
        if not reply["success"]:
            self.fail(str(reply))
        return reply["data"]

    def settle(self):
        self.wait_for(lambda event: event["type"] == "agent_settled")

    def fail(self, message):
        raise AssertionError(f"{message}; stderr={self.stderr.read_text()}; events={self.events[-8:]}")

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        self.process.stdin.close()
        try:
            self.process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
            self.fail("Pi did not exit after receiving EOF")
        finally:
            self.reader.join(timeout=3)
            self.process.stdout.close()


@contextlib.contextmanager
def scenario(labels):
    with tempfile.TemporaryDirectory(prefix="pegas-pi-probe-") as temp, provider(labels) as (url, requests):
        directory = Path(temp)
        (directory / "agent").mkdir()
        (directory / "agent" / "models.json").write_text(
            json.dumps(
                {"providers": {"localprobe": {
                    "baseUrl": url, "api": "openai-completions",
                    "apiKey": "dummy", "models": [{"id": "fixture"}],
                }}}
            )
        )
        (directory / "probe.mjs").write_text(EXTENSION)
        yield directory, requests


def user_messages(request):
    return [
        content["text"]
        for message in request["messages"]
        if message["role"] == "user"
        for content in message["content"]
        if content["type"] == "text"
    ]


class PiRpcProbe(unittest.TestCase):
    def test_serial_tools_and_usage(self):
        with scenario(["a", "b"]) as (directory, requests), Pi(directory) as pi:
            self.assertEqual(pi.command("prompt", message="Initial")["disposition"], "started")
            pi.settle()
            self.assertEqual(
                (directory / "trace").read_text().splitlines(),
                ["hook:a", "start:a", "end:a", "hook:b", "start:b", "end:b", "agent_end", "agent_settled"],
            )
            self.assertEqual(len(requests), 2)
            usage = [
                event["message"]["usage"]
                for event in pi.events
                if event["type"] == "message_end" and event["message"]["role"] == "assistant"
            ]
            self.assertEqual([(u["input"], u["output"], u["totalTokens"]) for u in usage], [(21, 4, 25)] * 2)
            self.assertTrue(all(not u["cost"]["totalFromProvider"] for u in usage))

    def test_steer_receipt_precedes_application_and_preserves_fifo(self):
        with scenario(["a"]) as (directory, requests), Pi(directory, PROBE_HOLD="1") as pi:
            pi.command("prompt", message="Initial")
            pi.wait_for(lambda event: event["type"] == "tool_execution_start")
            for index, text in enumerate(("First correction", "Second correction")):
                request_id = f"steer-{index}"
                pi.send(request_id, "steer", message=text)
                receipt = pi.wait_for(lambda event: event.get("id") == request_id)
                self.assertEqual(receipt["data"]["disposition"], "queued")
            self.assertEqual(len(requests), 1)
            (directory / "release").touch()
            pi.settle()
            self.assertEqual(
                [user_messages(request) for request in requests],
                [["Initial"], ["Initial", "First correction"], ["Initial", "First correction", "Second correction"]],
            )

    def test_shutdown_without_abort_allows_next_tool_in_same_batch(self):
        with scenario(["a", "b"]) as (directory, requests), Pi(directory, PROBE_PARK="1") as pi:
            pi.command("prompt", message="Initial")
            pi.settle()
            self.assertEqual(pi.process.wait(timeout=3), 0)
            self.assertIn("start:b", (directory / "trace").read_text().splitlines())
            self.assertEqual(len(requests), 2)

    def test_abort_and_shutdown_park_and_preserve_history(self):
        marker = "Unique probe history marker"
        with scenario(["a", "b"]) as (directory, requests):
            with Pi(directory, PROBE_PARK="1", PROBE_ABORT="1", PROBE_HOLD="1") as pi:
                state = pi.command("get_state")
                pi.command("prompt", message=marker)
                pi.wait_for(lambda event: event["type"] == "tool_execution_start")
                receipt = pi.command("steer", message="Queued before parking")
                self.assertEqual(receipt["disposition"], "queued")
                (directory / "release").touch()
                pi.settle()
                self.assertEqual(pi.process.wait(timeout=3), 0)
                self.assertEqual((directory / "trace").read_text().splitlines(), ["hook:a", "agent_end", "agent_settled"])
                self.assertEqual(len(requests), 1)
                self.assertTrue(any(e.get("message", {}).get("stopReason") == "aborted" for e in pi.events))

            session_file = Path(state["sessionFile"])
            self.assertTrue(session_file.is_file())
            with Pi(directory, "--session-id", state["sessionId"]) as pi:
                restored = pi.command("get_state")
                messages = pi.command("get_messages")["messages"]
                self.assertEqual(restored["sessionFile"], str(session_file))
                self.assertIn(marker, json.dumps(messages))
                self.assertIn("Queued before parking", json.dumps(messages))
                self.assertIn("restore:persisted decision", (directory / "trace").read_text().splitlines())
                self.assertEqual(len(requests), 1)
                pi.command("prompt", message="Resume after approval")
                pi.settle()
                self.assertEqual(len(requests), 2)
                self.assertEqual(
                    user_messages(requests[1]),
                    [marker, "Queued before parking", "Resume after approval"],
                )

            session_file.unlink()
            with Pi(directory, "--session-id", state["sessionId"]) as pi:
                missing = pi.command("get_state")
                messages = pi.command("get_messages")["messages"]
                self.assertEqual(missing["sessionId"], state["sessionId"])
                self.assertNotEqual(missing["sessionFile"], str(session_file))
                self.assertEqual(messages, [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
