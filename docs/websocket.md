# WebSocket 传输与 SIWC 缓存对照

## Codex CLI

以官方 **Codex CLI 0.180.0**、`gpt-6.3-astra` 和自定义 Responses 提供商为基准。先确认网关启用了 WS，且 `siwc_gateway.py`、`siwc_ws.py` 已一起更新。旧网关即使声明 `websocket_delta:true`，也可能不识别预热或按轮变化的元数据。只切客户端不能修复旧网关。

合并到 CLI 用户配置 `~/.codex/config.toml`（示例为本机网关，不要把密钥写进项目）。已有提供商只需合并对应字段，保留原有鉴权方式：

```toml
model = "gpt-6.3-astra"
model_provider = "siwc"
# model_catalog_json = "/absolute/path/to/codex-models.json"

[model_providers.siwc]
name = "SIWC Gateway"
base_url = "http://127.0.0.1:8318/v1"
wire_api = "responses"
env_key = "SIWC_GATEWAY_KEY"
http_headers = { "X-SIWC-Upstream" = "codex" }
supports_websockets = true

[model_providers.siwc.capabilities]
remote_compaction = "v2"
```

- `/v1/models` 是 OpenAI 通用格式，不能替代 Codex 完整模型目录。如果 CLI 报目录解码错误，将 `codex debug models --bundled` 的原始 JSON 输出保存到用户目录，按上例设置 `model_catalog_json` 绝对路径。升级 CLI 时重新导出，不手写模型能力。
- 需要 V2 时用提供商级 `X-SIWC-Upstream: codex` 限定主、子请求；不要把 `agent_message` 重放到 SIWC 账号。`codex exec --effort persistent` 是客户端计时，和公开托管 `clock` 不是同一协议。`ultra` 在本版 Astra 上实际请求 `xhigh`，不保证每一题都会分工。
- 预热：只在新连接首帧接受 `response.create` + `generate:false` + `input:[]`，原样转发非生成标记，使用上游真实完成 ID。预热可能上报用量，计为「WS 预热」，不参与会话续轮对照。首份提示即使引用预热 ID 也计为「WS 全量」；检查真正工具续轮要看「WS 增量」且没有 HTTP 回退，不能只看连接 101、`previous_response_id` 或最终答案。
- 增量：忽略 JSON 对象键顺序、每次发送的时间戳、链路跟踪、轮次标识、已识别的轮次遥测和 `stream_options` 的差异，仅用于比较，不删改转发信息。仍校验同连接上次成功响应 ID、会话、线程、模型、推理档位、顶层工具及其他未豁免设置。数组顺序有意义；`additional_tools`、`agent_message`、`compaction_trigger` 可随 `input` 增量传递。切档或压缩后窗口变化由客户端重发全量，网关不拼历史。
- V2 多连接：官方父子线程可以共用缓存键和同一健康账号，各连接的响应 ID、上游连接和在途计数独立。共享绑定不会把换号权交给旧请求；账号或凭据变化、会话绑定被淘汰或过期后，不能再靠相同缓存键恢复旧增量。
- 中止与重试：仅原连接可对正在生成的响应发 `response.interrupt`，核对 `response_id` 和 `discard_partial_items`，转发真实确认。Pi 的 `siwc.ws.prepare/resume` 是单独协议，不向 Codex 注入。上游拒绝返回脱敏错误；只有生成前明确拒绝才转达失效引用或连接到期的重试码。网关不会重放推理。CLI 有自己的重连和 HTTP 回退逻辑，`supports_websockets = true` 不等于 Pi 的 WS Only。

