import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectSchema, RunSchema, TaskSchema, type RouterDecisionV3 } from '../packages/contracts/src/index.js';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

type Example = { text: string } & (
  { action: 'chat' } | { action: 'clarify' } |
  { action: 'create_task'; project: string | null } |
  { action: 'continue_task'; task: string; effect: 'append' | 'readback' | 'reopen' | 'derived' }
);

const examples: Example[] = [
  { text: '为什么下雨前空气闻起来会不一样？', action: 'chat' },
  { text: '聊聊，你觉得把通勤时间用来听什么比较放松？', action: 'chat' },
  { text: 'JavaScript 的闭包是什么意思？给个简单比喻。', action: 'chat' },
  { text: '你今天好，陪我随便聊两句吧。', action: 'chat' },
  { text: '给库存台账做一个盘点差异明细页，差异按仓库筛选。', action: 'create_task', project: 'project-stock' },
  { text: '配送单里新增送达超时的统计报表，按门店和周汇总。', action: 'create_task', project: 'project-ship' },
  { text: '新建个小工具，从本地 Markdown 文件里提取重复链接。', action: 'create_task', project: null },
  { text: '明天下午四点提醒我给牙医打电话。', action: 'create_task', project: null },
  { text: '帮我整理一份周末两人露营的食材采购清单，按采购区分类。', action: 'create_task', project: null },
  { text: '查一下两种家用除湿机的区别，整理成一页购买比较表。', action: 'create_task', project: null },
  { text: '报表导出的列名保留中文，再补一条空库存的测试。', action: 'continue_task', task: 'task-export', effect: 'append' },
  { text: '收货地址那边先别动接口，只补门牌号缺失的测试。', action: 'continue_task', task: 'task-address', effect: 'append' },
  { text: '导出报表那件事现在进展如何？', action: 'continue_task', task: 'task-export', effect: 'readback' },
  { text: '配送地址校验目前卡在哪里？', action: 'continue_task', task: 'task-address', effect: 'readback' },
  { text: '昨天发票归档的交付可以给我看看吗？', action: 'continue_task', task: 'task-invoice', effect: 'readback' },
  { text: '发票归档那份规则再加上跨月冲红的处理说明。', action: 'continue_task', task: 'task-invoice', effect: 'reopen' },
  { text: '民宿入住资料再查一下能不能寄存行李。', action: 'continue_task', task: 'task-hotel', effect: 'reopen' },
  { text: '搬家物品清单已验收，在这份清单基础上再加一类易碎品。', action: 'continue_task', task: 'task-move', effect: 'derived' },
  { text: '配送重试策略昨天验收了，在原方案基础上加一版人工重试入口。', action: 'continue_task', task: 'task-retry', effect: 'derived' },
  { text: '已验收的搬家物品清单的最新结果是什么？', action: 'continue_task', task: 'task-move', effect: 'readback' },
  { text: '先别改接口，补测试。', action: 'clarify' },
  { text: '把那件事继续处理一下。', action: 'clarify' },
];

const states = [
  ['export', '库存报表导出', 'project-stock', 'running', false, '正在开发导出和 CSV 格式测试。'],
  ['address', '配送地址校验', 'project-ship', 'running', false, '正在校验门牌号和地址格式。'],
  ['invoice', '发票归档规则', null, 'completed', false, '交付发票按月分类的归档规则。'],
  ['hotel', '周末民宿入住资料', null, 'completed', false, '交付入住时间、门牌号和退房指引。'],
  ['move', '搬家物品清单', null, 'completed', true, '已验收的房间分区物品清单。'],
  ['retry', '配送重试策略', 'project-ship', 'completed', true, '已验收的失败重试及退避策略。'],
] as const;

function seed(tasks: TaskRepository, projects: ProjectRepository) {
  const at = '2026-12-01T08:00:00.000Z';
  for (const [id, name] of [['project-stock', '库存台账'], ['project-ship', '配送单']]) {
    projects.upsert(ProjectSchema.parse({ id, name, defaultExecutor: 'pi', createdAt: at, updatedAt: at }));
  }
  for (const [key, title, projectId, status, accepted, summary] of states) {
    const id = `task-${key}`;
    const runId = `run-${key}`;
    tasks.insertTask(TaskSchema.parse({ id, title, projectId, status, intent: title, clarifiedGoal: null, executorId: 'pi',
      workspaceMode: { kind: 'none' }, mergedAt: accepted ? at : null, reopenedCount: 0, upstreamTaskIds: [], activeRunId: runId,
      createdAt: at, updatedAt: at }));
    tasks.insertRun(RunSchema.parse({ id: runId, taskId: id, executorId: 'pi', status: status === 'completed' ? 'succeeded' : 'running',
      pgid: null, leaseExpiresAt: null, branchName: null, worktreePath: null, worktreeCleanedAt: null, executorSessionRef: null,
      contextSnapshotPath: null, summary, errorMessage: null, startedAt: at, finishedAt: status === 'completed' ? at : null, createdAt: at }));
  }
}

