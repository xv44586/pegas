import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import { assertSafeProviderUrl } from './llm-client.js';

export interface AsrProvider {
  healthCheck(): Promise<{ ok: boolean; detail?: string }>;
  transcribe(audioFilePath: string, mimeType: string): Promise<{ text: string; durationSec?: number }>;
}

export class OpenAiCompatibleAsrProvider implements AsrProvider {
  readonly #baseUrl: URL;

  constructor(
    baseUrl: string,
    private readonly apiKey: string,
    private readonly model: string,
    private readonly ops: OpsRepository,
  ) {
    this.#baseUrl = assertSafeProviderUrl(baseUrl);
  }

  async healthCheck(): Promise<{ ok: boolean; detail?: string }> {
    try {
      const url = new URL('models', this.#baseUrl.href.endsWith('/') ? this.#baseUrl.href : `${this.#baseUrl.href}/`);
      const res = await fetch(url, { redirect: 'error', headers: { authorization: `Bearer ${this.apiKey}` } });
      return res.ok ? { ok: true, detail: `ASR model ${this.model} ready` } : { ok: false, detail: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : 'ASR unreachable' };
    }
  }

  async transcribe(audioFilePath: string, mimeType: string): Promise<{ text: string; durationSec?: number }> {
    const endpoint = new URL('audio/transcriptions', this.#baseUrl.href.endsWith('/') ? this.#baseUrl.href : `${this.#baseUrl.href}/`);
    const bytes = readFileSync(audioFilePath);
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: mimeType }), basename(audioFilePath));
    form.append('model', this.model);

    const res = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: `Bearer ${this.apiKey}` },
      body: form,
    });
    if (!res.ok) throw new Error(`ASR failed with HTTP ${res.status}`);
    const payload = (await res.json()) as { text?: string; duration?: number };
    const text = (payload.text ?? '').trim();
    this.ops.recordUsage({
      source: 'asr',
      projectId: null,
      taskId: null,
      runId: null,
      executorId: null,
      provider: 'asr',
      model: this.model,
      inputTokens: 0,
      outputTokens: text.length,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      estimatedCostUsd: Number((((payload.duration ?? 10) / 60) * 0.006).toFixed(5)),
    });
    return { text, durationSec: payload.duration };
  }
}
