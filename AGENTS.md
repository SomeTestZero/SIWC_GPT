# AGENTS.md

SIWC Gateway 把自用的 SIWC / Codex OAuth 账号接入 OpenAI 兼容 API；这个仓库不包含线上运行状态。

## 怎么跑

- 启动：`python3 siwc_gateway.py serve`，默认仅监听 `127.0.0.1:8318`；代理是可选服务。
- 测试：`python3 -m unittest -v`，离线运行，不需要账号凭证。

## 约定与边界

- 可以直接用模拟上游和临时数据目录做本地验证；账号状态兼容和续期逻辑改动后跑离线测试。
- 生产服务的部署、重启或数据迁移需要单独确认；仓库更新不会自动上线。
- 不入库真实账号凭证、授权回调地址、私有部署配置或运行日志。提交前检查 Git 暂存内容。

## 去哪找细节

- `README.md` — 启动、账号接入与配置。多图请求遇 HTTP 413 时先看「图片与请求体积」区分本地和上游超限，不能靠切换账号解决。
- `docs/account-automation.md` — 批量加账号自动化（SIWC/Codex）与上游提示词缓存结论。
- `docs/astra-native.md` — `/astra-agents` 用 Codex V2 客户端协议；两路目录都可能标 v2，但 SIWC 拒绝 `agent_message`，历史重放也失败。主、子请求都须限定 Codex；不要用 `multi_agent` 参数或提示词替代。`spawn_agent.reasoning_effort` 只能声明为可选字符串，`enum` 会被上游拒绝，取值在本地校验。
- `docs/websocket.md` — 官方 CLI 的 `generate:false` 空预热不能当成生成，首份全量提示也可能带预热 ID。增量只排除已知传输遥测；V2 父子连接可能共用缓存键，不能混用响应 ID 或让旧连接覆盖新绑定。改协议后用 `tools/siwc_codex_verify.py` 对照真实 CLI（离线模拟上游），不要把 HTTP 回退当成 WS 通过。
- `deploy/systemd/` — 新部署可用的通用服务模板。

- 上游若也有 AGENTS.md，同步后用 `git log <旧基线>..<上游分支> -- AGENTS.md` 审阅改动，有价值的融进来，其余丢弃；解冲突保留本地结构。

## 本文件维护规则

- 只记本项目下次容易做错、又难从仓库查到的关键约束、决策和已验证的坑。
- 结论变化就原地更新，失效就删。不写流水账、临时状态、凭据或隐私。
- 接近 24 KiB 时先去重，细节移至专题文档，只留结论和必要指针。
