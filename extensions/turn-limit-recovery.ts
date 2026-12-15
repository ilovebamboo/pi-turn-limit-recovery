/** One extension, two hosts. Keep retries and compaction under host control. */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext, MessageEndEvent, MessageUpdateEvent } from '@earendil-works/pi-coding-agent';

type Target = { provider: string; baseUrl: string };
type Model = Target & { id: string; api: string };
type Failure = {
  role: string; stopReason: string; provider: string; model: string; api: string;
  errorMessage?: string; errorStatus?: number; errorId?: number; errorClassificationMessage?: string;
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

function hasTurnLimitGuidance(text: string): boolean {
  return TURN_LIMIT_CODE.test(text) && COMPACTION_GUIDANCE.test(text) && TURN_LIMIT_NOTICE.test(text);
}

const SITE_ERROR = /^站点出错了，请稍后重试；多次出现请联系管理员。\s*[（(]请求ID[：:]\s*[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}[）)]$/i;

const BUSY = /^(?:账号并发窗口已满，请稍后重试或提高并发上限|无可用账号，请稍后重试|gateway_concurrency_limit · response\.failed · Concurrency limit exceeded for account, please retry later)$/i;
const H2 = /^(?:upstream_http2_stream_error · )?Upstream HTTP\/2 stream failed$/i;
const INTERRUPTED = /^Generation did not complete: the upstream response was interrupted\. This site started transmitting a response, but it may contain only status information\. No automatic retry was made after that to avoid duplicate output or tool execution\. Check existing content and tool execution status before retrying\. \(request id: [a-z0-9_-]{16,80}\)$/i;
const GATEWAY = /^(?:HTTP )?(52[01245]|530)(?:[ :]+Upstream returned status \1(?: \(type=upstream_error param=upstream_\1\))?|: \{"code":"upstream_\1","message":"Upstream returned status \1","type":"upstream_error"\})?$/i;
const MAX_HINTS = { probe: 1, retry: 3, capacity: 6 } as const;
type Host = 'pi' | 'omp';

export function classify(target: Target, model: Model | undefined, message: Failure, host: Host = 'pi') {
  if (!Array.isArray(message.content) || message.content.some(block =>
    block?.type !== 'thinking' && !(block?.type === 'text' && typeof block.text === 'string' && !block.text.trim()))) return;
  return classifyError(target, model, message, host);
}

function classifyError(target: Target, model: Model | undefined, message: Failure, host: Host) {
  if (!matchesTarget(target, model) || message.provider !== model.provider || message.model !== model.id ||
      message.api !== model.api || message.role !== 'assistant' || message.stopReason !== 'error') return;
  const text = message.errorMessage?.trim();
  if (!text || /context_length_exceeded|rate.limit|insufficient_quota|quota exceeded|invalid.api.key|permission denied|余额不足|额度不足|\b(?:401|402|403|429)\b|retry (?:budget exhausted|cancelled|failed)/i.test(text)) return;
  const status = message.errorStatus;
  if (message.errorClassificationMessage && message.errorClassificationMessage !== text) return;
  if ((status === undefined || status === 400) && (!message.errorId || message.errorId === 400) &&
      !/^(?:HTTP\s+)?(?!400\b)[45]\d\d\b/i.test(text) && hasTurnLimitGuidance(text)) return 'compact';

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
  if (SITE_ERROR.test(text) || text === 'Upstream stream ended prematurely; safe to retry') return 'retry';
  if (host === 'omp' && (H2.test(text) || text === 'Stream ended without finish_reason')) return 'retry';
  if (text === '请求 OpenAI Responses API 失败' || INTERRUPTED.test(text)) return 'probe';
}

// Host retries are the only scheduler. A changing error string does not buy a new
// budget. A successful tool turn starts a new step, not a new compaction allowance.
export class RecoveryWindow {
  private consecutive = 0;
  private compacted = false;
  private hints = 0;

  progress() { this.consecutive = 0; }

  decide(action: ReturnType<typeof classify>) {
    this.consecutive++;
    if (action === 'compact') {
      if (this.compacted) return;
      this.compacted = true;
      return 'compact';
    }
    if (!action || this.consecutive > MAX_HINTS[action] || this.hints >= 12) return;
    this.hints++;
    return 'retry';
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
  let pending: { model: string; timestamp: number } | undefined;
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
    if (message.stopReason !== 'error') { budget.progress(); return; }
    if (turn.blocked || ctx.signal?.aborted || ctx.hasPendingMessages()) return;
    let hint: ReturnType<typeof classify>;
    if (turn.committed) {
      if (!SITE_ERROR.test(message.errorMessage?.trim() ?? '') ||
          classifyError(target, ctx.model, message, 'pi') !== 'retry' || !turn.canRegenerate(pi, ctx, message)) return;
      hint = 'probe'; // One native retry from the last valid state, within the shared budget.
    } else {
      hint = classify(target, ctx.model, message);
    }
    const action = budget.decide(hint);
    if (!action) return;
    const { retry, compaction } = pi.getSettings();
    if (action === 'retry') {
      if (retry?.enabled === false || retry?.maxRetries === 0) return;
      return { message: normalized(message, action) };
    }
    if (compaction?.enabled === false) return;
    pending = { model: message.model, timestamp: message.timestamp };

    return { message: normalized(message, action) };
  });

  // Many short turns can fit inside keepRecentTokens. Pi omits the failed
  // response but finds no cut point. Only handle that specific no-op here.
  pi.on('agent_before_settle', async (event, ctx) => {
    const failure = pending;
    pending = undefined;
    const model = ctx.model;
    if (!failure || event.outcome !== 'error' || event.continue || event.entries.length ||
        !matchesTarget(target, model) || failure.model !== model.id || ctx.signal?.aborted || ctx.hasPendingMessages() ||
        pi.getSettings().compaction?.enabled === false) return;
    const entries = event.context.contextEntries;
    const tail = entries.at(-1)?.sourceEntry;
    if (tail?.type !== 'context_edit' || tail.replacement !== null) return;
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
}) => OmpStream;
interface OmpContext {
  agent: { kind: string };
  models: { current(): Model | undefined };
  modelRegistry: {
    getProviderModels(provider: string): Model[];
    subscribeMirror(listener: () => void): {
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
  on(event: 'auto_compaction_start', handler: (event: { action: string }) => void): void;
  on(event: 'session_start', handler: (event: unknown, ctx: OmpContext) => void): void;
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
    const size = Math.min(settings.keepRecentTokens - 1, Math.floor(tokens * 0.75));
    if (!Number.isSafeInteger(size) || size < 1) return;
    const plan = prepareCompaction(entries, { ...settings, keepRecentTokens: size }, model, tokenizer);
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

async function forward(source: OmpStream, output: OmpStream, transform: (error: Failure) => Failure,
    onProgress: () => void) {
  let committed = false;
  try {
    output.forwardLocalWorkFrom(source);
    for await (const event of source) {
      committed ||= hasOutput(event);
      if (event.type === 'done') onProgress();
      if (event.type === 'error' && event.reason === 'error' && event.error && !committed) {
        output.push({ ...event, error: transform(event.error) });
      } else {
        output.push(event);
      }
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
  const reset = () => { budget = new RecoveryWindow(); };
  omp.on('before_agent_start', reset);
  omp.on('session_switch', reset);
  omp.on('session_shutdown', reset);
  omp.on('session_start', (_, ctx) => {
    if (ctx.agent.kind !== 'main') return;
    const models = ctx.modelRegistry.getProviderModels(target.provider);
    if (!models.length || !models.every(m => matchesTarget(target, m))) return;
    if (typeof builtin !== 'function' || typeof AssistantMessageEventStream !== 'function' ||
        typeof AssistantMessageEventStream.prototype.forwardLocalWorkFrom !== 'function') {
      ctx.ui.notify('当前 OMP 缺少兼容的流式接口，未启用自动恢复。', 'warning');
      return;
    }
    if (!unclaimed(ctx.modelRegistry, target.provider)) {
      ctx.ui.notify('无法确认目标提供商未被其他扩展接管，已跳过自动恢复。', 'warning');
      return;
    }
    omp.registerProvider(target.provider, {
      stream(model, context, options) {
        // A catalog refresh can change a model's API after registration.
        if (model.api === 'openai-responses') return adapters.streamOpenAIResponses(model, context, options);
        if (model.api === 'anthropic-messages') return adapters.streamAnthropic(model, context, options);
        if (model.api !== 'openai-completions') throw new Error('Provider API changed. Restart OMP to reload adapters.');
        const source: OmpStream = builtin(model, context, options);
        // Exclude auxiliary probes, summaries and background calls.
        if (!matchesTarget(target, model) || options.prewarm || !Array.isArray(context.tools) ||
            !options.sessionId || options.sessionId !== ctx.sessionManager.getSessionId()) return source;
        const output: OmpStream = new AssistantMessageEventStream();
        const window = budget;
        void forward(source, output, error => {
          if (window !== budget || options.signal?.aborted || ctx.hasPendingMessages() ||
              options.sessionId !== ctx.sessionManager.getSessionId()) return error;
          const current = ctx.models.current();
          if (!matchesTarget(target, current) || current.id !== model.id) return error;
          const action = window.decide(classify(target, current, error, 'omp'));
          if (!action) return error;
          if (action === 'retry' && (!setting('retry.enabled') || setting('retry.maxRetries') === 0)) return error;
          if (action === 'compact') {
            if (!setting('compaction.enabled') || !setting('compaction.autoContinue')) return error;
            try { prepareShort?.(ctx, current, context.messages); } catch { /* Leave the native policy intact. */ }
          }
          return normalized(error, action);
        }, () => window.progress());
        return output;
      },
    });
  });
}
