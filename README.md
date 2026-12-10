# SIWC_GPT / SIWC Gateway

SIWC（Sign in with ChatGPT）和 Codex OAuth 账号可以接入同一个 OpenAI 兼容网关。提供 Web 管理页、账号状态与续期、模型列表、Chat Completions 和 Responses 接口。另有可选的 HTTP CONNECT 代理，**运行网关不需要启动代理**。

项目只用 Python 3.10+ 标准库，无需安装依赖。这不是官方 OpenAI API，实现依赖上游接口，模型及功能以账号实际权限和上游响应为准。只接入自己有权使用的账号，并遵守上游条款与限制。

## 本地启动

```sh
git clone https://github.com/SomeTestZero/SIWC_GPT.git
cd SIWC_GPT
python3 siwc_gateway.py serve
```

Windows 可把下文的 `python3` 换成 `py -3` 或 `python`。默认只监听本机：

- 管理页：<http://127.0.0.1:8318/>
- 健康检查：`curl -fsS http://127.0.0.1:8318/health`，不需要账号或密钥。
- API Base URL：`http://127.0.0.1:8318/v1`。在另一个终端执行 `python3 siwc_gateway.py key` 查看首次启动自动生成的网关密钥。API 请求用 `Authorization: Bearer <网关密钥>`，不要把密钥放在 URL 或贴到日志、聊天里。

同一个网关密钥也能管理账号。不要提供给不受信任的客户端，也不要把网关或代理暴露到公网；远程使用时建议走 SSH 转发或有访问控制的私网。

## 接入账号

1. 在管理页输入网关密钥，选择 **SIWC** 或 **Codex OAuth**，点击生成授权链接。
2. 在自己的浏览器里完成授权。SIWC 回调到 `http://127.0.0.1:1455/auth/callback`，Codex 回调到 `http://localhost:1455/auth/callback`；这里没有回调服务器，浏览器报无法连接是预期的。将完整回调地址粘贴到管理页提交，不要分享给他人。
3. 在账号池确认类型与状态。授权链接有效期为 15 分钟，仅能使用一次。

也可以用 CLI：`login-new`（默认 SIWC）、`login-new --type codex`、`login-submit`、`import`、`status`、`refresh`、`remove`，具体参数见 `python3 siwc_gateway.py --help`。从已有 JSON 导入时，`access_token` 和 `refresh_token` 可以在顶层或放入 `tokens` 对象内；SIWC 还需该账号签发的 `client_id`，Codex 则需要包含 `chatgpt_account_id` 的 `id_token`。网关更新自己的状态文件，不会回写导入源文件。

| 端点 | 用途 |
| --- | --- |
| `GET /v1/models` | 去重后的账号模型目录；回退目录不代表每个账号都有相应权限 |
| `POST /v1/chat/completions` | Chat Completions，支持流式、非流式及工具调用 |
| `POST /v1/responses` | Responses 转发；发往上游时使用 SSE 且设置 `store:false` |
| `GET /status`、`GET /admin/status` | 账号状态及管理页数据 |

网关会在账号间轮换，遇到上游失败时按账号记录冷却并尝试下一可用账号；后台在 access token 到期前续期。如上游返回新的 refresh token，会原子更新凭证文件。上游不提供额度时，管理页不会拿本地请求计数冒充剩余额度。

## 配置与数据

启动命令和管理 CLI 必须使用同一套网关配置：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SIWC_DATA_DIR` | `~/.siwc-gateway` | 网关与代理的运行目录，建议放在 Git 仓库之外 |
| `SIWC_HOST` | `127.0.0.1` | 网关监听地址；指定 IPv4 或 `localhost`，不支持通配监听 |
| `SIWC_PORT` | `8318` | 网关端口 |
| `SIWC_PROXY_HOST` | `127.0.0.1` | 代理监听地址；指定 IPv4 或 `localhost`，不支持通配监听 |
| `SIWC_PROXY_PORT` | `8319` | 代理端口 |
| `SIWC_PROXY_KEY` | 未设置 | 代理专用密钥；监听非回环地址时必填 |

`credentials.json` 包含网关密钥、OAuth token 和运行状态；在 Linux 上应仅允许服务用户读取（`0600`）。`gateway.log`、`proxy.log` 和凭证备份也不应提交。旧部署的数据不会自动导入；如需迁移，应先备份，确保同一状态目录只有一个网关进程写入。

### 可选代理

```sh
python3 siwc_proxy.py
# 另开终端检查是否启动
curl -fsS http://127.0.0.1:8319/
```

代理支持 CONNECT 和普通 HTTP 转发。HTTPS 的 TLS 由客户端和目标服务建立，代理不解密。代理能访问宿主机可达的目标；仅在本机或可信私网中使用，私网监听还应通过 ACL 限制客户端。可用 `--host`、`--port` 覆盖代理地址；同时设置网关进程的 `SIWC_PROXY_HOST` / `SIWC_PROXY_PORT` 才能让管理页显示正确。优先通过环境变量提供代理密钥，不要写入命令行或服务文件。

### Linux 常驻运行（可选）

[systemd 用户服务模板](deploy/systemd/) 假定代码位于 `~/siwc-gateway`、Python 位于 `/usr/bin/python3`。其他位置请先编辑复制后的模板。以下是在**新部署**中安装网关服务的示例，从仓库根目录执行：

```sh
install -Dm644 deploy/systemd/siwc-gateway.service "$HOME/.config/systemd/user/siwc-gateway.service"
systemctl --user daemon-reload
systemctl --user enable --now siwc-gateway.service
journalctl --user -u siwc-gateway.service -f
```

如果需要常驻代理，可同样安装并启用 `siwc-proxy.service`。两项模板均可从 `~/.config/siwc/siwc.env` 读取上表的配置（`KEY=value` 格式，文件权限 `0600`）。如果需要退出登录后仍运行，由服务器管理员配置 user lingering。

## 测试

```sh
python3 -B -m unittest -v
```

测试使用模拟上游和临时数据，不读取生产凭证，不请求上游服务。
