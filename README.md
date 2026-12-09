# minday · AI 思考记录与主动回顾

> 打开网页倒一句自然语言，AI 自动把待办、进展和碎碎念整理成任务与背景记忆，并按节奏主动递上晨报、晚报与长期滞留任务的打捞建议。

单 Docker 容器自托管 · Node 24 单进程 · 零原生编译依赖 · 数据只存在你自己的 `app.db` 里。

![minday 看板](docs/screenshot.png)

## 它解决什么

- **记录零摩擦**：顶部只有一个输入框，想到什么写什么，`Ctrl / Cmd + Enter` 即发；4 秒内 AI 自动整理，页面实时变成任务卡片。
- **语义分流，不硬造焦虑**：不是每条记录都要变成待办。纯吐槽、碎碎念走 `noop` 静默归档；"最近在备考""下周出差"这类背景会沉淀成记忆，绝不强行制造任务。
- **页面内闭环**：焦点/活跃/打捞卡片可直接「完成 / 推迟 / 放弃 / 误识别」，5 秒内可撤销；每次点击都在原始记录流里双写留底，历史不丢。
- **记忆可查、可纠偏**：记录流抽屉新增「AI 记忆」页签，能看到 AI 沉淀了哪些背景事实（如「最近在备考」），也可以归档 / 恢复，不必再猜"它为什么记得这件事"。
- **主动但克制**：按 Cron 生成晨间定调、晚间捡漏、周期打捞；没有值得打扰的事就保持 SILENT，不发无意义的通知。需要时可通过 Bark / 通用 Webhook / Telegram 推一条。
- **可选外部 Agent 托管**：可以完全关掉内置模型调用（零 API 额度消耗），把整理与回顾交给 Claude Code / Codex / OpenClaw 等外部 Agent，通过 REST API 或 Streamable HTTP MCP 接管。

## 快速开始（Docker）

1. 准备环境变量（至少设置访问密码）：

```bash
cp .env.example .env
# 编辑 .env，填写 APP_PASSWORD
```

2. 启动：

```bash
docker compose up -d
```

默认使用发布镜像 `ghcr.io/rockbenben/minday:latest`；想从源码构建就加 `--build`。

3. 打开 `http://<NAS-IP>:3000`，输入访问密码。

4. 点右上角「设置」→ 选 AI 服务商（Google AI Studio / DeepSeek / OpenAI / Anthropic Claude / 本机 Ollama 等 30+ 家）→ 填 API Key → 「测试连接」→ 保存。存过的厂商会各自记住自己的 Key 与模型，切换不会互相覆盖。

数据只有一份：`${DATA_DIR:-./data}/app.db`。备份或迁移就是复制这个文件，升级镜像不会动数据。

## 环境变量

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `APP_PASSWORD` | 生产必填 | — | 网页访问密码。未设置时只监听 `127.0.0.1` 供本机调试；`NODE_ENV=production` 下留空会拒绝启动 |
| `PORT` | 否 | `3000` | 宿主机端口（容器内固定 3000） |
| `DATA_DIR` | 否 | `./data` | 数据目录，挂载到容器 `/app/data` |
| `TZ` | 否 | `Asia/Shanghai` | 定时简报、日期归档与相对日期推算使用的时区 |
| `PUID` / `PGID` | 否 | `1000` | NAS 上数据目录属主不是 1000 时填写（`ls -nd <目录>` 可查） |
| `HOST` | 否 | 生产 `0.0.0.0` | 监听地址；本机开发默认 `127.0.0.1` |
| `TRUST_PROXY` | 否 | `1` | 反代后面保持 1；直接暴露在公网时设 `0`，不信任 `X-Forwarded-*` |
| `CORS_ORIGINS` | 否 | — | 需要浏览器跨域调用 API 时填写，逗号分隔 |
| `AI_PROVIDER` / `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` | 否 | — | 首次启动时的 AI 配置种子；之后以网页设置为准 |
| `AI_MODE` | 否 | `api` | `external` 表示外部 Agent 托管模式 |
| `COOKIE_SECRET` / `API_TOKEN` | 否 | 首次启动自动生成 | 会话签名密钥与外部捕获 Token，未配置时自动生成并持久化到数据库 |

Cron 表达式、推送钩子、外部 Agent 唤醒 Webhook 都在网页「设置」里改，同样保存在 `app.db`。

## 外部 Agent / MCP 接入（可选）

设置抽屉底部可一键复制「接入指令 / MCP 配置 / Skill 命令」：

- REST：`GET /api/agent/guide`、`GET /api/agent/jobs`、`GET /api/agent/context`、`POST /api/agent/patch`、`POST /api/agent/review` 等。
- MCP：`POST /api/mcp`（Streamable HTTP，`Authorization: Bearer <api_token>`）。
- 外部 Agent 定时轮询 `/api/agent/jobs` 即可：`pending_logs_count === 0` 且没有排队作业时直接退出，几乎不耗额度；有活就 claim → 读 context → 提交 Patch Ops / 发布简报。
- 也可配置唤醒 Webhook（带 HMAC-SHA256 签名），有新记录时主动通知外部 Agent。

## 本地开发

要求 Node.js 24+（使用内置 `node:sqlite`，无需编译工具链）。

```bash
npm ci
npm run dev        # 后端 tsx watch + Vite，打开 http://127.0.0.1:3001
npm run typecheck
npm test
npm run build && npm start
```

结构速览：

- `src/server`：Hono + `node:sqlite` + 原生 `fetch` 双协议 AI 适配（OpenAI 兼容 / Anthropic 原生）+ croner 调度。
- `src/client`：React 19 + Ant Design 6（深色）+ Tailwind CSS v4；带 service worker 的应用外壳缓存，可添加到主屏，断网也能打开页面（接口请求不缓存）。
- `src/shared/providerCatalog.generated.ts`：由 `web-tools-by-ai` 上游同步生成，请勿手改。
- 产品原则、数据库设计与 API 契约详见 [PLAN.md](PLAN.md)。

## 数据与隐私

所有记录、任务、记忆与配置都只存在你自己的 `app.db`；AI 请求由你的服务端直接发给你选定的厂商，本项目不含遥测。请妥善保管 `APP_PASSWORD` 与外部接入 `api_token`。

## License

[MIT](LICENSE)
