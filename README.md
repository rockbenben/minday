# minday

> 随手写一句，AI 拆成待办与记忆，该回头看的它会自己递上来。

单 Docker 容器自托管，数据只存在你自己的 `app.db` 里；AI 请求由你的容器直接发给你选的厂商，没有中转服务器，也不含遥测。

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE) [![365 开源计划 #051](https://img.shields.io/badge/365%20%E5%BC%80%E6%BA%90%E8%AE%A1%E5%88%92-%23051-1f6feb)](https://github.com/rockbenben/365opensource)

[⬇ 三步部署](#快速开始) · [Releases](https://github.com/rockbenben/minday/releases) · [环境变量模板](.env.example)

![minday 看板：顶部捕获框、晨间定调简报卡与今日焦点任务](docs/screenshot.png)

给愿意自己跑一个容器、又不想把碎碎念交给云端 SaaS 的人：不用建项目、也不用挑标签——它记得住背景，也会在合适的时候把该做的事递回你眼前。

## 支持范围

| 方面 | 支持 |
| --- | --- |
| 部署 | Docker 单容器，amd64 / arm64 双架构；或 Node.js 24+ 跑源码 |
| 数据 | 一个 SQLite 文件 `${DATA_DIR}/app.db` |
| 模型 | 30+ 家厂商，OpenAI 兼容与 Anthropic 原生双协议；本机 Ollama / LM Studio 也能接 |
| 外部 Agent | REST API 与 Streamable HTTP MCP，可交给 Claude Code / Codex |
| 提醒 | 页面内简报卡；Bark、Webhook、Telegram 可选 |
| 浏览器 | 现代浏览器；架在 HTTPS 后面可加到主屏（PWA），裸 HTTP 就是普通网页 |

## 能做什么

- **一句话就入库**：顶部只有一个输入框，`Ctrl / Cmd + Enter` 提交，几秒后页面把这句话变成任务卡片——没有表单、标签和日期选择器。
- **不硬造待办**：纯吐槽走 `noop` 静默归档；「最近在备考」这类背景沉淀成记忆，不为凑数硬造一条任务。
- **点一下就闭环**：完成 / 推迟 3 天 / 推迟一周 / 放弃 / 误识别都在卡片上，5 秒内可撤销；每次点击同时往原始记录流双写留底。
- **主动但克制**：晨间定调、晚间捡漏、僵尸打捞按 Cron 出简报；没有值得打扰的事就保持静默。
- **记忆看得见**：「记录流」抽屉里能翻 AI 沉淀了哪些背景事实，可以归档与恢复。
- **可以零额度**：关掉内置模型调用，把整理与回顾交给外部 Agent，没活时它轮询一下就退出。

## 快速开始

```bash
git clone https://github.com/rockbenben/minday.git && cd minday
cp .env.example .env        # 至少填 APP_PASSWORD
docker compose up -d
```

打开 `http://<NAS-IP>:3000`，输密码。先到「设置」配一个模型——没配模型就没人整理你的记录，写进去只会排队，输入框会提示「未配置 AI · 去设置」。

配好后回首屏写一句「明天上午给客户回邮件」，几秒后它变成一张任务卡，到这里就算用上了。镜像 `ghcr.io/rockbenben/minday:latest` 是现成的（Compose 会先尝试拉取，拉不到才回退本地构建）；想强制从源码构建就把最后一句换成 `docker compose up -d --build`。

> [!IMPORTANT]
> 备份：先 `docker compose stop`，再复制 `${DATA_DIR:-./data}/app.db`（升级镜像不会动它）；容器运行时直接拷 `app.db` 会漏掉 `app.db-wal` 里尚未落库的写入。模型配置与 API Key 也存在这个文件里，备份请自己收好。

## 配置 AI（二选一）

**用内置模型**：右上角「设置」→ 选厂商 → 填 API Key →「测试连接」→ 保存。预置 30+ 家，DeepSeek、Google AI Studio、OpenAI、Claude、Kimi、Qwen、OpenRouter、Groq、Mistral 都在里面，也能手填任意兼容网关；每家各自记住自己的 Key、模型与思考档位，来回切换不会互相覆盖。

**交给外部 Agent（零额度）**：把 AI 模式切成 `external`，复制设置抽屉底部的「接入指令 / MCP 配置」丢给 Claude Code、Codex 或 OpenClaw。它们轮询 `/api/agent/jobs`，`pending_logs_count === 0` 时直接退出，几乎不耗额度。

对外的口子：`/api/agent/guide`、`/jobs`、`/context`、`/patch`、`/review`，MCP 走 `/api/mcp`（`Authorization: Bearer <api_token>`）；还能配一条 HMAC-SHA256 签名的 Webhook，有新记录待整理或定时回顾到点时把外部 Agent 叫醒。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `APP_PASSWORD` | — | **必填**。网页访问密码；留空只监听 `127.0.0.1`，`NODE_ENV=production` 下留空会拒绝启动 |
| `PORT` | `3000` | 宿主机端口，容器内固定 3000 |
| `DATA_DIR` | `./data` | 数据目录，挂到容器 `/app/data` |
| `TZ` | `Asia/Shanghai` | 简报、日期归档与相对日期推算用的时区 |
| `PUID` / `PGID` | `1000` | NAS 上数据目录属主不是 1000 时填（`ls -nd <目录>` 可查） |
| `TRUST_PROXY` | `1` | 反向代理后面保持 1；直接暴露在公网时设 0 |
| `HOST` | 生产 `0.0.0.0` | 监听地址，本机开发默认 `127.0.0.1` |
| `CORS_ORIGINS` | — | 需要浏览器跨域调 API 时填写，逗号分隔 |
| `AI_PROVIDER` / `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` | — | 首次启动的模型种子，之后以网页设置为准 |
| `AI_MODE` | `api` | `external` 为外部 Agent 托管模式 |
| `COOKIE_SECRET` / `API_TOKEN` | 自动生成 | 会话签名密钥与外部接入 Token，持久化在 `app.db` |

`compose.yaml` 默认只透传 `APP_PASSWORD` 与 `TZ`（`PORT`、`DATA_DIR`、`PUID`、`PGID` 只用于 Compose 插值）；要用其余变量，在 `environment:` 里补一行或挂 `env_file: .env`。

## 限制

- **单用户单密码**：一个 `APP_PASSWORD` 给所有人用，没有多账号与权限。
- **单实例**：数据是单文件 SQLite，别把同一份 `app.db` 挂给多个容器同时写。
- **没有编辑表单**（故意的）：改任务只能再写一句话让 AI 改，没有拖拽、标签和日期选择器。
- **简报靠进程**：容器停了就不发，没有云端兜底；也没有原生 App，主屏 PWA 顶上。
- **效果看模型**：本地小模型偶尔会把一句话拆错，换个模型，或者点「误识别」把它按下去。

## 本地开发

要求 Node.js 24+（内置 `node:sqlite`，不用装编译工具链）。

```bash
npm ci
npm run dev              # tsx watch + Vite，打开 http://127.0.0.1:3001
npm run typecheck && npm test
npm run build && npm start
```

架构、数据库设计与 API 契约在 [PLAN.md](PLAN.md)。

## 关于 365 开源计划

[365 开源计划](https://github.com/rockbenben/365opensource) 的第 **#051** 个项目——一个人 + AI，一年 300+ 个开源项目。

[提交你的需求 →](https://365.aishort.top/) · [Discord](https://discord.gg/PZTQfJ4GjX) · [Telegram](https://t.me/aishort_top)
