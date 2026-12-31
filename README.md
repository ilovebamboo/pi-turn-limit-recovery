# Pi 与 OMP 会话轮次超限和临时错误恢复

`extensions/turn-limit-recovery.ts` 是两端共用的唯一插件入口。它在指定中转返回已知错误时，向当前 CLI 提供重试或压缩提示。历史轮次回退只重试，不压缩。只有中转明确给出数字轮次上限和压缩指引时，插件才请求压缩。插件不会按第 100 次请求定时压缩。

本包在 Pi 1.6.1 和 OMP 19.6.1 上做过隔离测试。仓库包含 `package.json`，其中同时声明了 Pi 的 `pi.extensions` 和 OMP 的 `omp.extensions`。两端可以分别使用各自的原生 Git 插件管理命令。没有有效白名单时插件不会启用。

**1.2.6 为 Pi 和 OMP 增加账号分组 404 的直接重试。** 当中转明确报告当前分组没有账号支持所选模型时，插件保留原模型和上下文，随机选定 20 到 50 次重试上限，不含初次请求。等待时显示次数，按 Esc 可取消。普通 404 不重试。此规则不会切换模型、触发压缩或自动恢复安装前已停止的任务。

**1.2.5 将历史轮次回退改为直接重试。** 即使提示中包含 `please use /compact`，Pi 和 OMP 也保留原上下文和原模型。首次报错时随机选定 20 到 50 次重试上限，不含初次请求。每次等待时显示进度，按 Esc 可取消。模型成功返回工具调用或正常回答后，下一段失败重新抽取上限。持续拒绝会增加请求次数和潜在费用，达到上限后停止，不转入压缩。宿主按上下文容量触发的压缩仍由宿主设置控制。

**1.2.3 允许长任务在取得新进展后再次自动压缩。** 压缩后模型成功返回工具调用或正常回答，再遇到轮次错误时可以再次恢复。若模型连续报错，插件只触发一次压缩。

**1.2.1 在 OMP 中自动重试特定的混合供应商暂停提示。** 保留原模型不变，按 3、5、8 秒间隔最多重试 3 次，让中转重新路由。仅匹配当前模型的完整中英错误和 HTTP 400；普通 400、鉴权错误及其他状态不会触发。

**1.2.0 新增 OMP 上游断流的分次自动续跑。** 支持 `Upstream request failed` 和完整 HTTP/2 断流提示。每次只发起一个请求，失败后按 3、5、8、10、10、10 秒间隔重试或续跑，保留已输出的正文和工具结果，等待期间可以取消。新增恢复最多连续介入 6 次，并遵守更低的宿主重试上限；已有白名单无需修改。Pi 1.1.0 引入的文件工具中断恢复继续保留。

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

常规规则只处理空内容、空白文本或思考块的失败回复。已有正文或工具调用时，只有下文列出的 OMP 上游断流和 Pi 文件工具场景可以例外。图片、未知内容块、主动取消或待处理输入都会阻止插件介入。正常回答中引用错误文字不会触发。鉴权、余额、限流、冲突的错误状态、已耗尽的重试预算和未识别的错误保留给宿主处理。

