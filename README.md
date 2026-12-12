# minday

> 没有表单和标签，随手写一句，AI 替你理出待办、沉淀记忆，到点主动回顾。

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE) [![365 开源计划 #051](https://img.shields.io/badge/365%20%E5%BC%80%E6%BA%90%E8%AE%A1%E5%88%92-%23051-1f6feb)](https://github.com/rockbenben/365opensource)

[⬇ 三步部署](#快速开始) · [Releases](https://github.com/rockbenben/minday/releases)

单 Docker 容器自托管的 AI 思考记录与主动回顾系统。数据与配置全部存在你自己的一个 `app.db` 里，AI 请求由你的容器直接发往所选厂商，没有中转服务器，也没有遥测。给愿意自己跑一个轻量容器、又不想把日常碎碎念交给云端 SaaS 的人：不用建项目、不用填表单，也不用挑标签——它记得住你的背景，也会在合适的时候把该做的事递回你眼前。

## 核心优势

- **流式输入，不硬造待办**：顶部只有一个输入框，`Ctrl / Cmd + Enter` 随时丢一句自然语言（待办、想法、吐槽、近况），没有标签、优先级下拉框和日期选择器。语义分流支持 `noop`——纯碎碎念静默留底，背景近况沉淀为可查阅与归档的「记忆」，不为凑数制造焦虑待办。
- **确定性落库 + 双写轻交互**：AI 不重写全量状态，只输出结构化增量指令（Patch Ops），经后端校验后在 SQLite 事务内确定性更新。卡片上的「完成 / 推迟 3 天 / 推迟一周 / 放弃 / 误识别」零延迟直写、不消耗额外 LLM 调用，同时往原始记录流双写留底，支持 5 秒撤销且永不物理删数据。
- **极致轻量的单容器架构**：基于 Node.js 24 原生内置的 `node:sqlite`、`fetch` 与 `crypto`，生产后端仅 **4 个纯 JS 运行时依赖**（`hono`、`@hono/node-server`、`zod`、`croner`），零 ORM、零 C++ 原生编译链；`amd64 / arm64` 双架构镜像极速启动，全部数据就在单个 SQLite（WAL 模式）文件里，备份只需拷一个文件。
- **30+ 模型直连 + 思考档位省流**：原生 `fetch` 同时支持 OpenAI 兼容与 Anthropic 原生双协议，预置 30+ 家云厂商及本机 Ollama / LM Studio（Docker 下检测到 `localhost` 自动提示一键切换 `host.docker.internal`）。各厂商独立保存自己的 Key、模型与思考档位，切换互不覆盖；后台整理默认把混合推理模型的思考档位调低或关闭，兼顾速度与成本。
- **支持外部 Agent 零额度运行**：可将 AI 模式切换为 `external`，通过 REST API、Streamable HTTP MCP（`/api/mcp`）与 HMAC-SHA256 签名 Webhook，把整理和回顾交给 Claude Code、Codex 或 OpenClaw。没有待处理记录时轮询即退，几乎不耗额度。
- **主动但克制的页面闭环**：内置 Cron 按节奏生成晨间定调、晚间捡漏与僵尸任务打捞简报，直接以简报卡呈现在页面顶部（没有值得打扰的事就保持静默）；支持 SSE 实时刷新、HTTPS 下安装为 PWA，以及零依赖的 Bark / Webhook / Telegram 单向推送。

## 支持范围

| 方面       | 支持                                                                                           |
| ---------- | ---------------------------------------------------------------------------------------------- |
| 部署       | 单文件 `compose.yaml` 部署，Docker `amd64 / arm64` 双架构；或 Node.js 24+ 跑源码               |
| 数据       | 单个 SQLite 文件（默认 `./data/app.db`，WAL 模式）                                             |
| 模型       | 30+ 家厂商，OpenAI 兼容与 Anthropic 原生双协议；本机 Ollama / LM Studio 也能接                 |
| 外部 Agent | REST API、Streamable HTTP MCP（`/api/mcp`）与签名 Webhook，可接 Claude Code / Codex / OpenClaw |
| 提醒       | 页面内简报卡（SSE 实时同步）；Bark、Webhook、Telegram 可选单向推送                             |
| 浏览器     | 现代浏览器；架在 HTTPS 后面可加到主屏（PWA），裸 HTTP 就是普通网页                             |

## 快速开始

```bash
mkdir -p minday/data && cd minday
curl -fsSLO https://raw.githubusercontent.com/rockbenben/minday/main/compose.yaml
# 编辑 compose.yaml，把 APP_PASSWORD 改成你的登录密码，然后启动
docker compose up -d
```

使用群晖 Container Manager、Portainer、Dockge、1Panel、Unraid 等面板时，直接复制 [compose.yaml](https://www.google.com/search?q=compose.yaml) 内容粘贴部署即可（记得修改 `APP_PASSWORD` 并提前建好挂载目录）。

打开 `http://<NAS-IP>:3000`，输入密码。先到右上角「设置」配一个模型——没配模型时记录会先安全入库排队，输入框会提示「未配置 AI · 去设置」。

配好后回首屏写一句「明天上午给客户回邮件」，几秒后它会自动变成一张任务卡，到这里就算用上了。镜像 `ghcr.io/rockbenben/minday:latest` 会直接从 GHCR 拉取；如需从源码本地构建，克隆仓库后执行：

```bash
docker compose -f compose.yaml -f compose.build.yaml up -d --build
```

> [!IMPORTANT]
> 备份：先 `docker compose stop`，再复制 `./data/app.db`（或你挂载的数据目录中的 `app.db`，升级镜像不会动它）；容器运行时直接拷 `app.db` 会漏掉 `app.db-wal` 里尚未落库的写入。模型配置与 API Key 也存在这个文件里，备份请妥善保管。

## 配置 AI（二选一）

**用内置模型**：右上角「设置」→ 选厂商 → 填 API Key →「测试连接」→ 保存。预置 30+ 家，DeepSeek、Google AI Studio、OpenAI、Claude、Kimi、Qwen、OpenRouter、Groq、Mistral 都在里面，也能手填任意兼容网关；每家各自记住自己的 Key、模型与思考档位，来回切换不会互相覆盖。

**交给外部 Agent（零额度）**：把 AI 模式切成 `external`，复制设置抽屉底部的「接入指令 / MCP 配置」丢给 Claude Code、Codex 或 OpenClaw。它们轮询 `/api/agent/jobs`，`pending_logs_count === 0` 时直接退出，几乎不耗额度。

对外接口包括 `/api/agent/guide`、`/jobs`、`/context`、`/patch`、`/review`，MCP 走 `/api/mcp`（`Authorization: Bearer <api_token>`）；还能配一条 HMAC-SHA256 签名的 Webhook，有新记录待整理或定时回顾到点时主动把外部 Agent 叫醒。

## 环境变量

| 变量                                                      | 默认            | 说明                                                                                         |
| --------------------------------------------------------- | --------------- | -------------------------------------------------------------------------------------------- |
| `APP_PASSWORD`                                            | —               | **必填**。网页访问密码；留空只监听 `127.0.0.1`，`NODE_ENV=production` 下留空会拒绝启动       |
| `TZ`                                                      | `Asia/Shanghai` | 简报、日期归档与相对日期推算用的时区                                                         |
| `TRUST_PROXY`                                             | `1`             | 反向代理后面保持 1；直接暴露在公网时设 0                                                     |
| `CORS_ORIGINS`                                            | —               | 需要浏览器跨域调 API 时填写，逗号分隔                                                        |
| `HOST`                                                    | 生产 `0.0.0.0`  | 监听地址，本机开发默认 `127.0.0.1`                                                           |
| `PORT`                                                    | `3000`          | 服务监听端口（Docker 部署建议直接改 `compose.yaml` 的 `ports:` 宿主机端口，容器内保持 3000） |
| `DATA_DIR`                                                | `./data`        | 数据目录（Docker 部署固定为容器内 `/app/data`，通过 `volumes:` 映射宿主机路径）              |
| `AI_PROVIDER` / `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` | —               | 首次启动的模型种子，之后以网页设置为准                                                       |
| `AI_MODE`                                                 | `api`           | `external` 为外部 Agent 托管模式                                                             |
| `COOKIE_SECRET` / `API_TOKEN`                             | 自动生成        | 会话签名密钥与外部接入 Token，持久化在 `app.db`                                              |

需要启用可选变量时，直接在 `compose.yaml` 的 `environment:` 下添加即可；若 NAS 宿主机数据目录属主不是 `1000:1000`，取消注释 `compose.yaml` 中的 `user:` 行并改为对应 `UID:GID`（`ls -nd <目录>` 可查）。

## 限制与取舍

- **单用户单密码**：一个 `APP_PASSWORD` 给所有人用，没有多账号与权限体系（内置登录防爆破限流与 HttpOnly 签名 Cookie）。
- **单实例**：数据是单文件 SQLite，不要把同一份 `app.db` 挂给多个容器同时写入。
- **没有编辑表单**（故意的）：改任务只需再写一句话让 AI 调整，没有拖拽、标签和日期选择器。
- **简报靠进程**：容器停了就不发，没有云端兜底；也没有原生 App，主屏 PWA 顶上。
- **效果看模型**：本地小模型偶尔会把一句话拆错，换个模型，或者点「误识别」把它按下去即可。

## 本地开发

要求 Node.js 24+（内置 `node:sqlite`，不用装编译工具链）。

```bash
npm ci
npm run dev              # tsx watch + Vite，打开 http://127.0.0.1:3001
npm run typecheck && npm test
npm run build && npm start
```

架构、数据库设计与 API 契约详见 [PLAN.md](PLAN.md)。

## 关于 365 开源计划

[365 开源计划](https://github.com/rockbenben/365opensource) 的第 **#051** 个项目——一个人 + AI，一年 300+ 个开源项目。

[提交你的需求 →](https://365.aishort.top/) · [Discord](https://discord.gg/PZTQfJ4GjX) · [Telegram](https://t.me/aishort_top)
