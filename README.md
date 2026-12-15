# Pi 与 OMP 会话轮次超限和临时错误恢复

`extensions/turn-limit-recovery.ts` 是两端共用的唯一插件入口。它在指定中转返回已知错误时，向当前 CLI 提供重试或压缩提示。普通故障重试沿用原任务上下文。只有明确的轮次上限才触发插件的压缩恢复。插件不会按第 100 次请求定时压缩，也不会发送额外的用户消息。

本包在 Pi 1.6.1 和 OMP 19.6.1 上做过隔离测试。仓库包含 `package.json`，其中同时声明了 Pi 的 `pi.extensions` 和 OMP 的 `omp.extensions`。两端可以分别使用各自的原生 Git 插件管理命令。没有有效白名单时插件不会启用。

**1.1.0 新增 Pi 文件工具中断恢复。** 如果中转在生成文件工具调用时返回带请求 ID 的中文站点错误，Pi 可以从上次有效的上下文重试一次。插件不会执行中断的参数。已有白名单无需修改。

## 原生插件安装、更新和卸载

在终端中按需执行对应命令。每个 CLI 可以独立安装和卸载。**从手动复制版迁移时**，先把相应的 `~/.pi/agent/extensions/turn-limit-recovery.ts` 或 `~/.omp/agent/extensions/turn-limit-recovery.ts` 备份并移出扩展目录，避免重复加载。原生命令只管理通过该 CLI 安装的包。

### 首次配置

两个 CLI 共用 `~/.config/pi-turn-limit-recovery.json`，已有有效配置可直接沿用。首次使用时创建此文件，按 [示例配置](config.example.json) 填写真实提供商 ID 和完整 API 基础地址。保留端口和路径，勿填写密钥、用户名、密码、查询参数或 URL 片段。插件目前支持一组目标。

```json
{
  "provider": "codex",
  "baseUrl": "https://relay.example.invalid/v1"
}
```

包管理器不会创建或删除这个文件。配置缺失或地址仍为示例值时，安装可以成功，实际请求不会触发恢复。

### Pi CLI

用 Pi 的包管理器安装。

```sh
pi install git:github.com/ilovebamboo/pi-turn-limit-recovery
```

| 操作 | 终端命令 |
| --- | --- |
| 查看已配置的包 | `pi list` |
| 启用或停用扩展 | `pi config`，在交互界面中切换此扩展 |
| 更新插件 | `pi update git:github.com/ilovebamboo/pi-turn-limit-recovery` |
| 卸载插件 | `pi remove git:github.com/ilovebamboo/pi-turn-limit-recovery` |

更改后，在空闲的 Pi 会话中执行 `/reload` 或启动新进程。更新插件需要带上 Git 来源，单独执行 `pi update` 会更新 Pi 本身。

### OMP CLI

用 OMP 的插件管理器安装。

```sh
omp plugin install github:ilovebamboo/pi-turn-limit-recovery
```

| 操作 | 终端命令 |
| --- | --- |
| 查看已安装的插件 | `omp plugin list` |
| 停用插件 | `omp plugin disable pi-turn-limit-recovery` |
| 重新启用 | `omp plugin enable pi-turn-limit-recovery` |
| 更新插件 | `omp plugin upgrade pi-turn-limit-recovery` |
| 卸载插件 | `omp plugin uninstall pi-turn-limit-recovery` |

更改后，等当前任务结束再重启 OMP。`/reload-plugins` 不刷新扩展钩子。要继续原会话，可在原工作目录运行 `omp --resume`。`--no-tools` 或 `--no-extensions` 会影响插件加载。

### 手动安装方式

仅在没有使用上述包管理命令时，从仓库根目录按需复制入口文件。升级时先备份旧版并移出扩展目录，卸载时移走对应文件，再按上面的方式重新加载。

```sh
mkdir -p "$HOME/.pi/agent/extensions" "$HOME/.omp/agent/extensions"
cp -n extensions/turn-limit-recovery.ts "$HOME/.pi/agent/extensions/"
cp -n extensions/turn-limit-recovery.ts "$HOME/.omp/agent/extensions/"
```

使用自定义 agent 目录或独立配置档案时，按实际位置调整路径。

## 已经停下的任务

插件只处理加载后收到的新错误，不会扫描旧记录或自动派发历史任务。先检查最后一次工具执行结果、当前排队消息和后续进度。如果窗口仍在输出、调用工具或等待重试，请等待当前操作结束。

