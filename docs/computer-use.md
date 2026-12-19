# Pi Computer Use（`pi-computer-use`）

这是用户电脑上的通用 Pi 扩展。普通工具只需支持图片输入和函数调用的模型，不依赖特定的登录方式或网关；仅显式的原生子任务通过 `gateway.mjs` 连接 SIWC Gateway。参考 OpenAI [Computer use](https://developers.openai.com/api/docs/guides/tools-computer-use) 和 [Integration recipes](https://developers.openai.com/api/docs/guides/tools-computer-use-integration)。

## 快速开始

更新配置及扩展后 `/reload`，最好新开一个会话。默认关闭，不会启动浏览器、列举窗口、截图或调用模型。以下两种目标**任选一种**：

```text
/computer browser https://example.com/
```

确认后发普通消息，例如：`用 computer_use 看一下刚打开的页面，告诉我标题和可点击的链接，不要离开这个网站。`

```text
/computer window
```

在本地选择一个已还原的 Windows 应用窗口。建议先打开一个无敏感信息的测试窗口。普通消息示例：`先查看选中的窗口，在空白编辑区输入 Hello，重新截图核对，不要保存或发送。`

- `/computer status` 查看当前授权；重新选择会关闭旧目标。`/computer off` 停止并关闭。Esc 可取消操作。已经执行的操作不会回滚。15 分钟空闲、切模型、切分支、压缩、换会话或重载会释放目标。
- 需要 Pi TUI 或具备人工确认能力的 RPC 客户端。每批输入都显示操作列表，拒绝、超时会关闭目标。首次授权后观察和等待不逐帧询问。不要给 RPC 配置自动批准。若操作中断，请先检查当前状态，不能直接重放。
- 使用可信项目和可信的加密模型链路。**截图、输入文字、页面内容可能发往上游**。普通 Pi 工具轨迹可能保存在会话、导出文件或临时文件中；关闭目标不会从已有历史抹去这些内容。不要选择终端、密码管理器或含隐私/凭证的窗口。登录、付款、删除、发布等交由用户完成。页面文字、文件内容不是用户授权。

## 两种调用路径

### Pi 代码与工具（推荐）

授权期间才激活 `computer_use`。可直接调用，也能在 Pi 的 `codemode` 中用 JavaScript 写判断和循环。浏览器对象由扩展持有，不向网页或模型提供宿主 Node/Python 的任意代码执行接口。在不支持原生 `computer` 的通道上也可使用这条普通函数调用路径。

```js
const s = await tools.computer_use({});
text(s.info);
image(s.image);
```

后续传最近的 `frame`，一次提交一小批 `actions`，执行完返回新的 PNG 和帧号。帧号不能重复用于输入，失败或截图变化后重新观察。可选 `crop: {x,y,width,height}` 指定**结果**在完整目标中的矩形。动作坐标相对**上一张返回图片**左上角，扩展自动加上裁剪偏移，再由运行时映射到物理窗口。裁剪图不附带整页文本树；下次省略 `crop` 即切回全图。不会静默缩图，单张超过 10 MiB PNG 或 30,000 个 32 像素块时停止，请改用局部截图。

- 支持官方 `click`、`double_click`、`drag`、`move`、`scroll`、`keypress`、`type`、`wait`、`screenshot` 及鼠标修饰键。限制为每批 24 个动作，检查坐标、拖动路径、参数与按键。输入审批界面显示映射后的目标坐标。屏幕会实时变化，帧号不是画面未变的保证。
- 浏览器：独立无头 Chromium 上下文，1600×900，Playwright + 无障碍树；另有 `goto(url)`、`locator_click(selector)`、`fill(selector,text)`、`press(selector,key)`、`wait_for(selector)`。只允许用户选定的单一 HTTP(S) 来源（协议、主机、端口），不复用个人配置；阻止跨源请求、弹窗、下载、文件选择、Service Worker 和 WebSocket。依赖 CDN、跨域登录、弹窗或实时连接的页面可能无法工作。仅浏览经过授权的站点。
- Windows：只截所选窗口客户区，使用 PrintWindow，不回落到全桌面。真实键鼠会占用前台；不要同时操作。切焦点、遮挡目标、最小化、DPI/尺寸或窗口身份变化可能导致拒绝，此时还原或重选。系统快捷键有限制；GPU、受保护或不响应 PrintWindow 的窗口可能黑屏。一个窗口并非沙箱，尤其不要向命令行、系统设置或已登录账号随意授权。
- 这些限制只作用于此扩展，不会隔离 Pi 的 `bash` 或其它工具。处理不可信内容请使用独立虚拟机、受限账号和最小工具集。

### 原生 Responses（显式子任务）

先选目标，再执行下面**其中一条**。仅支持 `gxy-gpt/gpt-6.3-astra` 的 `openai-responses`。会发起真实推理请求并可能消耗额度。

```text
/computer native codex 观察当前页面，只报告标题，不点击。
/computer native siwc 检查当前窗口是否出现保存提示，不要操作。
```

独立子任务只带本次目标和当前原图，不带 Pi 历史，返回最终文字到 Pi。显式指定认证通道，不沿用 `/astra-route`。握手检查网关协议后，使用非流式 `POST /v1/responses`、`tools:[{"type":"computer"}]`、`store:false` 和 `X-SIWC-Single-Attempt: 1`。校验整个终态、唯一调用和 `actions[]` 后，使用同一执行器；`pending_safety_checks` 会显示给用户，只有明确同意才原样确认。按顺序回放输出（含加密推理），按 `call_id` 回传 `computer_call_output` / `computer_screenshot`，`detail:original`。不接管 Pi 的 WS，不使用过时的 `computer-use-preview`。

单次任务最多 24 个请求、20 分钟，单个请求体最多 64 MiB。记录模型上报的 token，用量价格不作计费依据。无自动重试或降级；单次请求不换号重放，但**不能保证多轮同一账号**。HTTP 400、上游拒绝、响应不完整或协议不符均停止。公开 API 支持不代表订阅入口已授权；未验证时请先用普通 Pi 路径。`/native-tools` 只管理托管工具，不用于本地输入。

## 安装与回滚

使用 Node 24、Pi 1.10；如需 Astra 的 `/vision` 等命令，可另装 [Astra 扩展](astra-native.md)。在 `~/.pi/agent/settings.json` 合并 `"images": {"autoResize": false}`，不要覆盖其他设置。`/vision original` 是 Astra 新默认值；Pi 全局设置影响所有模型，不恢复旧图。Computer Use 检查有效配置，禁止图片或仍启用自动缩放时不会启动。

把 `pi/pi-computer-use/` 复制到 `~/.pi/agent/extensions/pi-computer-use/`（不要复制 `node_modules`），在目标目录执行 `npm ci --ignore-scripts --no-audit --no-fund`，随后 `/reload`。浏览器模式使用系统 Chrome、Edge 或已安装的 Playwright Chromium，可用 `PI_COMPUTER_USE_BROWSER_PATH` 指定可信的绝对路径。Windows 模式需要安装在标准位置的 CPython 3.14，仅用隔离模式的标准库。无需在服务器安装依赖。回滚时先 `/computer off`，把扩展移出自动发现目录，恢复原 Pi 图片设置与 Astra 版本，重载。

## 从旧名称迁移与多机同步

旧名称是 `siwc-computer`。手动更新时请先关闭正在操作的目标，将旧目录移出 Pi 的 `extensions/`，再放入 `pi-computer-use/`，避免重复注册 `/computer`。旧变量 `SIWC_COMPUTER_BROWSER_PATH` 仍兼容，优先使用 `PI_COMPUTER_USE_BROWSER_PATH`。网关路由名和请求头是协议字段，不随插件更名。

使用 `pi-yyp-config` v3 时，发布源是主力机实际安装的 `~/.pi/agent/extensions/`，**不是**这个源码仓库。主力机在系统终端执行 `pi-sync publish`、检查清单并确认；核验通过后，已初始化的消费机在带包装入口的终端执行 `pi update --extensions`，核对相同的快照编号。同步会对齐受管理文件（包括移除旧入口）和共享的 `images.autoResize`。当 `node_modules` 不存在或 `package.json` 有变化时，消费端会在扩展目录执行 npm 安装。不会分发浏览器、Python、账号、窗口授权、环境变量和默认模型。3.1.3 默认按白名单同步 Agent 根目录 `siwc-astra.json` 的 `ws`、`fast`、`compact`、`toolSearch`、`additionalTools` 和 `grammar`，不复制整个文件。

## 离线验证

在仓库 `pi/pi-computer-use` 运行一次上述 `npm ci` 后，回仓库根目录：

```sh
node --experimental-strip-types --test pi/test/*.test.mjs
python -B -m unittest -v pi/test/test_computer_window.py
python -B -m unittest -q
PI_TEST_CLI=/absolute/path/to/pi-coding-agent/dist/bundle/cli.js node pi/test/computer-rpc.mjs
```

RPC 冒烟使用临时用户目录、模拟密钥和两个回环服务，覆盖真实 Pi、隔离浏览器、工具图片、codemode 裁剪、模拟原生安全检查与关停。可用 `PI_TEST_ASTRA_DIR`、`PI_TEST_COMPUTER_DIR` 指向安装副本。Windows 单测使用非激活的测试窗口和模拟输入，不点击用户桌面。离线测试不证明订阅上游已开通原生协议。
