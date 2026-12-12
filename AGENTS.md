# AGENTS.md

minday 是一个单容器自托管的 AI 思考记录系统：Hono + `node:sqlite` 后端，React + Ant Design 前端。

## 常用命令

- `npm ci`：按 lockfile 安装依赖
- `npm run dev`：tsx watch（`:3000`）+ Vite（`:3001`）
- `npm run typecheck`：三份 tsconfig 的全量类型检查
- `npm test`：Vitest 单测（`tests/*.test.ts`，直接打内存库 API）
- `npm run build`：构建 `dist/client` 与 `dist/server`
- `npm start`：运行构建产物；只有 `NODE_ENV=production` 才托管 `dist/client`，该模式必须设置 `APP_PASSWORD`（否则拒绝启动，除非显式设置 `ALLOW_NO_AUTH=1`）

## 目录

- `src/server/`：`app.ts` 负责路由装配、鉴权挂载、CORS 与静态托管；`index.ts` 是进程入口；`agentJobs.ts` / `agentService.ts` 承载外部 Agent 协议；`ai/` 放提示词、双协议请求、串行队列与落库；`routes/` 是各 REST 面。
- `src/shared/`：`types.ts` 是 API 契约与 Zod Schema；`aiCatalog.ts` 负责厂商预置与思考档位；`providerCatalog.generated.ts` 由上游同步脚本生成，**禁止手改**。
- `src/client/`：React 组件；`public/` 放 PWA 外壳、Service Worker 与图标。
- `tests/`：以 `createApp()` + 内存库直接打 API 的集成测试。
- `PLAN.md`：数据模型、AI 流水线与 API 契约；`README.md`：部署与使用说明。

## 约定

- Node 24 + 内置 `node:sqlite`；不要引入 ORM、原生编译依赖或额外数据库驱动。
- 本地日期一律走 `src/server/time.ts`，不要用 `new Date().toISOString().slice(0, 10)` 推算"今天"。
- 数据库变更只追加 `MIGRATIONS[]` 项，不改历史项。
- 任务状态只做软变更（`done` / `dropped` / `ignored` / `snoozed`），不物理删除；轻交互要在同一事务内追加一条 `quick_action` 日志留底，且保留 `is_focus` / `zombie_reason` 以支持撤销。
- 产品红线：不做任务编辑表单、标签或日期选择器；纯碎碎念走 `noop`，不硬造待办。
- 密钥与令牌保存在 `settings` 表（可用环境变量播种）；`GET /api/settings` 必须打码回显，跨 origin 不得沿用旧密钥。
- `buildAgentGuideMarkdown` / `buildAgentSkillMarkdown`（`agentService.ts`）与 MCP 工具描述是面向外部 Agent 的文档，改端点、参数或行为时同步更新它们。

## 提交前

`npm run typecheck && npm test && npm run build` 全绿，并确认 `git status` 只含预期改动。