若原会话停在明确要求 `/compact` 的轮次上限，可在该会话输入一次 `/compact`。等压缩成功后检查是否续跑。仍空闲时，可以发一条简短指令，例如“请先核对上次成功的工具结果和已有回执，只继续未完成的步骤”。涉及发信、发布、付款或删除时，先核对实际结果。压缩失败时不要反复提交同一任务。

## 识别与恢复规则

提供商 ID、完整地址、`openai-completions` API 和当前模型都要匹配。地址允许末尾的 `/`。即使另一个提供商共用同一地址，也不在范围内。模型名称没有固定列表。

以下常规规则只处理空内容、空白文本或思考块的失败回复。已有正文或工具调用时，只有下文列出的 Pi 文件工具场景可以例外。图片、未知内容块、主动取消或待处理输入都会阻止插件介入。正常回答中引用错误文字不会触发。鉴权、余额、限流、冲突的错误状态、已耗尽的重试预算和未识别的错误保留给宿主处理。

| 错误类型 | 插件的处理 |
| --- | --- |
| `session_turn_limit_exceeded` 同时带数字轮次上限和 `/compact` 指引 | 最多提示一次压缩恢复。数字可以变化。再次超限时不循环压缩。 |
| 完整的“站点出错了”提示和请求 UUID、明确允许重试的提前断流、特定网关错误 | 连续失败的前 3 次可提示重试。保留原文和请求 ID。 |
| 指定的账号并发已满、无可用账号等提示 | 连续失败的前 6 次可提示重试。已由 CLI 识别的普通 HTTP 503 仍按原生规则处理。 |
| `请求 OpenAI Responses API 失败` 或特定的上游中断长提示 | 仅在连续失败的第 1 次且本地没有输出或工具调用时提示重试。这里指中转返回的错误文字，实际传输仍须是 `openai-completions`。 |
| HTTP/2 断流、缺少 `finish_reason`、部分 52x 或 530 网关报错 | 按宿主补充已知格式。Pi 已能重试的完整 HTTP/2 断流和 524 提示由 Pi 处理。OMP 可补充流内错误。仅有错误码时不一定匹配。 |

两端沿用各自的重试开关、次数、退避和取消机制。关闭 `retry.enabled` 或把 `retry.maxRetries` 设为 0 会停止插件的重试提示。等待时可用当前 CLI 的取消操作，RPC 测试使用 `abort_retry`。压缩由 `compaction.enabled` 控制，OMP 还要求 `compaction.autoContinue` 开启。

不同错误共用连续失败计数，成功推进后重置。每次运行最多补充 12 个重试提示。实际重试受宿主预算约束。例如宿主最多重试 3 次时，即使插件允许 6 次，宿主也可以在 3 次后停止。SDK、原生重试、模型回退和压缩方法切换由宿主独立管理，提示数不能用作 HTTP 请求总数。插件不改变全局重试上限。

### Pi 文件工具中断恢复

Pi 1.6.1 在 `stopReason=error` 时结束本轮，跳过工具执行。针对带完整请求 UUID 的“站点出错了”错误，插件允许文件调用前有文字或思考块。以下条件必须同时满足。

- 本次回复只生成一个工具调用，位于末尾，且是当前启用的 Pi 内置 `read`、`edit` 或 `write`。同名扩展工具、命令和多个调用都跳过。
- 插件实时观察到调用开始和参数片段，路径非空，调用 ID、名称、位置与最终记录一致。尚未收到 `toolcall_end` 或上游结束原因。
- 本轮没有工具执行或结果事件，当前会话分支没有使用过该调用 ID。无法核对时跳过。
- 这是连续失败中的第一次，重试已开启且仍有预算。连续发生两次此类中断时，第二次会停下。

Pi 把失败回复留在本地记录中，从重试请求中移除该回复，保留之前已经完成的工具调用和结果。模型重新生成下一步，可能再次显示进度文字。插件不补全、不执行截断参数，也不自动重试已经停止的历史任务。

OMP 使用独立的工具执行和结果配对机制。插件在转发流时还无法确认执行状态，因此遇到带工具调用的错误仍交给 OMP 自己处理。

## 两端实现和限制

