import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import type { ExtensionAPI, ExtensionContext, MessageEndEvent, MessageUpdateEvent } from '@earendil-works/pi-coding-agent';

type Target = { provider: string; baseUrl: string };
type Model = Target & { id: string; api: string };
type Failure = {
  role: string; stopReason: string; provider: string; model: string; api: string;
  errorMessage?: string; errorStatus?: number; errorId?: number; errorClassificationMessage?: string;
  rawStopReason?: string;
  timestamp?: number;
  content: { type: string; text?: string }[];
};

export function readTarget(): Target | undefined {
  try {
    const file = join(homedir(), '.config', 'pi-turn-limit-recovery.json');
    const { provider, baseUrl } = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof provider !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(provider) ||
        typeof baseUrl !== 'string' || !/^https?:\/\/[^/\s?#\\][^\s?#\\]*$/.test(baseUrl)) return;
    const url = new URL(baseUrl);
    if (url.username || url.password || url.search || url.hash) return;
    return { provider, baseUrl: baseUrl.replace(/\/$/, '') };
  } catch {
    // No implicit all-provider mode when the local allowlist is absent or invalid.
    return;
  }
}

function matchesTarget(target: Target, model?: Model): model is Model {
  return model?.provider === target.provider && model.api === 'openai-completions' &&
    (model.baseUrl === target.baseUrl || model.baseUrl === target.baseUrl + '/');
}

const TURN_LIMIT_CODE = /(?:^|[^a-z0-9_])session_turn_limit_exceeded(?:$|[^a-z0-9_])/i;
const COMPACTION_GUIDANCE = /(?:\brun|\benter|请输入|输入)\s*\/compact\b/i;
const TURN_LIMIT_NOTICE = /(?:reached|hit)\s*(?:the\s*)?\d+\s*(?:model\s*)?turns?(?:\s*limit)?|\d+\s*(?:model\s*)?(?:turns?|轮)[\s\S]{0,100}(?:limit|上限)|(?:limit|上限)[\s\S]{0,100}\d+\s*(?:model\s*)?(?:turns?|轮)/i;
const HISTORY_REGRESSION = 'session_turn_limit_exceeded · invalid_request_error · session history turn regression detected; history-rewriting proxies are not supported, please use /compact';

function turnLimitHint(text: string): 'compact' | 'regression' | undefined {
  if (!TURN_LIMIT_CODE.test(text)) return;
  if (COMPACTION_GUIDANCE.test(text) && TURN_LIMIT_NOTICE.test(text)) return 'compact';
  if (!text.includes(HISTORY_REGRESSION)) return;
  if (text.startsWith('400: {')) {
    try {
      const error: unknown = JSON.parse(text.slice(5));
      if (typeof error === 'object' && error !== null && 'message' in error && error.message === HISTORY_REGRESSION &&
          'type' in error && error.type === 'upstream_error' && 'code' in error && error.code === 'upstream_400') return 'regression';
    } catch {
      return;
    }
  } else if (text.replace(/^400 /, '').replace(/(?: \(type=upstream_error code=upstream_400\))?(?:\r?\nraw-http-request=[^\r\n]+)?$/, '') === HISTORY_REGRESSION) {
    return 'regression';
  }
}

function hasTurnLimitGuidance(text: string): boolean {
  return turnLimitHint(text) === 'compact';
}

const SITE_ERROR = /^站点出错了，请稍后重试；多次出现请联系管理员。\s*[（(]请求ID[：:]\s*[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}[）)]$/i;

const BUSY = /^(?:账号并发窗口已满，请稍后重试或提高并发上限|无可用账号，请稍后重试|gateway_concurrency_limit · response\.failed · Concurrency limit exceeded for account, please retry later)$/i;
const H2 = /^(?:upstream_http2_stream_error · )?Upstream HTTP\/2 stream failed$/i;
const MODEL_PAUSED = /^400 invalid_request_error · ([a-z0-9][a-z0-9._/-]*) 暂停供应，恢复时间另行通知，请先切换到 ([a-z0-9][a-z0-9._/-]*) 继续使用（Codex 输入 \/model）。 \1 is paused until further notice; please switch to \2\. \(type=upstream_error param=upstream_400\)(?:\r?\nraw-http-request=[^\r\n]+)?$/;
const INTERRUPTED = /^Generation did not complete: the upstream response was interrupted\. This site started transmitting a response, but it may contain only status information\. No automatic retry was made after that to avoid duplicate output or tool execution\. Check existing content and tool execution status before retrying\. \(request id: [a-z0-9_-]{16,80}\)$/i;
const GATEWAY = /^(?:HTTP )?(52[01245]|530)(?:[ :]+Upstream returned status \1(?: \(type=upstream_error param=upstream_\1\))?|: \{"code":"upstream_\1","message":"Upstream returned status \1","type":"upstream_error"\})?$/i;
const RESUME_DELAYS = [3000, 5000, 8000, 10000, 10000, 10000];
const RESUME_PROMPT = 'Continue from the interrupted response. Keep completed work and do not repeat text or actions already delivered.';
const MAX_HINTS = { probe: 1, retry: 3, relay: 3, capacity: 6, resume: RESUME_DELAYS.length } as const;
const DIRECT_REASONS = { regression: '历史轮次回退', group: '上游账号组暂无支持当前模型的账号（404）' };
type DirectRetry = keyof typeof DIRECT_REASONS;
type RecoveryHint = keyof typeof MAX_HINTS | 'compact' | DirectRetry | undefined;
type Host = 'pi' | 'omp';

export function classify(target: Target, model: Model | undefined, message: Failure, host: Host = 'pi') {
  if (!Array.isArray(message.content) || message.content.some(block =>
    block?.type !== 'thinking' && !(block?.type === 'text' && typeof block.text === 'string' && !block.text.trim()))) return;
  return classifyError(target, model, message, host);
}

// OMP 19.6.1 encodes Class | Transient separately from HTTP status codes.
const OMP_TRANSIENT = 0x1000 | 0x20000;
const UPSTREAM_FAILED = /^(?:upstream_error · )?Upstream request failed$/;
const PREMATURE = 'Upstream stream ended prematurely; safe to retry';

function isTransientUpstream(message: Failure, text: string) {
  return message.errorStatus === 502
    ? message.errorId === OMP_TRANSIENT && text === `${PREMATURE} (status 502)`
    : message.errorStatus === undefined && UPSTREAM_FAILED.test(text);
}

function isGroupRejection(text: string, model: string, host: Host): boolean {
  const detail = `Model "${model}" is not supported by any configured account in this group`;
  const notice = `model_not_found · ${detail}`;
  if (host === 'omp') {
    return text === `404 ${notice} (type=upstream_error code=upstream_404)` ||
      text === `404 ${notice} (type=upstream_error param=upstream_404)` ||
      text === `404 ${detail} (type=upstream_error param=upstream_404 code=model_not_found)`;
  }
  if (!text.startsWith('404: {')) return false;
  try {
    const error: unknown = JSON.parse(text.slice(5));
    if (typeof error !== 'object' || !error || !('type' in error) || error.type !== 'upstream_error' ||
        !('message' in error)) return false;
    const code = 'code' in error ? error.code : undefined;
    const param = 'param' in error ? error.param : undefined;
    if (param === 'upstream_404' && code === 'model_not_found') return error.message === detail;
    return error.message === notice && ((code === 'upstream_404' && param == null) ||
      (param === 'upstream_404' && code == null));
  } catch {
    return false;
  }
}

function classifyError(target: Target, model: Model | undefined, message: Failure, host: Host, committed = false): RecoveryHint {
  if (!matchesTarget(target, model) || message.provider !== model.provider || message.model !== model.id ||
      message.api !== model.api || message.role !== 'assistant' || message.stopReason !== 'error') return;
  const text = message.errorMessage?.trim();
  if (!text || /context_length_exceeded|rate.limit|insufficient_quota|quota exceeded|invalid.api.key|permission denied|余额不足|额度不足|\b(?:401|402|403|429)\b|retry (?:budget exhausted|cancelled|failed)/i.test(text)) return;
  const status = message.errorStatus;
  if (message.errorClassificationMessage && message.errorClassificationMessage !== text) return;
  const http2 = host === 'omp' && H2.test(text);
  if (committed || http2) {
    if (host !== 'omp' || message.rawStopReason != null ||
        (message.errorId !== undefined && message.errorId !== 0 && message.errorId !== OMP_TRANSIENT) ||
        (http2 ? status !== undefined : !isTransientUpstream(message, text)) || !Array.isArray(message.content)) return;
    // classify() already checked uncommitted content. OMP needs a retry hint
    // for HTTP/2 even when the stream failed before the first visible token.
    if (!committed) return 'resume';
    let visible = false;
    let tool = false;
    for (const block of message.content) {
      if (block?.type === 'text' && typeof block.text === 'string') visible ||= !!block.text.trim();
      else if (block?.type === 'toolCall') tool = true;
      else if (block?.type !== 'thinking') return;
    }
    return visible || (http2 && tool) ? 'resume' : undefined;
  }
  if (text.startsWith('404') && message.rawStopReason == null) {
    const matchesStatus = host === 'omp' ? status === 404 && message.errorId === 404 :
      (status === undefined || status === 404) && (!message.errorId || message.errorId === 404);
    if (matchesStatus && isGroupRejection(text, model.id, host)) return 'group';
    return;
  }
  if (host === 'omp' && message.rawStopReason == null) {
    if (status === 400 && message.errorId === 400 && MODEL_PAUSED.exec(text)?.[1] === model.id) return 'relay';
    if (status === undefined && !message.errorId && text === 'bad_response_status_code · openai_error') return 'relay';
  }
  if ((status === undefined || status === 400) && (!message.errorId || message.errorId === 400) &&
      !/^(?:HTTP\s+)?(?!400\b)[45]\d\d\b/i.test(text)) {
    const hint = turnLimitHint(text);
    if (hint) return hint;
  }

  // A structured native classification takes precedence over a textual hint.
  const gateway = GATEWAY.exec(text);
  if (gateway) {
    const code = Number(gateway[1]);
    if ((status !== undefined && status !== code) || (message.errorId && message.errorId !== code)) return;
    if (host === 'pi' && [520, 524, 525].includes(code)) return;
    return 'retry';
  }
  if (status !== undefined || message.errorId) return;
  if (BUSY.test(text)) return 'capacity';
  if (SITE_ERROR.test(text) || text === PREMATURE) return 'retry';
  if (host === 'omp' && text === 'Stream ended without finish_reason') return 'retry';
  if (text === '请求 OpenAI Responses API 失败' || INTERRUPTED.test(text)) return 'probe';
}

// A summary or a different error is not progress. Only a completed model turn starts a new step.
export class RecoveryWindow {
  private consecutive = 0;
  private compacted = false;
  private hints = 0;
  private readonly direct: Partial<Record<DirectRetry, { attempt: number; limit: number }>> = {};

  constructor(private readonly random = Math.random) {}

  progress() {
    this.consecutive = 0;
    this.compacted = false;
    this.direct.regression = this.direct.group = undefined;
  }

  nextDirect(reason: DirectRetry) {
    const retry = this.direct[reason] ??= { attempt: 0, limit: 20 + Math.floor(this.random() * 31) };
    if (retry.attempt >= retry.limit) return;
    return { attempt: ++retry.attempt, limit: retry.limit };
  }

  decide(action: Exclude<RecoveryHint, DirectRetry>, limit = Infinity) {
    if (action === 'compact') {
      if (this.compacted) return;
      this.compacted = true;
      return 'compact';
    }
    this.consecutive++;
    if (!action || this.consecutive > Math.min(MAX_HINTS[action], limit) || this.hints >= 12) return;
    this.hints++;
    return 'retry';
  }
}

async function waitForDirectRetry(reason: DirectRetry, budget: RecoveryWindow, baseDelayMs: number, signal: AbortSignal | undefined,
    ui: { notify(message: string, level: 'warning'): void }) {
  const retry = budget.nextDirect(reason);
  const label = DIRECT_REASONS[reason];
  if (!retry) {
    ui.notify(`${label}，已达到本轮重试上限。未压缩上下文。`, 'warning');
    return false;
  }
  const delay = Math.min(10000, Math.max(1, baseDelayMs) * (2 ** Math.min(3, retry.attempt - 1)));
  ui.notify(`${label}，保留原上下文，${Math.ceil(delay / 1000)} 秒后重试 ${retry.attempt}/${retry.limit}。按 Esc 取消。`, 'warning');
  try {
    await wait(delay, undefined, { signal });
    return !signal?.aborted;
  } catch (error) {
    if (signal?.aborted) return false;
    throw error;
  }
}

function hasOutput(event: { type: string; delta?: string; content?: string }) {
  return event.type.startsWith('toolcall_') || event.type.startsWith('image_') ||
    (event.type === 'text_delta' && !!event.delta?.trim()) || (event.type === 'text_end' && !!event.content?.trim());
}

function normalized<T extends Failure>(message: T, action: 'retry' | 'compact'): T {
  const hint = action === 'retry' ? 'Service temporarily unavailable' : 'context_length_exceeded';
  return { ...message, errorMessage: `${hint}: ${message.errorMessage}` };
}

export default function turnLimitRecovery(pi: ExtensionAPI | OmpAPI) {
  const target = readTarget();
  if (!target) return;
  if ('pi' in pi) return installOmp(pi, target);
  installPi(pi, target);
}

type PiAssistant = Extract<MessageEndEvent['message'], { role: 'assistant' }>;

// Pi ends an errored turn before dispatching its tools. Require a live, unfinished
// local call as well as that host guarantee. Never save or run its argument bytes.
class PiTurn {
  started?: number;
  committed = false;
  blocked = false;
  private draft?: { index: number; id: string; name: string; sawArguments: boolean };

  observe(event: MessageUpdateEvent['assistantMessageEvent']) {
    if (this.blocked) return;
    const output = hasOutput(event);
    this.committed ||= output;
    if (event.type === 'toolcall_start') {
      const block = event.partial?.content?.[event.contentIndex];
      if (this.started === undefined || this.draft || block?.type !== 'toolCall' ||
          typeof block.id !== 'string' || !block.id.trim() ||
          !['read', 'edit', 'write'].includes(block.name)) {
        this.blocked = true;
        return;
      }
      this.draft = { index: event.contentIndex, id: block.id, name: block.name, sawArguments: false };
    } else if (event.type === 'toolcall_delta') {
      const block = event.partial?.content?.[event.contentIndex];
      if (!this.draft || event.contentIndex !== this.draft.index || block?.type !== 'toolCall' ||
          block.id !== this.draft.id || block.name !== this.draft.name) this.blocked = true;
      else if (event.delta) this.draft.sawArguments = true;
    } else if (event.type === 'toolcall_end' || event.type.startsWith('image_') ||
        (this.draft && output)) this.blocked = true;
  }

  canRegenerate(pi: ExtensionAPI, ctx: ExtensionContext, message: PiAssistant): boolean {
    const draft = this.draft;
    if (!draft?.sawArguments || message.timestamp !== this.started ||
        message.rawStopReason !== undefined || !Array.isArray(message.content) ||
        draft.index !== message.content.length - 1) return false;
    const call = message.content[draft.index];
    if (call?.type !== 'toolCall' || call.id !== draft.id || call.name !== draft.name ||
        call.namespace !== undefined || call.argumentsError !== undefined ||
        typeof call.arguments?.path !== 'string' || !call.arguments.path.trim()) return false;
    if (message.content.slice(0, -1).some(b => b?.type !== 'thinking' &&
        !(b?.type === 'text' && typeof b.text === 'string'))) return false;
    try {
      const source = pi.getAllTools().find(t => t.name === call.name)?.sourceInfo;
      if (source?.source !== 'builtin' || source.path !== `builtin:${call.name}` ||
          !pi.getActiveTools().includes(call.name)) return false;
      // message_end precedes persistence. A matching call or result on the branch
      // already belongs to an earlier attempt and makes this ID ambiguous.
      return !ctx.sessionManager.getBranch().some(entry => {
        if (entry.type !== 'message') return false;
        const m = entry.message;
        return (m.role === 'toolResult' && m.toolCallId === call.id) ||
          (m.role === 'assistant' && m.content.some(b => b.type === 'toolCall' && b.id === call.id));
      });
    } catch { return false; }
  }
}

export function installPi(pi: ExtensionAPI, target: Target) {
  let budget = new RecoveryWindow();
  let turn = new PiTurn();
  let pending: { model: string; timestamp: number; kind: 'compact' | DirectRetry } | undefined;
  pi.on('agent_settled', () => { budget = new RecoveryWindow(); pending = undefined; turn = new PiTurn(); });
  pi.on('turn_start', () => { turn = new PiTurn(); });
  pi.on('message_start', ({ message }) => {
    if (message.role === 'toolResult') turn.blocked = true;
    if (message.role !== 'assistant') return;
    if (turn.started !== undefined) turn.blocked = true;
    turn.started = message.timestamp;
  });
  pi.on('message_update', ({ assistantMessageEvent }) => turn.observe(assistantMessageEvent));
  const blockReplay = () => { turn.blocked = true; };
  pi.on('tool_execution_start', blockReplay);
  pi.on('tool_execution_update', blockReplay);
  pi.on('tool_execution_end', blockReplay);
  pi.on('tool_call', blockReplay);
  pi.on('tool_result', blockReplay);
  // Once native compaction starts, it owns the result, including cancellation or failure.
  pi.on('session_before_compact', () => { pending = undefined; });
  pi.on('message_end', ({ message }, ctx) => {
    pending = undefined;
    if (message.role === 'toolResult') blockReplay();
    if (message.role !== 'assistant' || !matchesTarget(target, ctx.model)) return;
    if (message.stopReason !== 'error') {
      if (message.stopReason === 'toolUse' || message.stopReason === 'stop') budget.progress();
      return;
    }
    if (turn.blocked || ctx.signal?.aborted || ctx.hasPendingMessages()) return;
    let hint: RecoveryHint;
    if (turn.committed) {
      if (!SITE_ERROR.test(message.errorMessage?.trim() ?? '') ||
          classifyError(target, ctx.model, message, 'pi') !== 'retry' || !turn.canRegenerate(pi, ctx, message)) return;
      hint = 'probe'; // One native retry from the last valid state, within the shared budget.
    } else {
      hint = classify(target, ctx.model, message);
    }
    if (!hint) return;
    const { retry, compaction } = pi.getSettings();
    if (hint === 'regression' || hint === 'group') {
      if (retry?.enabled === false || retry?.maxRetries === 0) return;
      const window = budget;
      return waitForDirectRetry(hint, window, retry?.baseDelayMs ?? 2000, ctx.signal, ctx.ui).then(ready => {
        if (ready && budget === window && !ctx.hasPendingMessages()) {
          pending = { kind: hint, model: message.model, timestamp: message.timestamp };
        }
      });
    }
    if (hint === 'compact' && compaction?.enabled === false) return;
    const action = budget.decide(hint, retry?.enabled === false ? 0 : retry?.maxRetries);
    if (!action) return;
    if (action === 'retry') return { message: normalized(message, action) };
    pending = { kind: 'compact', model: message.model, timestamp: message.timestamp };

    return { message: normalized(message, action) };
  });

  pi.on('agent_before_settle', async (event, ctx) => {
    const failure = pending;
    pending = undefined;
    const model = ctx.model;
    if (!failure || event.outcome !== 'error' || event.continue || event.entries.length ||
        !matchesTarget(target, model) || failure.model !== model.id || ctx.signal?.aborted || ctx.hasPendingMessages()) return;
    const entries = event.context.contextEntries;
    const tail = entries.at(-1)?.sourceEntry;
    if (failure.kind !== 'compact') {
      // Omit only this failed assistant reply, just as Pi does for its native retries.
      const { retry } = pi.getSettings();
      if (retry?.enabled === false || retry?.maxRetries === 0 || tail?.type !== 'message' || tail.message.role !== 'assistant' ||
          tail.message.timestamp !== failure.timestamp || classify(target, model, tail.message) !== failure.kind) return;
      return { entries: [{ type: 'context_edit' as const, targetId: tail.id, replacement: null }], continue: true };
    }
    // Pi may omit the overflow reply but find no cut point in a short history.
    if (pi.getSettings().compaction?.enabled === false || tail?.type !== 'context_edit' || tail.replacement !== null) return;
    const failed = entries.find(e => e.sourceEntry.id === tail.targetId)?.sourceEntry;
    if (failed?.type !== 'message' || failed.message.role !== 'assistant' ||
        failed.message.timestamp !== failure.timestamp || failed.message.stopReason !== 'error' ||
        !hasTurnLimitGuidance(failed.message.errorMessage ?? '')) return;

    // Keep the latest request and its results intact. When one tool loop alone
    // hit the cap, keep the last call together with all of its results.
    let cut = entries.findLastIndex(e => e.messages.some(m => m.role === 'user'));
    const hasAssistant = () => entries.slice(0, cut).some(e => e.messages.some(m => m.role === 'assistant'));
    if (cut < 0 || !hasAssistant()) {
      cut = entries.findLastIndex(e => e.messages.some(m => m.role === 'assistant' && m.stopReason === 'toolUse'));
    }
    if (cut < 0 || !hasAssistant() || !event.context.canContinue) return;
    const history = entries.slice(0, cut).flatMap(e => e.messages).filter(m => m.role !== 'system');
    const timeout = AbortSignal.timeout(120_000);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
    try {
      const { generateSummaryWithUsage } = await import('@earendil-works/pi-coding-agent');
      const result = await generateSummaryWithUsage(history, model, undefined, undefined, undefined,
        signal, 'Preserve the active task, constraints and completed actions. Do not repeat completed work.',
        undefined, undefined, (m, context, options) => ctx.modelRegistry.streamSimple(m, context, options));
      if (!result.text.trim() || signal.aborted) throw new Error('Incomplete summary');
      if (ctx.hasPendingMessages() || !matchesTarget(target, ctx.model) || ctx.model.id !== failure.model ||
          pi.getSettings().compaction?.enabled === false) return;
      return {
        entries: [{ type: 'compaction' as const, summary: result.text, usage: result.usage,
          firstKeptEntryId: entries[cut].sourceEntry.id, details: { reason: 'session_turn_limit_exceeded' } }],
        continue: true,
      };
    } catch {
      ctx.ui.notify('轮次超限，生成摘要失败。已停止自动续跑。', 'error');
    }
  });
}

export { hasTurnLimitGuidance };

// OMP supplies these interfaces at runtime, including in its standalone binary.
// Do not import Pi runtime values in OMP or require OMP packages in Pi.
type StreamEvent = { type: string; reason?: string; error?: Failure; delta?: string; content?: string };
interface OmpStream extends AsyncIterable<StreamEvent> {
  push(event: StreamEvent): void;
  end(): void;
  fail(error: unknown): void;
  forwardLocalWorkFrom(source: OmpStream | undefined): void;
}
type Stream = (model: Model, context: { tools?: unknown[]; messages: unknown[] }, options: {
  sessionId?: string; signal?: AbortSignal; prewarm?: boolean;
  onPayload?: (payload: unknown, model?: Model, signal?: AbortSignal) => unknown;
}) => OmpStream;
interface OmpContext {
  agent: { kind: string };
  models: { current(): Model | undefined };
  modelRegistry: {
    getProviderModels(provider: string): Model[];
    subscribeMirror(listener: (batch: { changes: { kind: string }[] }) => void): {
      snapshot: { changes: { kind: string; name: string }[] };
      unsubscribe(): void;
    };
  };
  sessionManager: {
    getSessionId(): string;
    getBranch(): { id: string; type: string; message?: { role: string } }[];
  };
  hasPendingMessages(): boolean;
  ui: { notify(message: string, level: string): void };
}
type OmpSettings = { getProvenance(handle: unknown): string };
interface OmpAPI {
  pi: { settings: OmpSettings | { settings: OmpSettings } };
  on(event: 'before_agent_start' | 'session_switch' | 'session_shutdown' | 'agent_end', handler: () => void): void;
  on(event: 'before_agent_start', handler: (event: { prompt: string }) => void): void;
  on(event: 'auto_compaction_start', handler: (event: { action: string }) => void): void;
  on(event: 'session_start', handler: (event: unknown, ctx: OmpContext) => void): void;
  on(event: 'session_stop', handler: (event: {
    session_id: string; signal: AbortSignal; last_assistant_message?: Failure;
  }, ctx: OmpContext) => { continue: true; additionalContext: string } | undefined): void;
  registerProvider(provider: string, config: { stream: Stream }): void;
}

// A second registration can displace *all* runtime overrides from the previous
// owner. Inspect names only and release the mirror subscription immediately.
function unclaimed(registry: OmpContext['modelRegistry'], provider: string) {
  try {
    const mirror = registry.subscribeMirror(() => {});
    try {
      return !mirror.snapshot.changes.some(c => c.kind === 'register' && c.name === provider);
    } finally { mirror.unsubscribe(); }
  } catch { return false; }
}

// A short history may fit entirely in the kept tail. Preview the host's own
// split before reducing the in-memory tail for one overflow pass. Skip if the
// latest task and its results would be split or a runtime override already exists.
async function shortHistorySupport(omp: OmpAPI) {
  // @ts-ignore OMP-only modules provided by the executable.
  const { Tokenizer, prepareCompaction } = await import('@oh-my-pi/pi-agent-core');
  // @ts-ignore OMP-only virtual module.
  const { resolveModelCompactionSettings } = await import('@oh-my-pi/pi-coding-agent/session/model-compaction-threshold');
  // @ts-ignore OMP-only virtual module.
  const { lookup } = await import('@oh-my-pi/pi-coding-agent/config/registry');
  const keep = lookup('compaction.keepRecentTokens');
  let restore: (() => void) | undefined;
  const reset = () => { restore?.(); restore = undefined; };
  // At context-full start OMP has already captured the settings for this pass.
  omp.on('auto_compaction_start', e => { if (e.action === 'context-full') reset(); });
  for (const event of ['agent_end', 'session_shutdown', 'session_switch', 'before_agent_start'] as const) {
    omp.on(event, reset);
  }
  return (ctx: OmpContext, model: Model, messages: unknown[]) => {
    const scope = omp.pi.settings;
    const store = 'settings' in scope ? scope.settings : scope;
    if (restore || !store?.getProvenance || store.getProvenance(keep) === 'runtime') return;
    const settings = resolveModelCompactionSettings(scope, model);
    if (!settings.enabled || !settings.autoContinue || settings.experimentalContextManagement) return;
    const entries = ctx.sessionManager.getBranch();
    const user = entries.findLast(e => e.type === 'message' && e.message?.role === 'user');
    if (!user) return;
    const tokenizer = new Tokenizer(model);
    if (prepareCompaction(entries, settings, model, tokenizer)) return;
    const tokens = tokenizer.countMessages(messages);
    let size = Math.min(settings.keepRecentTokens - 1, Math.floor(tokens * 0.75));
    if (!Number.isSafeInteger(size) || size < 1) return;
    const preview = (keepRecentTokens: number) => prepareCompaction(entries, { ...settings, keepRecentTokens }, model, tokenizer);
    let plan = preview(size);
    // Request overhead can exceed the history itself. Preview a smaller tail before giving up.
    if (!plan && size > 1) {
      size = Math.floor(size / 2);
      plan = preview(size);
    }
    if (!plan?.recentEntryIds.includes(user.id) || !plan.messagesToSummarize.some(
      (m: { role: string }) => m.role === 'assistant')) return;
    keep.override(scope, size);
    const timer = setTimeout(reset, 30_000);
    timer.unref();
    restore = () => {
      clearTimeout(timer);
      if (keep.get(scope) === size) keep.clearOverride(scope);
    };
  };
}

async function forward(source: OmpStream, output: OmpStream, transform: (error: Failure, committed: boolean) => Failure | DirectRetry,
    retry: (reason: DirectRetry) => Promise<OmpStream | undefined>, onProgress: () => void) {
  let committed = false;
  let started = false;
  try {
    attempts: for (;;) {
      output.forwardLocalWorkFrom(source);
      for await (const event of source) {
        committed ||= hasOutput(event);
        if (event.type === 'done' && (event.reason === 'toolUse' || event.reason === 'stop')) onProgress();
        if (event.type === 'error' && event.reason === 'error' && event.error) {
          const error = transform(event.error, committed);
          // Only a pre-stream rejection can be retried without duplicating events.
          if (typeof error === 'string' && !started) {
            const next = await retry(error);
            if (next) {
              source = next;
              continue attempts;
            }
          }
          output.push(typeof error === 'string' ? event : { ...event, error });
        } else {
          started = true;
          output.push(event);
        }
      }
      break;
    }
    output.end();
  } catch (error) {
    output.fail(error);
  } finally {
    output.forwardLocalWorkFrom(undefined);
  }
}

async function installOmp(omp: OmpAPI, target: Target) {
  // OMP's message_end is read-only. Delegate to its own adapter and change only
  // the terminal error before TurnRecovery decides about backoff or overflow.
  // @ts-ignore OMP-only virtual module provided by the executable.
  const { AssistantMessageEventStream } = await import('@oh-my-pi/pi-ai');
  // @ts-ignore OMP-only virtual module provided by the executable.
  const adapters = await import('@oh-my-pi/pi-ai/providers/register-builtins');
  const builtin = adapters.streamOpenAICompletions;
  // @ts-ignore OMP-only virtual module.
  const { lookup } = await import('@oh-my-pi/pi-coding-agent/config/registry');
  const setting = (key: string) => lookup(key)?.get(omp.pi.settings);
  const prepareShort = await shortHistorySupport(omp).catch(() => undefined);
  let budget = new RecoveryWindow();
  let streak = 0;
  let pending: { session: string; model: string; after: number; textTurn?: Failure; continuing?: boolean } | undefined;
  const reset = () => { budget = new RecoveryWindow(); streak = 0; pending = undefined; };
  // A session_stop continuation enters OMP's normal prompt preparation path.
  omp.on('before_agent_start', ({ prompt }: { prompt: string }) => {
    if (!pending?.continuing || prompt !== RESUME_PROMPT) reset();
  });
  omp.on('session_switch', reset);
  let unsubscribe: (() => void) | undefined;
  omp.on('session_shutdown', () => {
    unsubscribe?.();
    unsubscribe = undefined;
    reset();
  });
  // OMP's native text-stall path stops at three. A stop hook continues from
  // the retained text only after OMP has declined all of its own recoveries.
  omp.on('session_stop', (event, ctx) => {
    const last = event.last_assistant_message;
    const turn = pending?.textTurn;
    if (!turn || !last || !pending || pending.session !== event.session_id || event.signal.aborted ||
        last.timestamp !== turn.timestamp || last.errorMessage !== turn.errorMessage ||
        ctx.hasPendingMessages() || !setting('retry.enabled') || !setting('retry.maxRetries') ||
        classifyError(target, ctx.models.current(), last, 'omp', true) !== 'resume' ||
        last.content.some(block => block.type === 'toolCall')) return;
    pending.textTurn = undefined;
    pending.continuing = true;
    return { continue: true, additionalContext: RESUME_PROMPT };
  });
  omp.on('session_start', (_, ctx) => {
    if (ctx.agent.kind !== 'main' || unsubscribe) return;
    const eligible = () => {
      const models = ctx.modelRegistry.getProviderModels(target.provider);
      return models.length > 0 && models.every(m => matchesTarget(target, m));
    };
    if (!eligible()) return;
    if (typeof builtin !== 'function' || typeof AssistantMessageEventStream !== 'function' ||
        typeof AssistantMessageEventStream.prototype.forwardLocalWorkFrom !== 'function') {
      ctx.ui.notify('当前 OMP 缺少兼容的流式接口，未启用自动恢复。', 'warning');
      return;
    }
    if (!unclaimed(ctx.modelRegistry, target.provider)) {
      ctx.ui.notify('无法确认目标提供商未被其他扩展接管，已跳过自动恢复。', 'warning');
      return;
    }
    const recovery: { stream: Stream } = {
      stream(model, context, options) {
        // A catalog refresh can change a model's API after registration.
        if (model.api === 'openai-responses') return adapters.streamOpenAIResponses(model, context, options);
        if (model.api === 'anthropic-messages') return adapters.streamAnthropic(model, context, options);
        if (model.api !== 'openai-completions') throw new Error('Provider API changed. Restart OMP to reload adapters.');
        // Exclude auxiliary probes, summaries and background calls.
        const session = options.sessionId;
        if (!matchesTarget(target, model) || options.prewarm || !Array.isArray(context.tools) ||
            !session || session !== ctx.sessionManager.getSessionId()) return builtin(model, context, options);
        const window = budget;
        const retry = pending;
        pending = undefined;
        let request = options;
        if (retry && retry.session === session && retry.model === model.id && retry.after > performance.now()) {
          // Native tool retries already include backoff. Wait only the remainder,
          // before the adapter starts its HTTP timeout, and keep its payload hook.
          request = { ...options, async onPayload(...args) {
            const remaining = retry.after - performance.now();
            if (remaining > 0) {
              ctx.ui.notify(`上游请求中断，等待 ${Math.ceil(remaining / 1000)} 秒后自动重试。按 Esc 取消。`, 'warning');
              await wait(remaining, undefined, { signal: options.signal });
            }
            options.signal?.throwIfAborted();
            if (window !== budget || ctx.sessionManager.getSessionId() !== session || ctx.hasPendingMessages()) {
              throw new DOMException('Continuation superseded', 'AbortError');
            }
            return options.onPayload?.(...args);
          } };
        }
        const source: OmpStream = builtin(model, context, request);
        const output: OmpStream = new AssistantMessageEventStream();
        void forward(source, output, (error, committed) => {
          if (window !== budget || options.signal?.aborted ||
              options.sessionId !== ctx.sessionManager.getSessionId()) return error;
          const current = ctx.models.current();
          if (!matchesTarget(target, current) || current.id !== model.id) return error;
          const hint = committed ? classifyError(target, current, error, 'omp', true) : classify(target, current, error, 'omp');
          if (ctx.hasPendingMessages()) {
            if (hint === 'compact') ctx.ui.notify('轮次超限，有待处理的消息，未自动恢复。', 'warning');
            return error;
          }
          if (hint === 'compact' && (!setting('compaction.enabled') || !setting('compaction.autoContinue'))) {
            ctx.ui.notify('轮次超限，未开启自动压缩或自动继续。', 'warning');
            return error;
          }
          // OMP can retry empty, thinking-only and proven unexecuted tool turns.
          // Pace those requests without scheduling another retry or changing the host's budget.
          const nativeRetry = !hint && error.errorId === OMP_TRANSIENT &&
            isTransientUpstream(error, error.errorMessage?.trim() ?? '');
          if (committed && !hint && !nativeRetry) return error;
          const limit = setting('retry.enabled') ? Number(setting('retry.maxRetries')) : 0;
          if (hint !== 'compact' && !limit) return error;
          if (hint === 'regression' || hint === 'group') return hint;
          const paced = hint === 'resume' || hint === 'relay';
          const action = window.decide(hint, paced ? limit : Infinity);
          if (nativeRetry || (action === 'retry' && paced)) {
            const delay = RESUME_DELAYS[Math.min(streak++, RESUME_DELAYS.length - 1)];
            pending = { session, model: model.id, after: performance.now() + delay };
            if (nativeRetry) return error;
            // OMP treats these relay errors as terminal even with a
            // textual retry prefix. Preserve the status, model and diagnostic.
            if (hint === 'relay') return { ...error, errorId: OMP_TRANSIENT };
            if (!committed) return normalized(error, 'retry');
            if (!error.content.some(block => block.type === 'toolCall')) {
              pending.textTurn = error;
              return error;
            }
            // Only OMP can confirm that all emitted calls have paired results.
            // Its preserved-turn path requires a transient error and a premature close.
            return { ...error, errorMessage: `Service temporarily unavailable: ${error.errorMessage} (stream closed before a finish_reason was received)` };
          }
          if (!action) {
            if (hint === 'compact') ctx.ui.notify('压缩后仍达到轮次上限，已停止自动续跑。', 'warning');
            return error;
          }
          if (action === 'compact') {
            try { prepareShort?.(ctx, current, context.messages); } catch { /* Leave the native policy intact. */ }
          }
          return normalized(error, action);
        }, async reason => {
          if (!await waitForDirectRetry(reason, window, Number(setting('retry.baseDelayMs') ?? 2000), options.signal, ctx.ui)) return;
          const current = ctx.models.current();
          if (window !== budget || options.signal?.aborted || ctx.sessionManager.getSessionId() !== session ||
              !matchesTarget(target, current) || current.id !== model.id || ctx.hasPendingMessages() ||
              !setting('retry.enabled') || !setting('retry.maxRetries')) return;
          return builtin(model, context, options);
        }, () => {
          window.progress();
          if (window === budget) streak = 0;
        });
        return output;
      },
    };
    omp.registerProvider(target.provider, recovery);
    // Ordinary subagents share the registry and clear extension sources on startup.
    // Recheck ownership after the batch, never replace a competing stream or reset the run budget.
    const mirror = ctx.modelRegistry.subscribeMirror(({ changes }) => {
      if (!changes.some(c => c.kind === 'clearSources' || c.kind === 'syncSources')) return;
      if (unsubscribe !== mirror.unsubscribe || !eligible() || !unclaimed(ctx.modelRegistry, target.provider)) return;
      omp.registerProvider(target.provider, recovery);
    });
    unsubscribe = mirror.unsubscribe;
  });
}
