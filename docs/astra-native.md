# Astra：Pi 扩展、网关与验证

此扩展只处理 `gxy-gpt/gpt-6.3-astra` 的 `openai-responses` 请求。默认不改模型、思考档位、工具或目标上游，不在启动时联网。无需替换 Pi、修改全局 `node_modules` 或把密钥写入扩展。目录声明、协议能透传、推理实际生效是三种不同的证据。

> 2026-12-15 真实 Pi SDK + 生产网关：两条订阅通道均拒绝公开托管 Persistent（SSE 明确拒绝 clock；WS 拒绝，原因未透传）。两条 WS 通道都已验证客户端计时 + 原生内联压缩 + 工具续轮。见 [复测和复现步骤](astra-audit.md#pi-live)。

## 安装和回滚

将仓库中的整个 `pi/siwc-astra/` 复制到 `~/.pi/agent/extensions/siwc-astra/`，包括 `index.ts`、`protocol.mjs`、`media.mjs`、`transport.mjs`、`native.mjs`、`tools.mjs`、`patch.mjs`、`agents.mjs`、`team.mjs`、`worker.mjs`。不要把测试目录复制进去。若已有旧版，先移出自动发现目录备份。用 `/reload` 或重启再执行 `/capabilities local`。已有全局安装时不要再用 `-e` 重复加载。

`/astra-reset` 恢复本人的扩展默认值。除下方七项个人默认值与本机团队调度参数外，会话内的修改与原生回放状态只在当前进程内保存，切模型、切分支、换会话或重载都会复位。卸载时把扩展目录整个移出 `extensions/` 后 `/reload`。网关是独立部署的；撤回时恢复上一版脚本和环境变量并重启服务。代码不会自动发布，不需要迁移账号库。

## 个人默认值

Astra 默认使用 `/vision original`；可用 `/vision auto` 暂时恢复提供商默认值。为避免 Pi 在入库前缩图，请在用户 `~/.pi/agent/settings.json` 中**合并** `"images": {"autoResize": false}`，随后 `/reload`。这项 Pi 设置对所有模型生效，不会恢复已缩小的历史图片。大图可能提高费用或触发 413。浏览器、Windows 窗口与原生动作协议见 [Computer Use](computer-use.md)。

只读取用户目录 `~/.pi/agent/siwc-astra.json`（指定 `--agent-dir` 时放在该目录），不读取项目设置。下面是启用 WS Only、原生压缩和三项原生工具的例子。手动合并后执行 `/reload`；不需要修改 `models.json`。

```json
{
  "ws": "only",
  "fast": false,
  "compact": "codex",
  "toolSearch": "client",
  "additionalTools": true,
  "grammar": true
}
```

这七项独立保存，缺省关闭。**以下设置命令直接生效并写回个人文件**，每次只合并指定字段，保留其他键。文件损坏或不可写时只修改当前会话并提示未保存。状态查询、无效参数、`/astra-compact now`（单次压缩）、路由和计时任务不写入该文件。`/astra-reset` 恢复已保存的偏好，不是恢复出厂设置；其他已运行的 Pi 进程需 `/reload`。

| 偏好 | 设置命令 | 保存值和行为 |
|---|---|---|
| `ws` | `/astra-ws only`、`on`、`off` | `"only"` 禁止推理回退 HTTP；`true` 优先 WS；`false` 使用 SSE。保存的是所选策略，不是瞬时连接状态。见 [WS 续收与原请求重试](websocket.md#ws-断线续收与原请求重试)。 |
| `fast` | `/fast on`、`/fast off` | 布尔值；优先档可能消耗更多额度。 |
| `agentMode` | `/astra-agents on`、`readonly`、`dev`、`off` | [Codex V2 模式](#codex-v2-原生多智能体)，仅在兼容的可信会话恢复；不会新增本机权限。 |
| `compact` | `/astra-compact codex`、`auto`、`off` 或整数 | 字符串，分别为窗口 90%、上游决定、关闭或固定阈值（如 `"200000"`）。超出本机模型窗口则不启用。 |
| `toolSearch` | `/astra-tools search client`、`/astra-tools search off`、`/astra-tools server read` | `"client"`、`"off"` 或 `"server read"` 等带明确函数名单的模式。本机工具权限不足时不扩大权限、不覆盖偏好。 |
| `additionalTools` | `/astra-tools additional on`、`off` | 布尔值。开启时把新注册工具的定义追加到当前轮次；关闭时常规工具清单整体更新，搜索仍可独立工作。 |
| `grammar` | `/astra-tools grammar on`、`off` | 布尔值。开启 Pi 工具的语法约束及有权限时的 `astra_patch`。 |

用 `/capabilities local`、`/astra-tools status`、`/astra-ws status`、`/fast status`、`/astra-compact status` 查看。启动时不联网；首次任务前检查 WS。

`pi-yyp-config` 3.1.4 按白名单传递这七项，不镜像整个文件。不自动推送：主力机执行 `pi-sync publish`，消费机执行 `pi update --extensions`，核对快照编号后重启 Pi。单机覆盖和停用同步仍优先；消费机本地修改可能被下次更新覆盖。

## Codex V2 原生多智能体

在 `gxy-gpt/gpt-6.3-astra` 会话里，**只需开启一次 `/astra-agents on`，之后照常描述任务**。不必指定子代理数量或要求并行。主模型可以直接完成，也可以通过原生工具分工、等待和汇总。开关本身不发推理请求，不插入委派提示，也不强制调用工具。

```text
/astra-agents on
检查网关的断线重试有没有重复执行工具的风险，修复问题并补回归测试。
```

| 命令 | 行为 |
|---|---|
| `/astra-agents on` | 自主开发。主模型保留 Pi 的推理档位。每次创建子代理时，由发起任务的模型通过 `spawn_agent.reasoning_effort` 选择档位；省略则跟随直接父代理。不改变本机设置或预算。 |
| `/astra-agents readonly` | 只读模式。仅允许工作区文本 `read` 和原生通讯，不能改文件、运行终端。 |
| `/astra-agents status`、`list` | 查看实际子请求和回传数，或列出每名工作者的状态、请求档位、来源和最近的上游回报（若有）。回传数只计获得上游完成终态的信箱消息，可能包含失败通知。 |
| `/astra-agents stop /root/tests`、`stop all` | 中断指定子树或当前全部工作者；主模型可继续。Esc 取消整轮。不会回滚已执行的操作。 |
| `/astra-agents clear`、`off` | 清空队员和上下文，或退出原生模式并恢复通用工具。 |

<details>
<summary>高级选项（正常使用无需调整）</summary>

| 命令 | 行为 |
|---|---|
| `/astra-agents dev` | 按已保存的自定义子推理档工作，主模型用 Pi 原档位。`on` 不受旧的固定子推理档影响。 |
| `/astra-agents parallel 4` | 默认 4 个并发子推理，范围 1–32，多余请求排队。等待工具或子任务不占推理名额。并发不能突破实际网关容量（本项目默认共 12 条 WS 连接，主会话和其他用户也占用）。 |
| `/astra-agents depth 2` | 默认两层（主 → 子 → 孙），1–8。设 1 禁止再委派，修改深度会清空队伍。 |
| `/astra-agents effort auto` | 自定义子档位跟随主模型，off/minimal 映射 low。可指定 low、medium、high、xhigh、max。主动调整此项时 `on` 转为自定义开发。 |
| `/astra-agents timeout 0`、`rounds 0` | 每次启动或追加任务的分钟数（0–1440）与推理轮数（0–10000），默认不另设限。 |
| `/astra-agents budget 256`、`output 0` | 每条用户请求的整个子树合计最多 256 次子推理（0–100000）；单次输出默认模型决定，可指定 128–128000 tokens。0 表示不另设限。额度按实际请求分别消耗。 |
| `/astra-agents defaults`、`help` | 恢复上述调度参数默认值，或显示用法。 |

</details>

**按任务选档**：`on` 只提供 Codex 目录实际列出的常规档（low、medium、high、xhigh、max）。同级可以不同；例如主模型为 max，子代理选 low，孙代理未指定时继承 low。档位在创建时确定，后续工具轮和 `followup_task` 沿用该工作者的档位。主模型不传参数时，所有子代理都可能继承 max，并不保证节省额度。没有目录档位时只提供继承；Pi 的 off/minimal 在子请求中映射为 low。

**兼容性**：Codex 保留工具的 `reasoning_effort` 必须是可选字符串，声明 `enum` 会触发 HTTP 400。客户端校验允许值，不接受未知档位或其他工具上的同名参数。若 HTTP 400 在生成前明确拒绝 `collaboration.spawn_agent` 的保留结构、本任务尚无协作调用，当前模式改用不带该字段的声明并跟随父级。仅在 Pi 允许重试、无排队输入且没有媒体或托管工具时自动重试一次。普通 WS 拒绝、限流或中断不据此重发。

**工作区与授权**：子代理不复制父对话；开发模式带入 Pi 已加载的项目规则，工作者只获得当前 Pi 已启用的内置 `read`、`ls`、`find`、`grep`、`edit`、`write`、`bash`、`powershell` 的交集。工作者推理可以并行；本机工具只在主模型调用 `wait_agent` 期间经 Pi 的 `ctx.executeTool` 串行处理，沿用校验和权限钩子，不绕过拒绝。文件工具要求工作区相对路径，不跟随链接；同一任务中一个文件经 `edit/write` 成功修改后，其他工作者不能再通过这两个工具改它。**共享工作区，不是沙箱**：终端具备主会话的系统权限，文件保护不覆盖 shell 和主模型操作。分派时明确文件分工，敏感项目用只读模式。

**原生协议**：模型发起 `collaboration.spawn_agent`，客户端把上游生成的加密任务按 [Codex V2](https://github.com/openai/codex/pull/28368) 的 `agent_message` 格式送达。`list_agents` 查询路径，`send_message` 在下一次推理交付（不自动唤醒），`followup_task` 复用空闲队员，`wait_agent` 可重复等待并收取消息和结果，`interrupt_agent` 中断子树。上游处理 `NEW_TASK`、`MESSAGE`、`FINAL_ANSWER`，Pi 管理任务和工具。不是提示词、`effort:ultra` 或托管 `multi_agent.enabled`。

**生命周期**：任务结束时释放连接、取消未完成的子任务；已成功的工作者可在同一会话的下一个问题用原路径继续。最多 64 个任务路径，跨轮只保留内存内的已完成上下文（合计 32 MiB），不保存活跃进程或创建可重启的子会话文件。切换模式、会话、分支、模型、重载或复位会清空。**模式会保存，工作者不会保存。** `on`、`readonly`、`dev` 校验成功后写入用户目录 `siwc-astra.json` 的 `agentMode`；`off` 明确保存关闭（不需要网络）。旧版没有这个字段，升级后请重新选一次。`clear`、`stop` 和状态查询不改偏好。通过 `effort` 从自主开发切到自定义开发时会同时保存 `dev`。

**自动恢复**：可信的 Pi TUI / RPC 会话在切回 Astra 或重载后显示 `Codex V2?`，在首次普通任务或手动压缩前向网关确认路由及 v2 声明，和 WS 共用一次握手。验证失败会停止该轮，不清除默认值，也不会把任务转给 SIWC。启动时不联网，不自动创建子任务。其他模型、未信任项目、非交互的 print/json 子进程不自动开启；如果在恢复前已显式指定 SIWC，则暂不恢复。用 `/astra-agents status` 区分当前状态和已保存的默认模式。

**跨机同步**：pi-sync 3.1.4 只同步 `agentMode`，不传递工作者上下文、工具授权或 `agentOptions` 的预算等本机参数。主力机选择模式后在系统终端运行 `pi-sync publish`；其他电脑运行 `pi update --extensions`，核对编号，重启 Pi。开发模式可使用接收机已有的编辑和终端权限。若某台电脑只允许只读，可在该机的 `settings.json` 合并 `"sync":{"overrides":{"astra":{"agentMode":"readonly"}}}` 后更新。

**路由**：只在网关独立 Codex 目录声明 `multi_agent_version=v2` 时允许启用，主、子请求均限定 Codex，子会话使用独立键和连接。显式 SIWC 时请先 `/astra-route auto`。不与 `/goal`、`/persistent` 混用。启用时屏蔽通用 `subagent`，不向 SIWC 或通用委派降级。两路订阅都拒绝托管 `multi_agent`，SIWC 还会拒绝历史中的 `agent_message`。Codex 对保留函数有结构校验：`list_agents`、`wait_agent` 省略空的 `required`，`timeout_ms` 声明为 `number`。WS 的 `siwc_ws_rejected` 不能单独判定原因。

**手动压缩**：空闲时可直接执行 `/astra-compact now`，无需关闭 V2。压缩只处理主会话，仍走 Codex；不调用工具，不启动或清空工作者。分工前已确认的压缩可以继续回放；如果分工期间生成了包含临时协作记录的新回放，任务结束后会丢弃它。

离线测试：`node --experimental-strip-types --test pi/test/agents.test.mjs`；下文的 `pi/test/tools-rpc.mjs` 还覆盖真实 Pi、模拟上游的 SSE/WS 及关闭后通用模式恢复。

以下为**可选的真实额度测试**（`PI_SDK_PATH` 指向 Pi 安装包目录）。两名工作者分别读取随机码，核对并发、两份原生答案和最终校验码；不带入当前项目。`agents-dev` 还在独立临时目录中允许一次固定的 write、edit 和 `node --check demo.js`，并检查最终文件内容。`agents-effort` 用 medium 主模型，核对一个显式 low、一个省略档位的工作者，以及上游实际回报。只看到部分正确文本而没有完成终态不算通过。

```sh
node tools/siwc_pi_verify.mjs --live codex ws agents
node tools/siwc_pi_verify.mjs --live codex sse agents
node tools/siwc_pi_verify.mjs --live codex ws agents-dev
node tools/siwc_pi_verify.mjs --live codex ws agents-effort
```

## 不依赖新网关的本地功能

```text
/goal 只检查当前仓库的测试失败，找出原因，运行最小回归并报告，不做部署。
/persistent agent 2
/persistent status
/persistent off
/persistent stop
```

- `/goal 文本` 直接启动目标。`/persistent agent [1-5]`（或 `on`）只预置**下一个**任务；默认最多 3 次额外续跑。没有预置时 `/goal` 使用本地模式。扩展把续跑说明追加到当前任务末尾，不改写最早的系统提示，以减少缓存前缀变化。模型判断仍有可执行的下一步时，末行用 `[[ASTRA:CONTINUE]]` 请求续跑。完成、阻塞、无进展、重复步骤、中止、出错或已有排队输入时不按此标记追加。WS 原请求重试不注入续跑提示，与本地目标续跑分开。经过 20 分钟或累计输出达到 80,000 token 后不再注入续跑。这些边界只控制扩展追加的请求，不取消普通工具循环，不是整次运行的计费硬上限。
- `off` 关闭预置或不再续跑，`stop` 同时尝试中止当前持续任务；普通任务用 Esc。没有系统后台服务、定时唤醒或重启自动恢复。

## 推荐：订阅通道上的计时与原生压缩

在新会话里逐行输入。也可指定 siwc。压缩是会话级开关，计时只针对下一项任务，二者可以单独使用。

```text
/astra-route codex
/astra-compact codex
/persistent client 60
只读检查该项目测试失败的原因，给出可复现的证据与建议，完成即停。
```

- `/astra-compact now` 空闲时立即请求一次原生内联压缩，消耗模型额度。只对本轮使用低阈值（通常 2048 tokens），不改变常规模式。如果已设置更低的固定阈值，则沿用较低值。无需再发送问题。先关闭托管工具（`/native-tools off`），保持 `retry.provider.maxRetries` 为默认的 0。它不会消耗预置的 `/persistent` 任务。
- 这次请求会在 Pi 历史中追加一条隐藏的维护消息和模型的简短回复，禁用工具。仅这轮请求 `reasoning.effort=low`，输出上限为 16,384 tokens（含推理，若模型或 Pi 给出更低上限则沿用），不改变后续任务的思考档位。**回复 `OK` 不等于压缩成功**；只有扩展提示「已确认本次原生加密压缩」才表示收到了可回放的结果。上游未触发、请求中断或结果无效时不会改用文本摘要。自动压缩关闭时也可执行 `now`；之后只回放已确认的结果，不会持续请求压缩。再次执行 `/astra-compact off` 可清空回放。
- 若看到 `Response was truncated before completion` 和 `max_output_tokens`，表示整轮输出预算耗尽，即使已显示 `OK` 也不能回放这次结果。`Auto-compaction cancelled` 是扩展拦住了 Pi 的本地摘要恢复，不是再次请求原生压缩。`organization_mismatch` / `prefix_mismatch` 则是上游移除了组织或输入前缀不匹配的历史推理项，和输出截断分开判断。
- `/astra-compact codex` 取 Pi 当前模型的配置窗口 `contextWindow` 的 90%，向下取整。872,000 对应 784,800 tokens；272,000 对应 244,800。它只设压缩阈值，不选路由，不改变 Pi 窗口或本地摘要设置。
- `/astra-compact auto` 仅发送 `context_management: [{"type":"compaction"}]`，不传 `compact_threshold`。上游是否触发、何时触发取决于通道，不保证按任务动态调整，也不自动回退到固定值。此前真实测试使用显式阈值 2048，不能证明省略阈值时的行为。
- `/astra-compact 200000` 显式指定固定阈值，须为至少 1024 且低于配置窗口的整数。极低阈值只用于测试，可能导致每轮压缩并增加开销。
- `/astra-compact status` 显示模式、已确认的加密压缩次数、最近一次确认压缩的请求输入量（上游 `usage.input_tokens`，不是触发阈值或节省量）和最近请求省去的历史项数。更换模式或阈值会清空内存回放和计数。`/astra-compact off` 关闭并保存，下次请求使用 Pi 的完整当前历史；可用 `/astra-compact codex` 重新开启。
- 使用 [Responses 原生内联压缩](https://developers.openai.com/api/docs/guides/compaction)，不是单独的 /responses/compact 端点。只有完整响应中的加密 compaction 项才能触发。Pi 对原始输入前缀与助手锚点做校验，之后仅精简发给上游的请求，保留指令、最新压缩项、配置更新和完整后缀。若切断工具调用与结果配对，或属于媒体、托管工具、托管原生计时请求，则不做前缀裁剪。不删除或替换 Pi 的原始消息。手动压缩当轮的用量仍反映压缩前的输入，下一次普通请求才使用新窗口。
- 系统摘要、切换分支、路由或模型、重载及单次计时任务结束会清除相应的回放。原生压缩不能替代 Pi 的本地压缩或持久备份；跨身份不能保证密文仍可用。保留大量原始用户消息时，上传体积下降不代表计费 token 也下降。

## 客户端计时实验

安装新版扩展并 `/reload` 后，在新会话里试一个有明确验收条件的小任务：

```text
/persistent client 10
只读检查该项目的失败测试，给出最小复现和修复建议，完成即停。
```

- `/persistent client [分钟]` 只预置下一次用户任务，也可以接 `/goal 目标`。默认 30 分钟，可填 1–1440；从任务开始计时，不要求切换路由。状态栏显示 **Pi 时限**，不会显示 `∞ API`。仅此任务用 `reasoning.effort="disabled"` 代替固定推理档，扩展暂不请求 Fast。`disabled` 是 Codex 在此模式采用的传输值，不是更高的推理档；没有证据表明效果优于 Max。
- Pi 临时提供只读函数 `curr_time`；如与已有工具冲突或被 Pi 的工具白名单排除，不要开启。预算说明只为该任务注入，工具续轮与重试不会刷新截止时间。启停会改变请求选项和工具列表，可能导致一次全量上传或影响缓存。不要在重要长会话中来回试验。
- 该模式使用 Pi 普通工具循环，不发送托管 `clock`，不注入额外续跑轮次，不让模型等满时限。模型可提前结束，Pi 进程须保持运行。时限到后扩展尝试中止当前运行，不是后台作业、硬计费上限或外部操作回滚。`/persistent off` 移除计时但不取消正在执行的工作；要中止用 `/persistent stop` 或 Esc。任务结束、排队的下一条用户消息、切模型/分支或重载都会清除计时状态。

## 原生请求开关

建议先用新会话，一次只启用一项。上面七项设置与团队调度参数会保存，其他选项按命令说明在当前任务或会话生效。实验性选项可能导致上游报错、消耗更多额度或把更多内容发给上游；不支持时先 `/astra-reset`。扩展不在请求出错后自动改成另一种协议重发。

| 命令 | 行为 |
|---|---|
| `/astra-ws on`、`/astra-ws status`、`/astra-ws off` | [WebSocket 增量传输](websocket.md)。须新版网关启用；可在个人默认值中预置。 |
| `/capabilities local` | 只看本地状态及命令。 |
| `/astra-agents on`、`readonly`、`status`、`off` | [Codex V2 原生多智能体](#codex-v2-原生多智能体)，初始关闭，模式持久化并支持同步。 |
| `/capabilities` | 读取当前已配置网关的缓存快照。不使用推理请求，不记录 API Key，不跟随重定向。 |
| `/astra-route codex`、`/astra-route siwc`、`/astra-route auto` | 两种显式路由先确认网关支持 `route_selection`，否则保持原设置。`auto` 回到原路由。更换路由会清空回放和持续模式预置，建议开启新会话。 |
| `/persistent native [0-3]` | 须先显式选通道。公开 Responses beta：不设固定 effort，发送托管 clock、24h deadline、store:false 和加密推理回传。数字为额外续期上限，默认 0。只在有合适的工具结果时申请，确认 updated 和更晚的截止时间后才计数。不是运行保证。 |
| `/persistent hybrid [0-3]` | 同样要求服务端支持，最多另加三轮由模型请求的 Pi 复核；不是原生失败后自动降级。 |
| `/persistent pause`、`/persistent resume [0-3]` | 原生任务断点只保存当前分支的进度书签，不存上游状态。重新打开原会话，选择原通道后手动恢复，重新申请窗口。媒体及托管工具除外。 |
| `/fast on`、`/fast off`、`/fast status` | 开关保存为个人默认值，status 仅查看。启用时两条订阅通道均按各自目录请求 `service_tier=priority`。`Fast→default` 表示上次实际回报默认档；`Fast?` 表示已开启请求但尚未确认返回档位，不代表服务端提速。 |
| `/verbosity low\|medium\|high\|auto` | 设置 `text.verbosity`，`auto` 不注入。 |
| `/vision original\|high\|low\|auto` | 默认 `original`，修改用户附件及函数结果的 `input_image.detail`，不能恢复已被 Pi 缩小的图。 |
| `/astra-schema strict\|developer\|both\|off` | 仅对原本没有 strict 设置、字段全部必填且封闭的简单函数 schema 标记 strict；不擅自修改字段。developer 将 system 消息改为 developer。 |
| `/astra-compact now`、`/astra-compact codex`、`/astra-compact auto`、`/astra-compact 200000`、`/astra-compact status`、`/astra-compact off` | 设置或查看内联原生压缩，细节见上文。Pi 的 `/compact` 仍是独立摘要。 |
| `/astra-tools on`、`/astra-tools server read`、`/astra-tools status`、`/astra-tools off` | [原生工具搜索、动态追加和 Lark 补丁](#原生工具搜索和补丁)，默认关闭。与 `/native-tools` 分开。 |
| `/native-tools web image code files:vs_…` | 可选一个或多个，替换当前托管工具集：Web 搜索、PNG 图片生成、代码解释器、已有向量库检索。`/native-tools off` 清除。这是上游执行，不是本地工具审批。 |
| `/astra-save-image 输出.png` | 仅在明确调用时把最近捕获的 PNG 写入新文件；绝不覆盖。关闭托管工具或复位前保存。 |

`原生 API?` 表示未确认。只有观察到 `response.output` 中带有效截止值的 `reasoning_deadline` 才显示确认后的时限。多轮任务中找不到相同的消息/工具锚点、没有观察到截止时间却要求继续调用工具等情况会中止原生续跑并提示。回放只保存按白名单筛选的补充项（总计不超过 16 MiB、256 批），依附于原有消息 ID 和内容摘要；普通文本、工具执行与推理项仍由 Pi 负责。不同会话不复用原生状态。Pi 自身压缩后清除旧计时状态，普通原生任务保留本地总预算，并在下一轮重新确认服务端窗口。只有收到明确的请求前限额及可用的重置时间才能安排长等待；网关未必透传。

### 原生工具搜索和补丁

`/astra-tools on` 一次开启客户端搜索、动态追加和语法约束，`/astra-tools off` 一次关闭三项。`/astra-tools client` 只改搜索模式，不会重新开启已关闭的其他两项。分项命令见[个人默认值](#个人默认值)。切换模式会清空当前传输的增量基线和扩展的压缩回放，第一次重新发送全量历史；不删除 Pi 会话，不撤销文件编辑，不自动新增 MCP 服务器。

- **客户端搜索（推荐）**：上游请求 `tool_search`（`execution:client`）。收到完整的 `tool_search_call` 后，通过 Pi 自带 `tool_search` 检索本机尚未激活的 `codemode` / `deferred` 工具。只把本次匹配、实际激活并由 Pi 声明的定义放入配对的 `tool_search_output`。不会扫描私有凭证、发送整个 MCP 目录或启用未授权的普通工具。允许每轮一次独立搜索、每次最多 8 项，每次启用最多 256 个搜索记录。Pi 必须加载并允许内置 `tool_search`；没有可搜索的工具时可返回空列表。
- **服务端搜索（可选）**：`/astra-tools server read grep` 显式选择当前可用的 `direct` 函数（1–32 个，按实际工具列表填写）。它们的定义会发送给上游，标记 `defer_loading:true`；搜索由上游完成，实际函数调用仍走 Pi。它不是向上游开放本机 MCP 服务器。未选中的普通工具仍可用。
- **动态追加**：复用 Pi 的工具历史，开启会话中途 developer 消息和 `additional_tools`。动态函数声明要明确发送 `strict:false`（已有严格设置除外），不能只靠 `supportsStrictMode:false`：Pi 会省略该字段，上游可能按严格模式编译并拒绝 `subagent.tools` 的 `uniqueItems`。保留本地参数校验。WS 的 `siwc_ws_rejected` 是通用错误，不能单凭此码判断原因。搜索加载的工具不会重复声明，其他新增工具留在对应轮次。可与 WS Only 和 SSE 配合；WS 增量并非缓存命中保证。启用时暂停 Pi 的缓存预热，避免它使用不同的工具声明。
- **语法约束**：为支持语法的 Pi 工具启用 Responses `custom` 格式（包括已启用的 `codemode`）。如允许 `edit` 和 `astra_patch`，同时注册自定义 Lark 工具 `astra_patch`，**不是**订阅入口拒绝的内置 `apply_patch`。可要求模型「用 astra_patch 将现有文件中的两处定义一起替换」。一次只改一个已有普通文件，最多 64 个不重叠替换、256 KiB，使用工作目录下的相对路径；不支持创建、删除、重命名、链接、`.git` 或 `.pi`。不直接写盘，解析后一次调用 `ctx.executeTool('edit', ...)`，沿用 Pi 的校验、权限钩子和文件队列；没有绕过权限的备用写入路径。路径检查不是系统级沙箱。示例工具输入：

```diff
*** Begin Patch
*** Update File: src/example.js
@@
-const limit = 1;
+const limit = 2;
*** End Patch
```

离线验证（Node 24、Pi 1.10，`PI_TEST_CLI` 为 Pi 安装目录下 `dist/bundle/cli.js` 的绝对路径）：

```sh
node --experimental-strip-types --test pi/test/tools.test.mjs
node pi/test/tools-rpc.mjs
```

第二条使用真实 Pi、临时配置和本机模拟上游，验证 SSE、WS 增量、客户端搜索与服务端回放、晚注册工具、补丁及权限拒绝。不需要线上凭证，不代表每个订阅账号均已开通这些协议。

### 一次性媒体

```text
/astra-media image "D:\Screenshots\high resolution.png" -- 看清右下角的小字并解释。
/astra-media audio recording.wav -- 说话人之间发生了什么？
/astra-media video file-EXAMPLE -- 找出画面中第一次出现错误的时间。
```

需交互确认。音频 WAV、MP3、M4A、OGG；图片 PNG、JPEG、WebP。检查文件签名，单个本地文件上限 20 MiB；不是完整的格式或时长校验。原图直接构造 `input_image`，不走 Pi 附件缩放。视频只引用上游已有的文件 ID，需要同一上游账号有权限；不包含本地视频上传、切片或 Files API。媒体字节仅在本次任务内注入请求，包括工具续轮，后续用户消息不继承。扩展不把原始媒体写进会话；上游、其他调试扩展、模型回答及其工具调用可能含相关内容，请勿发送不应外传的文件。

## 上线后验证

1. 在获得部署授权后按既有流程备份并更新网关脚本、重启、检查 `/health`。`SIWC_CODEX_CATALOG_VERSION` 只影响目录查询；不要用改推理头代替协议适配。
2. 由已认证的客户端请求一次 `/v1/models`，让过期目录按正常 TTL 刷新。`/v1/capabilities` 只看当前缓存；`listed:false` 或 `siwc_fallback` 不等于实测不支持。老缓存可能暂时缺少新字段。
3. 在能通过 `127.0.0.1` 访问网关的环境运行下列只读命令。工具默认从 `SIWC_DATA_DIR` 的状态获取网关密钥，或者使用已安全注入的 `SIWC_GATEWAY_KEY`。非回环部署可通过受信任的本地 SSH 转发和 `--port` 访问。不要把密钥放到命令行或提交到 Git。

```sh
python3 -B tools/siwc_native_probe.py
```

**以下每行各发一个真实推理请求，可能消耗额度，非默认验证步骤。** 先验证 baseline，再逐个验证具体功能；每条通道的证据单独记录：

```sh
python3 -B tools/siwc_native_probe.py --live --route codex --feature baseline
python3 -B tools/siwc_native_probe.py --live --route siwc --feature persistent
```

可选 `baseline`、`fast`、`persistent`、`clock`、`client-clock`、`verbosity`、`strict`、`audio`、`image`。`clock` 只测托管时钟；`persistent` 另加公开 deadline 参数；`client-clock` 只观察 `disabled` 回报和本地函数调用请求，不执行函数或提交第二轮，始终不凭此认定托管持续推理已验证。工具要求握手确认通道隔离和单次尝试：不在账号间重放、不跟随跳转，使用合成输入，限定 64 个输出 token 和连接读取超时。即使客户端超时，上游仍可能已处理请求。`advertised` 仅目录；`accepted` 仅观察到成功完成；`verified` 只指观察到指定证据（如截止时间项、示例回复或 schema 符合），不证明持续运行时长、计费或速度；`unknown` 不能作为不支持的结论。