| 错误类型 | 插件的处理 |
| --- | --- |
| `session_turn_limit_exceeded` 同时带数字轮次上限和 `/compact` 指引 | 数字可以变化。连续失败期间最多触发一次压缩恢复。 |
| `session_turn_limit_exceeded` 提示 `session history turn regression detected; history-rewriting proxies are not supported, please use /compact` | 保留原模型、消息和工具结果，直接退避重试，单独使用 20 到 50 次的浮动上限。插件不触发压缩，也不消耗数字轮次上限的压缩机会。 |
| 完整的“站点出错了”提示和请求 UUID、明确允许重试的提前断流、特定网关错误 | 连续失败的前 3 次可提示重试。保留原文和请求 ID。 |
| 指定的账号并发已满、无可用账号等提示 | 连续失败的前 6 次可提示重试。已由 CLI 识别的普通 HTTP 503 仍按原生规则处理。 |
| `请求 OpenAI Responses API 失败` 或特定的上游中断长提示 | 仅在连续失败的第 1 次且本地没有输出或工具调用时提示重试。这里指中转返回的错误文字，实际传输仍须是 `openai-completions`。 |
| 缺少 `finish_reason`、部分 52x 或 530 网关报错 | 按宿主补充已知格式。Pi 已能重试的完整 HTTP/2 断流和 524 提示由 Pi 处理。 |
| `404 model_not_found`，包含当前模型名和完整的 `is not supported by any configured account in this group`，并标明 `upstream_404` | Pi 和 OMP 直接重试 20 到 50 次。支持中转通过 `code` 或 `param` 标明上游状态。其他模型、未知接口和不完整的错误不触发。 |
| OMP 收到无状态码的 `bad_response_status_code · openai_error` | 本次回复没有正文或工具调用时，按 3、5、8 秒间隔最多重试 3 次。保留原模型和错误信息。 |
| OMP 收到 HTTP 400 和当前模型“暂停供应 / is paused until further notice”的完整中英提示，包含 `upstream_400` | 适用于白名单内的混合供应商中转。本次回复无正文或工具调用时，保留原模型，按 3、5、8 秒间隔最多重试 3 次，让中转重新路由。不切换提示中的替代模型；普通 400、其他模型的提示和冲突状态不会触发。 |
| OMP 收到 `Upstream HTTP/2 stream failed`，可带 `upstream_http2_stream_error · ` 前缀 | 自动重试或保留已输出的正文续跑，连续最多 6 次。只有错误码时跳过。 |
| OMP 收到 `Upstream request failed`，可带 `upstream_error · ` 前缀 | 已输出正文时保留正文，连续最多续跑 6 次。空回复和仅有思考的回复沿用 OMP 的重试次数。 |
| OMP 收到 `Upstream stream ended prematurely; safe to retry (status 502)`，且宿主确认是临时 502 | 已有正文时保留正文并续跑，连续最多 6 次。空回复由 OMP 重试。普通 502 不触发这条规则。 |

两端都支持关闭 `retry.enabled` 或将 `retry.maxRetries` 设为 0 来停止重试。账号分组 404 和历史轮次回退分别计数，不受正数 `retry.maxRetries` 或其他错误的 12 次提示上限限制。错误交替出现时不重置，模型成功返回工具调用或正常回答后才重置。等待时间从 `retry.baseDelayMs` 开始，依次为基础间隔的 1、2、4、8 倍，之后维持 8 倍，单次最长 10 秒。等待期间按 Esc 取消，RPC 使用 `abort`。关闭自动压缩不影响这两项重试。插件不会改写全局设置。

其他中转错误和上游中断共用连续失败计数，每次运行最多补充 12 个重试提示，实际次数受宿主预算约束。OMP 对需要分次等待的错误依次等待 3、5、8 秒，之后每次等待 10 秒，计入宿主已经等待的时间。原生重试可用 `abort_retry` 取消。压缩由 `compaction.enabled` 控制，OMP 还要求 `compaction.autoContinue` 开启。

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
- 普通子任务启动时，OMP 可能清理主会话的提供商注册。插件只在目标仍符合白名单且没有其他扩展接管时恢复注册，重新注册不会重置压缩和重试次数。遇到待处理消息、自动压缩或续跑未开启、压缩后重试额度用尽时，会提示停止恢复的原因。
- OMP 短历史在原策略找不到切分点时，插件用宿主分词器预览保留约 75% 消息 token 的方案。如果仍找不到切分点，再将保留量减半预览一次。只有最近用户任务仍在保留范围、确实有可摘要历史且没有现成运行时覆盖时，才临时调整 `compaction.keepRecentTokens`。进入 `context-full` 时恢复，另有运行结束、会话切换和超时清理。不会写入全局设置文件。若当前会话使用实验性上下文管理或缺少相应接口，沿用宿主行为。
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