async function verify(example: Example, home: string, binding: { baseUrl: string; model: string; apiKey: string }) {
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: randomUUID(), PEGAS_V3_PI_RPC: '1' });
  const tx = new TransactionManager(':memory:');
  const ops = new OpsRepository(tx);
  const projects = new ProjectRepository(tx);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const settings = new SettingsService(ops, { PEGAS_LLM_BASE_URL: binding.baseUrl, PEGAS_LLM_MODEL: binding.model, PEGAS_LLM_API_KEY: binding.apiKey });
  seed(tasks, projects);
  const { server } = createApiServer({ config, tx, ops, tasks, projects, settings, executors: new ExecutorRegistry(), sse: new SseHub() });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const send = async (path: string, body: object) => {
      const response = await fetch(origin + path, { method: 'POST',
        headers: { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(45_000) });
      return response.json();
    };
    const attachment = example.action === 'clarify'
      ? (await send('/v1/uploads', { filename: '待补测试.txt', base64: Buffer.from('公开验收样例').toString('base64') })).attachment : null;
    const count = () => Number(tx.db.prepare('SELECT COUNT(*) AS count FROM runs').get()?.count);
    const before = count();
    const body = { text: example.text, mode: 'auto', clientMessageId: randomUUID(), attachments: attachment ? [{ id: attachment.id }] : [] };
    const receipt = await send('/v1/messages', body);
    const trace: { stage?: number; decision?: RouterDecisionV3; parseError?: string; overriddenBy?: string } | undefined = receipt.routerTrace;
    const decision = trace?.decision;
    const confidence = decision?.confidence;
    const action = decision?.action;
    const selected = decision?.action === 'continue_task' ? decision.taskId : decision?.action === 'create_task' ? decision.projectId : null;
    const expectedTarget = example.action === 'continue_task' ? example.task : example.action === 'create_task' ? example.project : null;
    const event = receipt.originEventId ? tasks.getTimelineEventById(receipt.originEventId) : null;
    const classified = trace?.stage === 1 && !trace.parseError && (example.action === 'clarify'
      ? typeof confidence === 'number' && (confidence < 0.72 || trace.overriddenBy === 'unresolved_followup')
      : action === example.action && selected === expectedTarget);
    let effect = false;
    if (example.action === 'clarify') {
      const replay = await send('/v1/messages', body);
      effect = !!receipt.clarificationId && replay.clarificationId === receipt.clarificationId && count() === before
        && event?.content.includes(example.text) === true
        && (event.metadata.attachments as Array<{ id: string }> | undefined)?.[0]?.id === attachment.id;
    } else if (example.action === 'chat') {
      const usage = tx.db.prepare("SELECT model FROM usage_records WHERE source = 'chat'").get();
      effect = receipt.route === 'chat' && !receipt.clarificationId && count() === before && usage?.model === binding.model
        && typeof receipt.reply === 'string' && receipt.reply !== '(empty response)' && receipt.reply.trim().length > 0;
    } else if (example.action === 'create_task') {
      effect = receipt.route === 'task' && receipt.task?.projectId === example.project && count() === before + 1;
    } else if (example.effect === 'readback') {
      effect = receipt.task?.id === example.task && event?.metadata.routedTo === 'task_readback' && !!receipt.reply && count() === before;
    } else if (example.effect === 'append') {
      effect = receipt.task?.id === example.task && receipt.followUpMode === 'append' && count() === before;
    } else if (example.effect === 'reopen') {
      effect = receipt.task?.id === example.task && count() === before + 1;
    } else {
      effect = receipt.task?.upstreamTaskIds.includes(example.task) && receipt.task.id !== example.task && count() === before + 1;
    }
    return { stage: trace?.stage, action, confidence, override: trace?.overriddenBy, selected, classified, effect: effect === true,
      outcome: receipt.clarificationId ? 'clarification' : event?.metadata.routedTo ?? receipt.error ?? receipt.route };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    tx.close();
  }
}

const { PEGAS_ROUTER_PROBE_BASE_URL: baseUrl, PEGAS_ROUTER_PROBE_MODEL: model, PEGAS_ROUTER_PROBE_API_KEY: apiKey = '' } = process.env;
if (!baseUrl || !model) throw new Error('Set PEGAS_ROUTER_PROBE_BASE_URL and PEGAS_ROUTER_PROBE_MODEL to the approved OpenAI Chat binding.');
const home = await mkdtemp(join(tmpdir(), 'pegas-router-corpus-'));
try {
  let classified = 0;
  let effects = 0;
  let clarifications = 0;
  for (const [index, example] of examples.entries()) {
    const outcome = await verify(example, home, { baseUrl, model, apiKey });
    console.log(JSON.stringify({ case: index + 1, expected: example.action, ...outcome }));
    if (example.action === 'clarify') clarifications += Number(outcome.classified && outcome.effect);
    else {
      classified += Number(outcome.classified);
      effects += Number(outcome.effect);
    }
  }
  console.log(JSON.stringify({ model, protocol: 'openai-chat', classified, effects, clarifications }));
  if (classified < 19 || effects < 20 || clarifications < 2) process.exitCode = 1;
} finally {
  await rm(home, { recursive: true, force: true });
}