- Pi 在 `message_end` 返回替换的失败消息。原生压缩已经开始时，插件不干预其结果。短历史只有在 Pi 已省略这次失败响应、没有开始原生压缩且当前任务可以继续时，才通过 `agent_before_settle` 生成备用摘要。超时为 120 秒。优先保留最近用户任务，单个长工具循环可能只能保留最近一组调用与结果。
- OMP 的 `message_end` 是通知事件。插件在主会话通过 `registerProvider` 委托内置适配器，转发流式事件，并在宿主决定如何恢复前调整终止错误。只处理有工具数组、会话 ID 匹配且非预热的请求。启动时目标提供商下所有模型都必须符合范围。已检测到其他扩展注册该提供商，或无法确认注册状态时跳过。它无法阻止后加载的其他扩展再次注册。避免多份扩展同时接管同一提供商。
- OMP 短历史在原策略找不到切分点时，插件用宿主分词器预览保留约 75% 消息 token 的方案。只有最近用户任务仍在保留范围、确实有可摘要历史且没有现成运行时覆盖时，才临时调整 `compaction.keepRecentTokens`。进入 `context-full` 时恢复，另有运行结束、会话切换和超时清理。不会写入全局设置文件。若当前会话使用实验性上下文管理或缺少相应接口，沿用宿主行为。
- 原始错误可能在终端短暂显示。判断恢复是否成功要看后续请求和任务结果。OMP 可能尝试多种压缩方法，一次恢复可以有多个开始事件。摘要失败、没有安全切分点或中转继续拒绝时，任务可能停止。
- 压缩会改变模型可见的历史，摘要可能遗漏原始要求。生成摘要及重试可能增加费用。插件无法重置服务端独立维护的配额，也无法保证模型永远不会自行重复操作。宿主原本就会执行的重试仍可能发生。

## 隔离复测

在解压目录执行。CLI 测试使用临时 HOME、合成对话、虚拟凭据和仅监听 `127.0.0.1` 的模拟服务。无需使用真实中转或机器人。需要相应 CLI 位于 `PATH`，以及 Node.js 22 以上、Bun 和 Python 3。严格类型检查另需 TypeScript、Node 类型声明和可解析的 `@earendil-works/pi-coding-agent@1.6.1`。

```sh
bun test tests/turn-limit-recovery.test.ts
node tests/recovery-cli.mjs pi
node tests/recovery-cli.mjs omp
python3 tests/turn-limit-recovery-rpc.py
tsc --noEmit --target ES2023 --module NodeNext --moduleResolution NodeNext --strict --skipLibCheck --allowImportingTsExtensions extensions/turn-limit-recovery.ts tests/turn-limit-recovery.test.ts
```

本版通过 11 项单元测试、Pi 44 项与 OMP 37 项 Node RPC 场景、8 项 Pi Python RPC 场景和严格类型检查。部分场景交叉覆盖。OMP 的虚拟模块由实际 CLI 运行测试验证。快速复测可运行 `node tests/recovery-cli.mjs omp site tools vision visionShort shortRepeat cancel conflict ompWrite`。

运行 `node tests/recovery-cli.mjs pi writeRecovery writeRepeated writeCancelled writeOverride writeReusedId writeBatch` 可复测文件调用中断。`writeRecovery` 先读取临时文件，再模拟输出进度文字后写入中断。测试检查重试请求与上一次请求的消息一致，已完成的读取只执行一次，截断参数没有执行，最终文件来自一次全新的完整写入。

`vision` 与 `visionShort` 使用声明支持文本和图片的模拟模型，先读取临时文件，再返回 HTTP 400 的 100 轮上限。测试检查压缩记录、实际续跑请求、原任务与工具结果各出现一次、读取只执行一次。这些测试不验证真实中转的服务端行为、图片识别质量或所有工具操作的幂等性。

## 给移植者

先确认宿主有没有可替换的失败消息或流终止事件。尽量复用宿主的重试调度、会话记录和压缩流程。保留工具调用与结果配对，分别测试取消、已有正文、部分工具输出、同一任务连续失败和压缩后再超限。以实际续跑请求及最终状态验收。升级 CLI 后应复测，特别是 OMP 的内置模块和注册查询接口。

## 完整源码

以下代码与 `extensions/turn-limit-recovery.ts` 一致。单独分享这份说明时，请一并说明需要本机白名单。

```typescript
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
```