对照：[Codex 增量比较](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/client.rs#L525-L603)、[错误帧](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/codex-api/src/endpoint/responses_websocket.rs#L989-L1069)、[中止与确认](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/codex-api/src/endpoint/responses_websocket.rs#L1118-L1224)。网关比客户端更保守：不整体跳过 `client_metadata`，也不放宽访问策略字段。

### 0.180.0 受控验收（2026-12-24）

本机隔离目录运行原版 CLI、本地修改后的网关和临时账号占位；实际 WS 推理经只读测试连接使用已有 Codex 上游，未部署新网关。只用合成任务，拒绝 HTTP 推理 POST。下表为通过样本，**预热 / 全量 / 增量** 按请求实际用途计算，不把预热后的首份输入算作增量。

| 用例 | 预热 / 全量 / 增量 | 结果 |
| --- | --- | --- |
| 普通 High、Max 各一次 | 各 1 / 1 / 1 | 本机工具盲读随机码，均正确 |
| Persistent | 1 / 1 / 1 | 时钟工具结果与最终时间一致 |
| Ultra 双子代理 | 3 / 3 / 6 | 三条连接，两个文件盲读，收到两份 `FINAL_ANSWER`，汇总正确 |
| Persistent + V2 | 2 / 2 / 4 | 主代理查询时间，子代理读文件，结果正确 |
| Persistent + 压缩 | 1 / 2 / 1 | 低阈值触发加密压缩，重建全量后未明传随机码仍能复述；此前一次也完成传输但答案未精确匹配 |
| app-server 同一线程连续三问 | 1 / 2 / 1 | 第二问增量，第三问由 Low 切 High 后全量 |

这些样本没有 HTTP 推理回退。不是生产部署验收，也不证明 24 小时长跑、跨账号缓存、压缩质量或任意新版本的兼容性。错误、取消、账号淘汰和断线由回环模拟上游覆盖。

## Pi 使用

适用 Pi 1.10.0、Node 24.11.1、`gxy-gpt/gpt-6.3-astra` 的 `openai-responses`。装好 [Astra 扩展](astra-native.md) 后 `/reload`。网关须启用 WS。以下设置命令会自动保存为[个人默认值](astra-native.md#个人默认值)，首次请求前检查网关能力，不在启动时联网。

| 命令 | 用户配置 `ws` | Astra 推理请求 |
| --- | --- | --- |
| `/astra-ws only` | `"only"` | 只走 WS。连接不可用、请求不兼容或重连用尽时停止，不改发 HTTP POST。 |
| `/astra-ws on` | `true` | 优先 WS，允许在确认安全时回退 HTTP SSE。 |
| `/astra-ws off` | `false` 或省略 | HTTP SSE。 |

```text
/capabilities
/astra-ws only
/astra-ws status
```

先在新会话单独测试，别为测速反复切换已有长会话。`/astra-route siwc` 仅用于明确测试 SIWC，并非开启 WS 的必要条件。若网关未声明 `websocket_delta:true`，`only` 阻止推理并在下次请求重新检查，`on` 则保留 SSE。`WS?` 为待使用、`WS full` 为发送全量、`WS Δ` 为增量。状态统计为本会话本次开关期间累计的 WS 请求体字节（不含握手、帧开销和响应），与对应原 JSON 请求体的估算对照；未将 SSE 回退计入。缓存比例为成功响应中有 `cached_tokens` 及总输入计数的样本加权值。上游没有上报时不冒充 0%。统计字节数不是计费 token，连接复用也不保证命中 Prompt Cache。

`/astra-reset`、切换模型、切分支、重载或结束会话会卸载传输并清空连接状态。回到目标模型时会重新应用个人默认值，已保存的 WS 策略跨复位保留。更换路由、压缩历史会释放连接。`/astra-ws off` 在任务结束后恢复 HTTP 并保存到用户的 `siwc-astra.json`，不修改全局 `settings.json`。不要将 API 改成 `openai-codex-responses`；它要求其他身份和路径。WS 模式复用 Pi 自带的 OpenAI Responses 适配器与认证，仅替换这条会话的底层传输。

## 大上下文上传与超时

限流后新连接不能复用旧的 `previous_response_id`，即使刚才只发了一小段工具结果，重试也可能要上传几 MB 的全量历史。先看 Pi 页脚：

- `WS 全量上传 5.8/8.3 MB · 限流后重试 1`：当前连接上网关确认收到的正文 / 本次实际发送的 UTF-8 正文总量。使用十进制 KB、MB。重连从零上传，不是断点续传。上传回执至多每秒一次，收完立即确认。
- `WS full · 等待响应` 或 `WS Δ · 等待响应`：网关已收完整个请求，正在等首个模型事件，不表示上游已执行。收到事件后恢复 `WS full` 或 `WS Δ`。
- `WS 上传停滞超时 · 重连 1/3`：网关明确未提交；`续收` 只查询原请求，不会另发推理。用 `/astra-ws status` 查看回执支持、网关报告的上传超时次数及最近异常。Pi 限流重试、WS 重连和「原请求重试」是三个不同的计数。

**上传和推理分开计时。** 每次上传初始 120 秒，按已收到的正文每 16 KiB 延长 1 秒，最多 15 分钟，仍受连接寿命限制。连续 30 秒无正文进度则停止；Ping、客户端声明的大小和其他连接的流量不续期。网关日志 `WS timeout stage=upload` 的 `cause=idle/limit/age` 分别表示停滞、上传总时限、连接到期。此时换账号不能解决带宽问题。

网关在 `/v1/capabilities` 声明 `features.websocket_upload_progress:true`，扩展通过 `siwc.ws.prepare` / `siwc.ws.ready` 双向确认 `upload_progress:true` 后启用。只在当前连接发送 `siwc.ws.upload`，不转发上游、不纳入续收偏移或模型输出。客户端留出网络余量（45 秒无回执或单次上传达到 15 分 15 秒），本地超时**不证明未提交**。上传完成后才开始 Pi 配置的响应等待（默认 300 秒，后续按事件重置）；Esc 和任务自身的总时限始终有效。旧客户端不会收到新控制帧；旧网关不提供进度，扩展从发送请求时开始等首帧。完整功能需更新两端。

## WS 断线续收与原请求重试

`WS interrupted; not replayed` 表示已收到至少一个响应事件（可能只是 `response.created`），但没有收到正常结束事件。**未重放原请求，不等于没尝试重连。** 在原会话执行 `/astra-ws status`：`重连` 统计重连尝试，`恢复` 统计成功补收完成的响应，`原请求重试` 统计确认上游中断后实际重新提交的次数。看到 `WS?` 时尚未检查网关。跨机先用 `pi-sync status` 核对快照和单机覆盖，消费机更新用 `pi update --extensions`，重启 Pi 后再查。旧扩展只有 `only` 模式支持续收；仓库更新不等于部署或发布。

只约束本扩展接管的 Astra Responses 推理。能力查询仍用 HTTP GET，WS 仍需 HTTP Upgrade；Pi 适配器在进程内按 SSE 格式解析 WS 事件，不会因此向网关发送 HTTP 推理请求。其他模型、单独的工具扩展和探测脚本不受这个开关控制。

- **提交前**：`only` 遇连接失败、网关明确未提交或增量引用在生成前明确失效时，最多重连 3 次，等待 2、4、8 秒，Esc 可取消。`on` 在确认安全时仍可回退 SSE。重发用原始完整输入，不带旧连接的 `previous_response_id`，成功后可恢复增量。已引用账号专属资源的请求不自动改投。限流仍单独遵循下文的 Pi 重试策略。
- **原响应续收**：网关声明 `features.websocket_resume:true` 时，`on` 和 `only` 每次创建前都用 `siwc.ws.prepare` 取得短期随机请求 ID。Pi 与网关异常断线后，在同一请求的 2、4、8 秒重连预算内，用新 WS 发送 `siwc.ws.resume` 和已接收的事件数，只订阅缺失事件，不再创建推理。正在运行的原连接继续读取上游；已完成的可直接补发剩余结果。续收连接只读，下一轮另开 WS 发完整上下文。
- 恢复仅限同一网关进程、同一鉴权、会话头和显式路由。异常断线后若无订阅者，网关最多再等 45 秒；正常取消则关闭上游。网关只在内存中短暂保留已发往客户端的响应事件（可能含模型输出和工具参数），不落盘、不记录请求 ID 或提示词。最多 24 条记录，每条最多 4 MiB、8192 个事件；完成后保留至多 60 秒，同连接开始下一轮时提前清除。超限不影响原连接正常收取。
- **原请求重试**：两端都更新且网关声明 `features.websocket_upstream_interrupt:true` 才生效。若网关在流中遇到上游连接丢失或读取超时，续收时会在全部缺失事件之后给出 `siwc.ws.interrupted`。这只证明流已断，不证明上游未执行。仅对普通任务和本地 `/goal`，且本轮只有已知文本或推理事件、没有工具调用时，Pi 才能重试一次。
- **不发“继续”或任何隐藏提示**。Pi 保留失败记录，只从模型上下文移除本次失败的助手消息。重发前校验完整请求体、网关地址、鉴权、会话和指定路由的摘要，任何变化都停止。新 WS 发完整输入，不复用旧连接的 `previous_response_id`。例：读文件已经完成，模型分析时断线，则以相同的读取结果重新请求分析，不重新执行读取。**重试是重新生成这一轮，可能额外消耗额度**，不会拼接半截回答，也不保证逐字相同。每次任务最多这样重试一次；`retry.enabled:false` 或 `retry.maxRetries:0` 禁止这项重试，不影响只读续收。
- **不会重试已开始的请求**：无明确中断标记（如网关重启、旧网关、记录丢失或超限）、策略拒绝、生成失败、未识别的事件、工具调用或托管工具、账号专属资源、`/astra-media`、手动压缩、原生或客户端计时任务、Esc、已有排队消息。`siwc_ws_interrupted` 是客户端错误，不代表上游返回 HTTP 400。停下时请先核对实际结果，再决定是否继续；不要仅凭没看到回复就重做有副作用的操作。

## 网关安装与回滚（取得单独部署授权后）

Python 3.10+。在现有服务目录放置同一版本的 `siwc_gateway.py`、`siwc_ws.py` 和 `requirements-ws.txt`。可使用独立虚拟环境，或为服务私有的依赖目录：

```sh
python3 -m pip install --only-binary=:all: --require-hashes --no-deps --target ./ws-deps -r requirements-ws.txt
PYTHONPATH="$PWD/ws-deps" SIWC_WEBSOCKET=1 python3 -B -m unittest -q
```

实际运行的服务需设置 `SIWC_WEBSOCKET=1` 与指向 `ws-deps` 的绝对 `PYTHONPATH`，不要覆盖已有依赖路径。服务器只需现有端口，不另开监听。客户端至网关使用 WSS 或受信任的加密私网；普通 `ws://` 本身不提供传输加密。反向代理需允许 HTTP/1.1 Upgrade、Authorization 和长连接；不支持 URL 密钥或网页 Origin。上游仅使用固定的 HTTPS API 地址对应的 WSS 路径，校验证书，不跟随重定向。

先备份代码、保留旧服务配置。若不启用，保持 `SIWC_WEBSOCKET=0`，原 HTTP 接口不依赖额外模块。网关回滚先关客户端 WS，移除本次启用的环境配置，恢复旧脚本并重启，检查 `/health` 和 `/v1/capabilities`。服务端升级、重启会清空进程内账号绑定；无需迁移账号数据。

## 传输边界

- 单个 socket 绑定单个会话、路由和账号；不做 `stream_id` 多路复用。一条连接最多同时处理一次 `response.create`。WS 仅支持 Astra 的无状态、非后台生成，`store:false`，不覆盖 Chat、后台任务或独立压缩端点。服务端最多 12 个 WS 连接，空闲 240 秒，最长 40 分钟，单条消息上限取网关限制与 128 MiB 的较小者（网关不限时仍为 128 MiB）。[上传时间随实际进度延长](#大上下文上传与超时)。客户端在下轮请求前更换已满 39 分钟的连接。
- Pi 本地保留可重放的完整上下文。对输入前缀做 SHA-256 摘要并校验上一轮模型输出和请求选项；只有完全兼容且有新增内容时才带 `previous_response_id`。正常工具回传和用户追问均支持。配置、工具、提示、凭据、会话或路由变化时使用全量或新连接。不把跨账号的响应 ID 当成可用引用。CPU 仍需构建 Pi 的完整请求，本次优化主要针对网络传输。
- 上游 WS 握手 401 时仅在原账号正常续期后再握手一次；403 不重试。若仍被拒绝，返回 `siwc_ws_auth`，日志仅记录状态码和尝试次数，不转发上游原文。`siwc_ws_rejected` 不是可安全重发的信号。
- 普通 `on` 模式正常时保持会话绑定和增量传输。网关选择账号、复用连接前都检查冷却和缓存的 Codex 额度。旧连接因账号状态等变化在提交前被网关明确拒绝时，客户端先新建一次 WS，发送完整上下文。新连接不可用或增量引用明确过期且尚无输出时，可回退原始 SSE 全量请求。
- WS 握手或第一次响应事件明确限流、且还有同一路由允许的其他账号时，网关为下一次请求预留新绑定，不重放请求。扩展把这次拒绝交给 Pi 的原生重试（默认最多再试 3 次，间隔 2、4、8 秒，遵守个人设置和取消）。不会另弹限流警告，也没有 SDK 额外重试。新连接首轮发送全量，不携带旧的 `previous_response_id`，成功后可再用增量；不保证跨账号保留缓存。需同时更新网关和扩展；旧网关把生成失败和首帧拒绝合并，不提供 `retryable:true` 时不会触发 Pi 重试。视频文件、向量库或代码容器等账号专属资源不走这条自动重试路径。
- 已收到 `response.created`、输出或工具事件、执行结果不明的断线、明确的 `response.failed`，或当前路由没有其他可用账号时，新网关不会建议重试。不会把请求改投显式路由以外的通道。
- 客户端传输层不重复执行工具。Pi 在原生重试和排队消息处理完后才决定是否重试中断的请求。WS 没有跨进程恢复，也不是“更高推理档”。

## 2026-12-14 受控实测（小样本）

使用随机前缀和合成文本，不发送用户项目。重复对照经认证的已部署 HTTP 网关，指定类型、单次尝试，核对相同账号；另做只读独立上游对照及服务器隔离 WS 实例测试。下表为上游 `usage.input_tokens_details.cached_tokens`，不是根据耗时推测。相邻试验使用不同随机前缀、输入约 2,000 token，不能将组间差值当成普遍速度提升。

| 链路 | 第 1 轮 | 第 2 轮 | 第 3 轮 |
|---|---:|---:|---:|
| SIWC HTTP 重复、只改尾部 | 0 | 0 | 0 |
| Codex HTTP 重复、只改尾部 | 0 | 1,920 | 1,920 |
| SIWC HTTP 全历史续问 | 0 | 0 | 0 |
| SIWC 同一 WS、全历史续问 | 0 | 0 | 1,920 |
| SIWC 隔离网关 WS、增量续问 | 0 | 1,920 | 1,920 |

在两名 SIWC 账号的较长 HTTP 重复测试（约 3,850 token）中，分别测过有/无额外 session_id，两组第二轮均为 0；不是严格单变量归因。WS 增量三轮请求体为 9,349、360、360 字节，输入计数 2,013、2,031、2,050，两次追问均准确返回只出现在首轮的标记。证明这次 SIWC 有缓存读取和会话续接，不能推出 SIWC HTTP 永不缓存或 WS 每轮必命中。Codex 的 WS 升级握手 101 成功，但实际创建时返回 429，未验证其增量效果。未做账号切换规避限流。

## 生产入口复验（2026-12-14）

已按授权部署网关侧可选模块和独立依赖；客户端仍需主动开启。认证升级握手 101，未认证 401，默认 HTTP 健康检查 200。用安装副本的传输层及 Pi 内置 Responses 适配器通过生产网关、指定 SIWC 发送合成文本（low、最多 40 输出 token）。

| 请求 | 对应 HTTP 全量请求体 | 实际 WS 请求体 | 输入 | 缓存读取 | 检查 |
|---|---:|---:|---:|---:|---|
| 首轮 | 8408 B | 8419 B | 1677 | 0 | OK |
| 增量 1 | 8711 B | 419 B | 1695 | 1664 | 前文标记正确 |
| 增量 2 | 9016 B | 419 B | 1714 | 1664 | 前文标记正确 |

后两轮合计请求体减少约 95.3%，仅说明上传量，不能外推到计费、推理质量或生成吞吐。独立全量 WS 测试也观察到缓存读取，因此不能断言只有 previous_response_id 才能命中。当时 Codex 在生产 WS 的受控小请求回 429，旧版未重放；该样本不能说明整个通道不可用。时间、授权、并发和上游策略都可能影响结果。不要为了这些数字在正在进行的长任务中切换账号类型。

## 回归

```sh
python -B -m unittest -q
# 可选：PATH 中有官方 Codex CLI 0.180.0、已安装 requirements-ws.txt；临时配置 + 模拟上游
python -B tools/siwc_codex_verify.py
node --experimental-strip-types --test pi/test/astra.test.mjs pi/test/transport.test.mjs
# PI_TEST_CLI 指向 Pi 的 dist/bundle/cli.js 文件
node pi/test/rpc-smoke.mjs
python -B test_siwc_ws.py
```

WS 单元测试未安装可选依赖时跳过；最后一条需安装依赖。集成测试使用真实 Pi CLI、临时虚拟配置、回环 WS 网关和模拟上游，验证读取工具结果、用户追问、修改设置、切换路由、缓存统计、自动/手动退出。模拟 5 轮请求均带 `service_tier=priority`，首轮自动启用 WS，随后两轮增量，修改参数和路由时各发送一次全量。另用真实 Pi 和模拟上游验证工具回传遇到连续 3 次首次拒绝后恢复、工具只执行一次、下一轮恢复增量，以及重试用尽和生成开始后拒绝时停止。另覆盖 `only` 禁止 HTTP、两种模式断线续收且工具只执行一次、上下游先后断开时核对重试前后的完整请求相同、二次中断/工具调用/排队消息不再重试、增量引用失效后新 WS 全量恢复、认证拒绝及慢上传。慢上传场景在工具增量被 429 拒绝后，让全量重试的接收暂停时间超过配置的 SDK 超时，检查网关进度、Pi 页脚、仅执行一次工具且不回退 HTTP。所有测试均不需要生产账号。

参考：[WebSocket mode](https://developers.openai.com/api/docs/guides/websocket-mode)、[Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)。