单元测试覆盖错误分类、白名单、恢复预算和 Pi 文件工具安全边界。OMP 的虚拟模块由实际 CLI 运行测试验证。快速复测可运行 `node tests/recovery-cli.mjs omp site tools vision visionShort shortRepeat cancel conflict ompWrite`。

断流复测可运行 `node tests/recovery-cli.mjs omp upstreamText upstreamTool upstreamWaitCancel h2Tool h2Mixed h2WaitCancel`。完整六次续跑和停止边界使用 `upstreamSix`、`upstreamStop`、`h2Six`、`h2Stop`，每项包含约 46 秒的真实退避等待。测试检查请求间隔、原任务与已有正文不重复、工具调用和结果配对，以及等待期间取消后不再发送请求。所有场景都只访问本机模拟服务，不验证真实中转的稳定性。

运行 `node tests/recovery-cli.mjs omp paused pausedTools pausedRepeated pausedStop pausedBudget pausedCancel pausedDisabled pausedZero pausedMismatch pausedAddress pausedAlias ordinary400` 可复测暂停供应的同模型重试。模拟目录同时提供原模型和建议的替代模型，测试检查每个请求仍使用原模型、已有工具结果不重复、等待间隔和重试上限，以及取消后不再发送请求。

运行 `node tests/recovery-cli.mjs pi writeRecovery writeRepeated writeCancelled writeOverride writeReusedId writeBatch` 可复测文件调用中断。`writeRecovery` 先读取临时文件，再模拟输出进度文字后写入中断。测试检查重试请求与上一次请求的消息一致，已完成的读取只执行一次，截断参数没有执行，最终文件来自一次全新的完整写入。

`vision` 与 `visionShort` 使用声明支持文本和图片的模拟模型，先读取临时文件，再返回 HTTP 400 的 100 轮上限。测试检查压缩记录、实际续跑请求、原任务与工具结果各出现一次、读取只执行一次。这些测试不验证真实中转的服务端行为、图片识别质量或所有工具操作的幂等性。

运行 `node tests/recovery-cli.mjs omp regression regressionRepeat regressionLong regressionStop regressionBudget regressionDisabled regressionZero regressionCancel regressionNoCompact regressionProgress` 复测历史轮次回退。将 `omp` 换成 `pi` 可复测 Pi，跳过 OMP 专用的 `regressionLong`。测试缩短等待时间，检查重试时原消息和工具结果是否保持不变、是否未触发压缩、能否取消、关闭自动压缩后能否重试，以及连续拒绝时是否按上限停止。

运行 `node tests/recovery-cli.mjs omp groupMissing groupParam groupStructured groupTools groupProgress groupBudget groupStop groupCancel groupDisabled groupZero groupMismatch groupAddress ordinary404` 复测账号分组 404。将 `omp` 换成 `pi` 可复测 Pi。`groupBudget` 模拟连续 20 次拒绝后成功，`groupStop` 检查持续拒绝时能否按上限停止。

运行 `node tests/recovery-cli.mjs omp multi multiRepeat` 可复测两个子任务完成后主会话遇到 100 轮上限的场景。检查续跑保留两份结果且不重复执行工具，再次超限时停止。

## 给移植者

先确认宿主有没有可替换的失败消息或流终止事件。尽量复用宿主的重试调度、会话记录和压缩流程。保留工具调用与结果配对，分别测试取消、已有正文、部分工具输出、同一任务连续失败和压缩后再超限。以实际续跑请求及最终状态验收。升级 CLI 后应复测，特别是 OMP 的内置模块和注册查询接口。

## 源码

唯一插件入口为 [`extensions/turn-limit-recovery.ts`](extensions/turn-limit-recovery.ts)。单独分享源码时，请一并说明需要本机白名单。
