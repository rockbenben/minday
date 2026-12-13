# 项目开发规范（V3）：AI-Native 流式记录与主动回顾系统

> **文档用途**：本规范是 minday 的 PRD 与技术设计文档，记录产品原则、数据模型、AI 流水线与界面取舍。系统定位为**单 Docker 容器自托管、Web 页面即记即看闭环、复用 `web-tools-by-ai` 上游 Provider 目录、AI 增量整理与页面主动简报**的个人助理。

---

## 1. 核心产品原则与开发红线

### 四大核心原则

1. **记录零摩擦（Stream-First）**：打开网页即可在顶部输入框“倾倒自然语言”，允许记录待办、灵感、心得、链接、背景近况等任意内容，即记即走或留在页面实时查看整理结果。
2. **全量收纳 + 卡内任务化拆解（Single-Level In-Card Breakdown）**：用户输入的待办、粗目标、学习资料链接或活动心得**全部收进待办清单**，自动归为 `action`（行动与项目）/ `reference`（学习与资料）/ `idea`（想法与心得）三类，并将「原始事实/链接（`context`）」与「AI 切入分析（`analysis`）+ 可勾选步骤清单（`steps_json`）」分栏存储在同一张主卡下（一主题一主卡，支持防误拆收拢保护、子步骤打勾、置顶今日焦点、按需触发 AI 重新/深入拆解，以及一键复制完整 Markdown 方案）。
3. **确定性优先（Patch Ops + 双写轻交互）**：
   * AI 不重写全量状态，只输出**增量操作指令（Patch Ops）**，由后端校验并在同步事务内确定性落库。
   * 仪表盘的轻交互按钮采用**双写机制**：点击后后端**同一事务内直写任务状态**（UI 零延迟反馈），同时**自动往 `raw_logs` 追加一条事件记录**留底，不触发额外的 LLM 调用。
4. **页面闭环的主动且克制回顾**：系统按节奏自动生成高信噪比晨报、晚报与僵尸任务打捞建议，**直接在 Web 页面顶部呈现未读助理简报卡**（用户在顶部捕获框随手输入一句话即可回应跟进）；外部单向提醒（Webhook / Bark / Telegram HTTP 推送）仅作为零依赖可选通知钩子。

### 开发绝对红线（Anti-Patterns）

* **禁止出现“编辑任务弹窗”**：不提供修改标题、手动选日期、拖拽排序、管理子任务或分类标签等传统 Todo 表单。若需语义变更，用户直接在顶部输入框用自然语言告诉 AI（唯一例外：点击轻交互按钮后提供 5 秒防误触“撤销”与归档项“恢复”动作）。
* **禁止输入框前置控件**：顶部捕获区仅保留纯文本框与提交按钮，禁止日期选择器、优先级下拉框、标签栏。
* **禁止静默丢数据**：所有任务必须关联来源日志（`source_log_id`），任何完成/放弃/忽略行为均为软状态变更（`done` / `dropped` / `ignored`），不物理删除历史记录。
* **禁止手抄或硬编码 AI 厂商模型表**：所有 AI 服务商端点、模型候选与思考参数形态一律消费 `web-tools-by-ai` 上游同步生成的 `providerCatalog.generated.ts`。

---

## 2. 系统架构与精简技术栈

采用**单进程前后端一体 + 零原生编译依赖**架构，生产后端仅保留 **4 个纯 JS 运行时依赖**（`hono`、`@hono/node-server`、`zod`、`croner`），保证 `amd64 / arm64` Docker 镜像极速构建、零 C++/Rust 二进制踩坑。

| 层级 | 技术选型 | 选型与替换理由 |
| --- | --- | --- |
| **运行时与容器** | **Node.js 24 LTS（`node:24-bookworm-slim`）** | 原生内置稳定 `node:sqlite`、`fetch` 与 `crypto`，无需 `--experimental-sqlite` 标志，无原生编译链负担。 |
| **服务端框架** | **Hono + `@hono/node-server` + TypeScript** | 轻量单进程，统一托管 REST API、前端静态产物与后台定时回顾任务。 |
| **数据库层** | **Node 内置 `node:sqlite`（`DatabaseSync`）** | **零第三方包**（替代 Drizzle + `@libsql/client` / `better-sqlite3`）；单进程同步 `BEGIN IMMEDIATE` 事务天然规避异步连接交错竞态，采用 `MIGRATIONS[]` 数组下标增量迁移。 |
| **AI 目录与请求** | **`web-tools-by-ai` 同步目录 + 原生 `fetch` + Zod** | **移除 `openai` SDK**；直接消费上游生成的 `providerCatalog.generated.ts`，服务端原生 `fetch` 同时支持 `openai` 兼容协议与 `anthropic` 原生协议，并完整对接逐 SKU `thinkingWire`。 |
| **定时调度** | **`croner`** | **替代 `node-cron`**：零子依赖，原生内置 `{ timezone: TZ, protect: true }` 时区与防重入保护及表达式校验。 |
| **前端界面** | **React 19 + Vite + Ant Design 6 + Tailwind CSS v4** | 与 `web-tools-by-ai` / `035-shiye` 生态对齐：用 `antd`（`darkAlgorithm` 深色主题）承载服务商预置芯片、`AutoComplete` 模型候选、抽屉与撤销条，主看板保持极简流式布局；支持 PWA。 |
| **可选外部提醒** | **原生 `fetch` 单向推送（0 依赖）** | **移除 `grammy` 长轮询重依赖**；页面内简报卡已构成完整闭环，可选配 Webhook / Bark / Telegram `sendMessage` 仅在生成非静默简报时发一次 HTTP POST 提醒。 |

---

## 3. 上游 `web-tools-by-ai` Provider 目录同步与接入规范

### 3.1 同步接入方式

* **上游单一事实源**：`web-tools-by-ai` 仓的 Provider registry（`src/app/lib/translation/registry.ts`）。
* **消费方登记**：在上游 `scripts/sync-provider-catalog.ts` 的 `CONSUMERS` 数组里登记本仓生成物路径 `<minday>/src/shared/providerCatalog.generated.ts`，执行 `yarn sync:providers` 后把产物提交进本仓。
* **独立构建原则**：上游执行 `yarn sync:providers` 后生成的文件直接提交进本仓 Git。**Docker 构建直接读取仓内 `src/shared/providerCatalog.generated.ts`**，不依赖宿主机存在上游目录，确保任意环境 `docker compose up -d --build` 自包含可用。生成物严禁手改。

### 3.2 协议适配与目录消费规则

1. **双协议原生 `fetch` 适配（`src/server/ai/protocols.ts`）**：
   * `protocol === 'openai'`：覆盖所有 OpenAI Chat Completions 兼容云厂商、聚合平台、本机服务（Ollama / LM Studio 等）以及目录自动合成的 **Google AI Studio（`gemini-openai`）**。实现 `chatUrl(baseUrl)` 自动兼容“完整 `/chat/completions` 地址”“带版本路径基地址（如 `/v1`）”“纯域名（自动补 `/v1/chat/completions`）”三种填法。
   * `protocol === 'anthropic'`：支持 **Claude（`/v1/messages`）** 官方 API Key 与原生 `system` / `thinking` 字段。
   * 目录中 `gemini` 原生行（已由 `gemini-openai` 同模型清单覆盖）、`yandex` 与无默认端点的 `azure-openai` 在预置选择器中过滤；用户仍可在地址栏自由手填任意兼容网关地址。
   * 因请求均由容器内 Node 服务端发出，不受浏览器 CORS 限制（无需关注 `directBlocked` 浏览器中转标记）。

2. **思考档位（`thinkingWire` / `thinkingWireIf`）后台低延迟策略**：
   * 完整解析目录中的 SKU `thinkingWire` / `thinkingLevels` / `effortLevels` 与 provider 级 `thinkingWireIf`（取首个正则匹配，不跨档继承）；能否关闭思考由 wire 是否带真正区别于低档的 `off` 载荷推导。
   * **默认档位策略**：流式整理与回顾属于高频后台结构化任务，首次选中支持思考的模型时，若该模型可关闭思考（wire 带真正的 `off` 载荷）默认设为 `'off'`（显式发送厂商关闭载荷，避免混合推理模型默认开启深度思考拖慢响应并额外消耗思考 Token）；若关不掉（如 Gemini 3/4 系列）则自动钳到最低可用档（通常是 `'low'`）。用户可在设置抽屉手动调整档位。

3. **分厂商槽位存档与安全规则（对齐 `035-shiye`）**：
   * **一家一槽位**：`settings` 表以 `ai_config` JSON 保存 `{ activeProviderId, showCodingPlans, endpoints: Record<providerKey, AiEndpoint> }`（其中本机多独立进程端点与手填自定义地址以 `custom:<normalizedUrl>` 为键）。用户在页面切换不同厂商芯片测试时，**各家已存的 API Key、模型与思考档位独立保留、互不冲掉**。
   * **预置交互细节**：`gemini-openai` 置顶，默认展示前 14 枚芯片（固定目录顺序，切换时不让芯片重排），其余收入「展开全部」，已配置过的芯片带「· 已配」标记；`hidden: true` 的订阅套餐节点（如火山方舟 Coding Plan、阿里百炼 Token Plan）默认隐藏，由设置抽屉底部「显示订阅套餐节点」开关（附官方合规风险说明）控制显隐，但若当前已选中则始终保留可见。
   * **`keyOptional` 免密钥放行**：目录标记 `keyOptional: true`（或本机地址）的服务商允许 API Key 留空，发送请求时不带 `Authorization` 头；对其余厂商校验 API Key 仅含可打印 ASCII（`/[^!-~]/`），提前拦截粘贴带入的中文引号、全角空格或换行并给出直白提示。
   * **Docker 访问宿主机本机模型适配**：`compose.yaml` 默认注入 `extra_hosts: ["host.docker.internal:host-gateway"]`。当服务端检测到容器环境（`IN_DOCKER=1`）且当前地址为 `127.0.0.1` 或 `localhost`（如点选了目录里的 Ollama / LM Studio 预置）时，设置界面直接提示并提供**一键替换为 `host.docker.internal`**，连接失败诊断亦明确指出容器回环地址差异。

---

## 4. 数据库设计（`node:sqlite` + 增量迁移）

### 4.0 `node:sqlite` 初始化与使用铁律

`src/server/db.ts` 打开数据库文件（`${DATA_DIR}/app.db`）时必须立即执行：

```sql
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
```

**`node:sqlite` 编码注意事项**：
1. **增量迁移**：通过 `PRAGMA user_version` 配合只增不改的 `MIGRATIONS: Array<(db: DatabaseSync) => void>` 数组推进表结构演进。
2. **禁止在 SQL 内用 `|| ?` 拼接数字 ID**：`node:sqlite` 将 JS `number` 按 SQLite `REAL` 绑定，`SELECT 't_' || ?` 会拼出 `'t_101.0'`。短 ID 一律在 JS 侧拼好字符串 `'t_' + seq` 再绑定。
3. **禁止绑定 `NaN`**（会被静默存为 `NULL`），入库前由 Zod 严格校验整数/字符串。
4. `stmt.get()` / `stmt.all()` 返回 `null` 原型对象，序列化 JSON 正常，但在单测 `deepEqual` 断言前需 `{ ...row }` 摊平或使用 `toMatchObject`。

### 4.1 `raw_logs`（不可变事实流，Append-Only）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | INTEGER PK AUTOINCREMENT | 自增 ID |
| `content` | TEXT NOT NULL | 原始自然语言内容（去首尾空白，上限 10,000 字符） |
| `source` | TEXT NOT NULL | `web` / `api` / `quick_action` / `agent` |
| `process_status` | TEXT NOT NULL DEFAULT `'pending'` | `pending` / `processed` / `skipped` / `failed` |
| `ai_summary` | TEXT | AI 执行的简要操作说明（如“新建：给客户发合同”或“纯记录归档”），用于时间线展示 |
| `error_detail` | TEXT | 若 `process_status = 'failed'`，记录失败原因摘要便于页面排查（成功时置 `NULL`） |
| `created_at` | TEXT NOT NULL | 带本地时区偏移的 ISO 8601 时间戳（如 `2026-12-08T09:30:00+08:00`） |

* **索引**：`idx_raw_logs_status_created ON raw_logs(process_status, created_at)`。

### 4.2 `tasks`（结构化任务表，由 Patch Ops 增量维护）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | TEXT PK | 短唯一 ID，如 `t_101`（便于 LLM 精准引用，降低幻觉） |
| `title` | TEXT NOT NULL | AI 提炼的简明行动项 |
| `context` | TEXT NOT NULL DEFAULT `''` | 用户原始事实、链接与补充脉络（与 AI 拆解严格分栏） |
| `category` | TEXT NOT NULL DEFAULT `'action'` | AI 自动归类：`action`（行动与项目）/ `reference`（学习与资料）/ `idea`（想法与心得） |
| `analysis` | TEXT NOT NULL DEFAULT `''` | AI 一句话切入分析（单步小事为空） |
| `steps_json` | TEXT NOT NULL DEFAULT `'[]'` | 结构化可执行子步骤 JSON 数组（`[{ id, title, done }]`，单卡最多 10 步） |
| `status` | TEXT NOT NULL DEFAULT `'active'` | `active` / `done` / `dropped` / `snoozed` / `ignored` |
| `due_date` | TEXT | 明确截止日期（`YYYY-MM-DD`，可空） |
| `snooze_until` | TEXT | 延后提醒日期（`YYYY-MM-DD`，可空；小于等于本地今日时自动唤醒为 `active`） |
| `mention_count` | INTEGER NOT NULL DEFAULT 1 | 在日志中被提及次数（识别僵尸任务） |
| `is_focus` | INTEGER NOT NULL DEFAULT 0 | 是否被选入当前“今日焦点”（最多 3 条；看板只取 `status = 'active'` 的记录，关闭态会保留标记以便撤销还原） |
| `zombie_reason` | TEXT | 若判定为僵尸任务，存放 AI 给出的打捞建议文案（可空；待打捞区只展示 `status = 'active'` 的记录） |
| `parent_task_id` | TEXT | 历史兼容字段（`REFERENCES tasks(id) ON DELETE SET NULL`），单层拆解模型下不再主动派生子卡 |
| `source_log_id` | INTEGER | 首次触发创建的 `raw_logs.id`（外键溯源） |
| `created_at` | TEXT NOT NULL | 创建时间 |
| `updated_at` | TEXT NOT NULL | 最后更新时间 |

* **短 ID 分配铁律**：严禁使用 `SELECT MAX(id)` 按字符串字典序递增（会出现 `'t_99' > 't_100'` 碰撞）。必须在 `BEGIN IMMEDIATE` 写事务内通过 `settings` 表的 `next_task_seq`（初始 `101`）递增并在 JS 侧拼接 `t_${seq}`。
* **索引**：`idx_tasks_status_due ON tasks(status, due_date)`。

### 4.3 `memory_notes`（轻量个人上下文记忆）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | INTEGER PK AUTOINCREMENT | 主键 |
| `content` | TEXT NOT NULL | 提炼的非任务背景（如“最近两周晚上在准备考试”“老王周三出差”） |
| `source_log_id` | INTEGER | 来源日志 ID |
| `active` | INTEGER NOT NULL DEFAULT 1 | 是否仍有效（支持 AI 归档淘汰；超过 15 条有效记忆时按滑动窗口自动将最旧条目置为 `0`） |
| `created_at` | TEXT NOT NULL | 创建时间 |

### 4.4 `reviews`（页面内主动简报与回顾记录）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | INTEGER PK AUTOINCREMENT | 主键 |
| `review_type` | TEXT NOT NULL | `morning` / `evening` / `salvage` / `summary` |
| `content` | TEXT NOT NULL | AI 生成的简报正文，静默时记录为 `SILENT` |
| `read_at` | TEXT | 用户在页面将简报标记已读的时间戳（可空；`SILENT` 记录写入时直接填当前时间） |
| `pushed` | INTEGER NOT NULL DEFAULT 0 | 是否发出了可选外部通知（`0` / `1`） |
| `created_at` | TEXT NOT NULL | 创建时间 |

### 4.5 `settings`（系统配置与动态元信息）

键值对表（`key TEXT PK, value TEXT NOT NULL`），存放全局配置：

* **系统统一 AI 多厂商配置**：`ai_config`（JSON 字符串，含 `activeProviderId`、`showCodingPlans`、`endpoints` 字典，由管理端维护；`aiConfigSource = 'system'` 的用户共用该端点且不回传密钥/地址）
* **全局开关与内部状态**：`allow_registration`（`'0'` / `'1'`）、`cookie_secret`、`next_task_seq`（任务短 ID 序列，全局递增保证 `tasks.id` 唯一）、`seeded_app_password_sha256`、`api_token_env_seeded`

### 4.6 多用户与隔离（`users`、`user_settings` 与 `user_id`）

* **`users`**：`id`（`1` 为自动初始化的默认管理员 `admin`，密码由 `APP_PASSWORD` 播种；无密码模式自动以 `admin` 进入）、`username`（大小写不敏感唯一）、`display_name`、`role`（`admin` / `user`）、`password_hash`（`scrypt` 哈希）、`api_token`（每用户独立 Bearer Token）、`token_version`（改密/停用立即失效旧会话）、`disabled`。
* **`user_settings`**：按 `(user_id, key)` 存储个人配置：`ai_mode`（`api` / `external`）、`ai_config_source`（`system` / `custom`，默认 `system`）、`ai_config`（个人自定义 AI 槽位）、`cron_morning` / `cron_evening` / `cron_salvage`、`push_config`、`external_agent_config`、`daily_brief`、`daily_brief_at`、`last_agent_seen_at` / `last_agent_name`。
* **业务表隔离**：`raw_logs`、`tasks`、`memory_notes`、`reviews`、`agent_jobs` 均带 `user_id NOT NULL DEFAULT 1` 与用户复合索引，所有读写、AI 串行队列（`AiJobQueue` 按用户隔离防抖与串行执行）、定时调度（`CronManager` 按用户管理 Cron）、SSE 事件（`EventHub` 按用户投递）与外部 Agent / MCP 接口均按当前登录用户或 Bearer Token 严格隔离。

---

## 5. 核心 AI 引擎与确定性落库设计

### 5.1 强制时间上下文与每条记录相对时间锚点

**严禁**使用 `new Date().toISOString().slice(0, 10)` 计算本地日期（在 `Asia/Shanghai` 00:00–08:00 会偏移到 UTC 前一天）。

统一封装 `getTimeContext(tz)`（基于 `Intl.DateTimeFormat('en-CA', { timeZone: tz })`）：
* 为全局提供当前精确本地时间、星期与本地 `today`（`YYYY-MM-DD`）。
* 对待整理的 `raw_logs`，以每条记录自身的 `created_at` 计算相对日期基准（即使隔天重试失败日志，原文中的“明天”仍按记录当时的本地日期推算，不因跨天重试而漂移）。
* 幂等唤醒函数 `wakeExpiredSnoozedTasks(today)`：将 `status = 'snoozed' AND snooze_until <= today` 自动恢复为 `status = 'active', snooze_until = NULL, zombie_reason = NULL`，在 **`GET /api/dashboard`、流水线 A 执行前、流水线 B 执行前** 统一调用。

### 5.2 全局共享 AI 串行队列与鲁棒 JSON 解析

* **统一单飞队列（`aiJobQueue`）**：流水线 A（Patch Ops）与流水线 B（Proactive Reviewer）共用同一个内存串行队列，杜绝并发读写覆盖 `is_focus` 或 `daily_brief`。
* **启动恢复与未配置门控**：
  * 未配置可用 AI 端点时，新写入的 `raw_logs` 保持 `process_status = 'pending'`（不标红 `failed`），页面顶栏温和引导打开设置抽屉选厂商填 Key；保存配置后自动触发消费积压的 `pending` 日志。
  * 容器启动时若 AI 配置已就绪，自动扫描遗留 `pending` 日志并入队处理。
* **鲁棒 JSON 提取与带错重试**：不强求所有端点都支持 `response_format: { type: 'json_object' }`（部分本地 llama.cpp 或中转会报 400）。统一在 System Prompt 中给出严格 JSON 示例，响应返回后依次剥离 `<think>...</think>` 思考块、Markdown 三反引号围栏及首尾寒暄文本，提取 JSON 对象后交由 `Zod.safeParse()` 校验；若校验失败，附带 Zod 具体报错信息自动重试 **1 次**。

### 5.3 流水线 A：增量指令引擎（Patch Ops Worker）

* **面向页面实时反馈的防抖节奏**：新日志写入（`source !== 'quick_action'`）后触发 **4 秒防抖**（距本轮首条等待日志满 15 秒则强制触发，兼顾快速连敲两三句话的合并理解与页面等待体感）；点击页面顶栏 `[立即整理]`（`POST /api/sync`）可 0 延迟立即入队并一并重试 `failed` 日志。
* **输入上下文（精简省 Token 且防重复建卡）**：
  1. 当前本地时间与本批日志的记录时间基准。
  2. 当前所有 `status IN ('active', 'snoozed')` 的任务精简列表（`id`, `title`, `category`, `context` 预览, `analysis`, `steps_progress`, `next_step`, `status`, `due_date`, `snooze_until`, `mention_count`, `is_focus`）。
  3. 最近 48 小时内刚变更的最多 8 条 `status IN ('done', 'dropped')` 任务（仅 `id`, `title`, `status`，供识别“刚做完的事重复提及”或“刚才那个还没弄完需重开”）。
  4. 当前有效 `memory_notes`（`active = 1`，最多 15 条，含 `id`, `content`）。
  5. 本批次 `pending` 的 `raw_logs`（按 `id` 升序，每批最多 20 条）。
* **AI 输出格式（严格 Zod Schema，全指令带 `source_log_id` 溯源）**：

```typescript
import { z } from 'zod';

const DateStrSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const PatchOpSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('create'),
    title: z.string().min(1),
    context: z.string().default(''),
    due_date: DateStrSchema.nullable().optional(),
    is_focus: z.boolean().optional(),
    parent_task_id: z.string().nullable().optional(),
    source_log_id: z.number().int(),
  }),
  z.object({
    op: z.literal('update'),
    task_id: z.string(),
    title: z.string().min(1).optional(),
    context_append: z.string().optional(),
    due_date: DateStrSchema.nullable().optional(),
    reopen: z.boolean().optional(), // 原任务为 done/dropped/snoozed 时设为 true 可重开为 active
    increment_mention: z.boolean().default(true),
    parent_task_id: z.string().nullable().optional(),
    source_log_id: z.number().int(),
  }),
  z.object({
    op: z.literal('complete'),
    task_id: z.string(),
    source_log_id: z.number().int(),
  }),
  z.object({
    op: z.literal('drop'),
    task_id: z.string(),
    source_log_id: z.number().int(),
  }),
  z.object({
    op: z.literal('snooze'),
    task_id: z.string(),
    snooze_until: DateStrSchema,
    source_log_id: z.number().int(),
  }),
  z.object({
    op: z.literal('add_memory'),
    content: z.string().min(1),
    source_log_id: z.number().int(),
  }),
  z.object({
    op: z.literal('archive_memory'),
    memory_id: z.number().int(),
    source_log_id: z.number().int(),
  }),
  z.object({
    op: z.literal('noop'),
    source_log_id: z.number().int(),
    reason: z.string().optional(),
  }),
]);

export const ReducerResponseSchema = z.object({
  ops: z.array(PatchOpSchema),
  daily_focus_ids: z.array(z.string()).max(3).optional(),
  daily_brief: z.string().optional(),
});
```

* **确定性同步事务落库规则**：
  * 使用 `node:sqlite` 的 `BEGIN IMMEDIATE ... COMMIT` 在单个同步事务内遍历 `ops`：
    * 不存在的 `task_id`、`memory_id` 或不在本批次的 `source_log_id` 安全跳过并记警告日志，绝不中断整批事务。
    * `complete` / `drop` / `snooze` 同步清理 `is_focus = 0, zombie_reason = NULL`；`update` 清空旧 `zombie_reason = NULL`（`reopen = true` 时恢复 `status = 'active', snooze_until = NULL`）。
    * `add_memory` 后若 `active = 1` 超过 15 条，按滑动窗口自动将最旧条目置 `active = 0`。
  * `daily_focus_ids: []` 表示清空全部焦点（若同批存在 `create.is_focus = true`，则仅保留这些新焦点）；非空时先校验合法活跃 ID 并与同批 `create.is_focus = true` 的新任务 ID 合并去重（最多 3 条）后刷新 `tasks.is_focus`；若 `daily_focus_ids` 省略但存在 `create.is_focus = true`，则与既有活跃焦点合并（新焦点优先，上限 3 条）。
  * 按 `source_log_id` 汇总每条日志触发的变更写入 `ai_summary`（`error_detail = NULL`）；**批次兜底**：即使 AI 遗漏某条输入日志未输出 `noop`，本批读取的所有 `pending` 日志一律更新为 `process_status = 'processed'` 并填默认摘要 `纯记录归档`。
  * 重试后仍失败时，将该批日志标为 `process_status = 'failed'` 并把具体人话错误写入 `error_detail`（如“密钥被拒绝（401）”或“连不上 host.docker.internal:11434”），供页面顶栏直接点击查看与一键重试。

### 5.4 流水线 B：主动简报与打捞引擎（Proactive Reviewer）

由 `croner`（`{ timezone: TZ, protect: true }`）驱动并投入 `aiJobQueue` 串行执行，也可由用户在页面随时手动触发生成：

1. **晨间定调（`morning`）**：读取活跃任务、今日/逾期到期项与有效 `memory_notes`，挑选 1–3 件最值得推进的事，用自然、无压力的助理口吻生成晨报，写入 `reviews`（`read_at = NULL` 供页面置顶展示）并更新 `daily_brief` 与 `is_focus`。
2. **晚间捡漏（`evening`）**：对比本地今日新增 `raw_logs`、今日完成项与早晨选定的 `is_focus` 任务，温和肯定今日进展并提示未收尾事项（用户在页面看到简报后直接在捕获框输入一句即可完成或推迟）。
3. **周期打捞（`salvage`）**：仅筛选 `status = 'active'` 且非今日焦点，同时满足 **已逾期（`due_date < today`）** 或 **反复被提及（`mention_count >= 2` 且超过 5 天未更新）** 的任务生成拆解或放弃建议写回 `tasks.zombie_reason`；普通无期限的长期储备/孵化种子不会被自动打成僵尸。
4. **结构化输出与信噪比红线（`SILENT` 机制）**：

```typescript
export const ReviewerResponseSchema = z.object({
  silent: z.boolean(), // 无临期、无值得打扰的焦点变化或无僵尸任务时必须为 true
  message: z.string().default(''), // 页面简报卡与可选通知展示的完整文案
  daily_brief: z.string().optional(), // morning 时更新仪表盘一句话摘要
  focus_ids: z.array(z.string()).max(3).optional(), // morning 时更新今日焦点 ID
  zombies: z
    .array(
      z.object({
        task_id: z.string(),
        reason: z.string().min(1),
      })
    )
    .optional(), // salvage 时写回对应活跃任务的 zombie_reason
});
```

* 当 `silent === true`（或 `message.trim() === ''`）时，`reviews` 记录 `content = 'SILENT', read_at = now`（不在页面弹未读简报卡，亦不触发外部通知）。

---

## 6. 页面轻交互双写、安全鉴权与 Docker 环境变量

### 6.1 仪表盘轻交互（双写机制 + 5 秒防误触撤销）

调用 `POST /api/tasks/:id/action`（`{ action }`），后端在**同一同步事务**内完成双写并立即返回：

| `action` 值 | 适用场景 | `tasks` 表同步更新 | 自动追加到 `raw_logs` 的事件文本（`source='quick_action'`, `process_status='skipped'`） |
| --- | --- | --- | --- |
| `complete` | 今日焦点 / 活跃任务 / 打捞区 | `status = 'done', updated_at` | `[快捷操作] 已完成：{task.title}` |
| `snooze_3d` | 今日焦点 / 活跃任务 | `status = 'snoozed', snooze_until = today + 3d` | `[快捷操作] 推迟3天：{task.title}` |
| `snooze_7d` | 僵尸打捞区 | `status = 'snoozed', snooze_until = today + 7d` | `[快捷操作] 推迟一周：{task.title}` |
| `drop` | 今日焦点 / 活跃任务 / 打捞区 | `status = 'dropped'` | `[快捷操作] 放弃任务：{task.title}` |
| `ignore` | 今日焦点 / 活跃任务 | `status = 'ignored'` | `[纠偏] 误识别为任务，已忽略：{task.title}` |
| `restore` | 操作后 5 秒撤销条 / 已归档折叠区 | `status = 'active', snooze_until = NULL` | `[快捷操作] 恢复为活跃任务：{task.title}` |
| `focus` | 待办清单更多菜单 / 展开详情 | `status = 'active', snooze_until = NULL, is_focus = 1`（超 3 条时顺位降出最末焦点） | `[快捷操作] 设为今日焦点：{task.title}` |
| `unfocus` | 今日焦点更多菜单 | `is_focus = 0` | `[快捷操作] 移出今日焦点：{task.title}` |

`is_focus` 与 `zombie_reason` 在轻交互中保持不变：看板查询只取 `status = 'active'` 的记录，因此关闭后不会重新出现，而 5 秒内撤销能原样回到「今日焦点」或「长期滞留打捞」区。

### 6.2 Docker 环境变量与自托管鉴权细节

完整环境变量清单见 [README 的「环境变量」表](README.md)（`PORT`、`DATA_DIR`、`TZ`、`APP_PASSWORD`、`ALLOW_NO_AUTH`、`PUID` / `PGID`、`TRUST_PROXY`、`HOST`、`CORS_ORIGINS`、`AI_PROVIDER` / `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL`、`AI_MODE`、`COOKIE_SECRET` / `API_TOKEN`），本文件不再重复维护。

**自托管安全与局域网兼容铁律**：
* **局域网 HTTP Cookie 兼容**：签发 `HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000` 会话 Cookie 时，**仅在请求本身为 HTTPS 或含 `X-Forwarded-Proto: https` 时才附加 `Secure` 属性**（严禁仅因 `NODE_ENV=production` 强加 `Secure`，确保 NAS / 家用服务器通过 `http://192.168.x.x:3000` 直连时登录态正常保存）。
* **防爆破与时序保护**：`POST /api/auth/login` 使用 `crypto.timingSafeEqual` 比对密码，并内置按 IP 内存限流（每分钟最多 5 次失败尝试，超限返回 `429`）。限流键取 `X-Forwarded-For` 的**最近一跳**（代理追加的真实来源），并在同一窗口内以 20 次失败做全局兜底——即使调用方自带伪造来源头，也无法无限猜密码。
* **脱敏与跨主机防泄密（对齐 `035-shiye`）**：`GET /api/settings` 密钥统一打码为 `••••` + 后四位（8 字符以内的密钥只显示 `••••`）；`PUT /api/settings` 与 `POST /api/settings/ai/test` 收到原打码串且该槽位 `origin` 未变时沿用库内真密钥；若同一槽位 `origin` 被改往另一台主机且未重填明文密钥，自动清空密钥防外泄；若库内无真值却收到 `••••` 打码串，按空串处理，绝不把星号落盘。
* **外部快捷捕获（`POST /api/logs`）**：同时支持 Web Cookie 或 `Authorization: Bearer <api_token>`，方便浏览器书签小工具、iOS 快捷指令或命令行一键写入。

---

## 7. REST API 清单

| 方法与路径 | 鉴权 | 说明 |
| --- | --- | --- |
| `GET /api/health` | 免鉴权 | Docker `HEALTHCHECK` 探针，返回 `{ ok: true, time }` |
| `POST /api/auth/login` / `register` / `logout` / `password` / `GET /api/auth/me` | 公开 / Cookie | 多用户登录（省略 `username` 默认 `admin`，带限流）、可选自助注册、登出、自助改密与登录态检查 |
| `GET / PUT /api/admin/settings`、`POST /api/admin/ai/test` | Admin Cookie | 管理端配置系统统一 AI 接口与自助注册开关 |
| `GET / POST /api/admin/users`、`PUT / DELETE /api/admin/users/:id` | Admin Cookie | 管理端用户列表、创建用户、重置密码、切换角色、停用/启用与删除用户 |
| `POST /api/logs` | Cookie 或 Bearer | 追加原始日志并触发 4 秒防抖整理（非空、10,000 字上限；`source` 区分 `web` / `api` / `agent`） |
| `GET /api/logs?limit=50&offset=0&q=&from=&to=&status=` | Cookie 或 Bearer | 分页、关键词与日期/状态筛选原始记录流 |
| `GET /api/dashboard` | Cookie 或 Bearer | 惰性唤醒过期 `snoozed` 后一次性返回 `daily_brief`、未读简报、焦点/打捞/活跃/归档任务及 `sync_state` |
| `POST /api/tasks/:id/action` | Cookie 或 Bearer | 轻交互双写（`complete` / `snooze_3d` / `snooze_7d` / `drop` / `ignore` / `restore` / `focus` / `unfocus`） |
| `POST /api/tasks/:id/category` | Cookie 或 Bearer | 一键切换任务分类双写（`action` / `reference` / `idea`，写 `quick_action` 纠偏留底并支持 5 秒撤销） |
| `POST /api/tasks/:id/steps` | Cookie 或 Bearer | 子步骤双写：勾选/取消勾选步骤完成状态（`toggle`） |
| `POST /api/tasks/:id/breakdown` | Cookie 或 Bearer | 触发单条 AI 任务化深度拆解（内置 API 直接写回 `analysis` + `steps`，外部 Agent 模式派发作业） |
| `POST /api/sync` | Cookie | 跳过防抖立即整理，并把 `failed` 日志重新入队 |
| `GET /api/reviews?limit=20` | Cookie 或 Bearer | 历史简报列表 |
| `POST /api/reviews/:id/read` | Cookie 或 Bearer | 未读简报标记已读 |
| `POST /api/reviews/trigger` | Cookie | 手动生成简报（`type: morning` / `evening` / `salvage` / `summary`，支持 `dry_run`） |
| `GET /api/events` | Cookie 或 Bearer | SSE 实时事件流（`dashboard` / `logs` / `reviews` / `jobs` / `settings`），25 秒心跳 |
| `GET /api/memories`、`POST /api/memories/:id/archive` / `restore` | Cookie | 网页记忆面读取、归档与恢复（有效记忆上限 15 条） |
| `GET / PUT /api/settings` | Cookie | 脱敏读取与更新 AI 多厂商配置、Cron 表达式（校验后热重载）、推送钩子与外部 Agent 配置 |
| `POST /api/settings/ai/test` | Cookie | 以最小请求实测当前表单服务商连通性并返回白话诊断 |
| `POST /api/settings/agent-webhook/test` | Cookie | 实测外部 Agent 唤醒 Webhook（含 HMAC 签名） |
| `POST /api/settings/token/rotate` | Cookie | 重新生成外部捕获 `api_token` |
| `GET /api/agent/guide` / `/skill` | Cookie 或 Bearer | 外部 Agent 接入指令与 `SKILL.md` |
| `GET /api/agent/jobs`、`POST /api/agent/jobs/:id/claim` / `complete` / `fail` | Cookie 或 Bearer | 作业队列与租约（`lease_seconds` 30–3600 秒） |
| `GET /api/agent/context`、`POST /api/agent/patch`、`POST /api/agent/review` | Cookie 或 Bearer | 上下文读取、Patch Ops 落库与简报回写；传 `job_id` 可核销作业 |
| `GET /api/agent/memories`、`POST /api/agent/memories/:id/archive` / `restore`、`GET / PUT /api/agent/settings` | Cookie 或 Bearer | 外部 Agent 的记忆操作与安全设置（不暴露密钥） |
| `POST /api/mcp`（`GET` / `DELETE` 用于会话） | Cookie 或 Bearer | Streamable HTTP MCP，`minday_*` 工具集 |

---

## 8. 前端界面规范（Web 即记即看闭环 + 深色主题）

采用 **Ant Design 6 `darkAlgorithm`（定制低饱和 Slate/Zinc 暗色 Token）+ Tailwind CSS v4**，桌面与手机自适应，支持添加到主屏（PWA）。

1. **顶部极简捕获区与状态栏**
   * 自动聚焦的自适应多行文本框，占位符：`想到什么就记下来，碎碎念、进展或待办都交给 AI...`
   * 支持 `Ctrl/Cmd + Enter` 发送；提交期间按钮 loading、正文先保留，服务端确认写入成功后再清空，避免失败丢稿。
   * 顶栏右侧：
     * **实时状态指示**：`整理中...` / `N 条待整理 · 立即整理` / `未配置 AI · 去设置` / `N 条整理失败 · 点击重试`（悬停看原因），外部 Agent 模式另显示「外部 Agent · N 条待整理 / N 个作业」。仅当队列正在处理，或内置 API 模式已配置且存在待整理时，前端才以 **2 秒间隔短轮询** `GET /api/dashboard`，队列清空立即停轮询；`visibilitychange` 切回标签页时自动刷新。
     * 图标入口：`[简报]`（含手动生成今日简报与历史回看）、`[原始流]`、`[设置]`。

2. **页面内「助理简报卡」（条件置顶展示）**
   * 当存在任意类型的未读非静默简报（`morning` / `evening` / `salvage` / `summary`，或用户刚手动生成）时，在捕获框下方柔和展示简报卡片（标注类型与生成时间，如 `晨间定调 · 2026-12-09 09:00`），右上角提供 `[收起已读]`。用户无需离开页面，直接在上方捕获框打字即可回应简报提问。

3. **AI 今日焦点区（Daily Focus）**
   * 当存在活跃焦点任务时，展示 `今日焦点` 标题、一行 `daily_brief` 全局摘要与最多 3 个 `is_focus = 1` 的活跃任务（标题、截止日期徽章、可展开上下文），提供 `[完成]` `[推迟3天]` `[放弃]` `[误识别]`。
   * 当焦点任务为空但存在 `daily_brief` 时，降级展示为紧凑的「今日暂无焦点」状态条，避免空标题误导。

4. **僵尸打捞提醒区（条件展示）**
   * 仅当存在 `zombie_reason` 非空的活跃任务时渲染，展示 AI 给出的拆解或放弃建议，附带 `[完成]` `[推迟一周]` `[放弃]`。

5. **待办清单 / 其余待办与底部归档折叠区**
   * 有今日焦点时标题显示 `其余待办`，无今日焦点时显示 `待办清单`，顶部提供**自动视图胶囊**（`全部` / `行动与项目` / `学习与资料` / `想法与心得`）与**即时搜索框**（零前置录入表单）。
   * 折叠态直露 `步骤 done/total` 进度与 `下一步：…`，行内突出 `[补充/细化]` 与 `[完成]`；展开后分栏呈现 `AI 切入分析`、可勾选的步骤清单、可点链接的原始记录，并支持 `[AI 拆解分析]`、一键 `[复制方案]`（Markdown）与 `[置顶今日焦点]`。
   * 底部默认折叠“已延后（Snoozed）与近期归档”，每项右侧提供 `[恢复]`；每次点击任意轻按钮后底部浮出 5 秒 `已标记完成 —— [撤销]` 提示条。

6. **原始记录流抽屉 & 设置抽屉**
   * **原始记录流抽屉**：按时间倒序只读展示 `raw_logs`、来源徽章、AI 处理摘要（或失败详情），支持关键词搜索。
   * **设置抽屉**：
     1. **AI 服务商配置（基于 `providerCatalog.generated.ts` 派生）**：前排常用厂商芯片（Google AI Studio 打头）+「展开全部」折叠 +「显示订阅套餐节点」高级开关；接口地址框（容器内选 `127.0.0.1` 预置时提示一键改为 `host.docker.internal`）与官方文档/领 Key 链接；模型 `AutoComplete`（目录候选 + 自由手填）；思考强度选择器（随 SKU 动态显隐/钳位）；API Key 输入框与 `[测试连接]` 实时人话诊断。
     2. **简报定时与外部接入**：晨报/晚报/打捞 Cron 配置、`Bearer api_token` 复制与重置、可选单向推送（Bark / Webhook / TG 通知）配置与测试。

---

## 9. 推荐项目目录结构与 Docker 部署约定

```text
minday/
├── package.json              # 单仓管理 scripts（dev / build / start / typecheck / test）
├── tsconfig.json             # 全量类型检查（src + tests）
├── tsconfig.server.json      # 服务端构建（NodeNext，输出 dist/）
├── tsconfig.client.json      # 前端类型检查（noUnusedLocals）
├── vite.config.ts            # React + @tailwindcss/vite，构建前端至 dist/client，开发态代理 /api
├── vitest.config.ts
├── Dockerfile                # 多阶段构建 -> node:24-bookworm-slim（无编译工具链，含 gosu 与 HEALTHCHECK）
├── docker-entrypoint.sh      # 启动时按 PUID/PGID 对齐 /app/data 权限并降权运行
├── compose.yaml              # init: true + host.docker.internal 映射 + minday_data 命名卷持久化
├── compose.build.yaml        # 本地从源码构建覆盖文件
├── .dockerignore / .gitignore
├── README.md                 # 使用向文档：部署、配置、限制
├── PLAN.md                   # 设计文档：数据模型、AI 流水线、API 契约
├── docs/screenshot.png       # README 首屏截图
├── .github/
│   ├── workflows/ci.yml      # push / PR：typecheck + 单测
│   └── workflows/docker.yml  # 推送 v*.*.* tag 或手动触发：多架构镜像推送 GHCR 与 Docker Hub
├── src/
│   ├── shared/
│   │   ├── providerCatalog.generated.ts  # ⚠ 由 web-tools-by-ai 的 yarn sync:providers 自动同步生成
│   │   ├── aiCatalog.ts                  # 前后端共用的预置派生、模型反查、thinkingWire 解析工具
│   │   └── types.ts                      # API 契约、Patch Ops / Reviewer Schema 与共享类型
│   ├── server/
│   │   ├── index.ts          # 进程入口：队列/定时器装配、启动恢复与优雅停机
│   │   ├── app.ts            # Hono 路由装配：鉴权挂载、CORS、SSE、静态资源与 SPA 回退
│   │   ├── time.ts           # getTimeContext(tz) 本地日期格式化与每条日志相对日期基准
│   │   ├── db.ts             # node:sqlite DatabaseSync 初始化、WAL Pragma 与 MIGRATIONS[] 迁移
│   │   ├── auth.ts           # Cookie 会话（按实际协议判 Secure）、登录 IP 限流与 Bearer 鉴权
│   │   ├── events.ts         # 进程内事件总线，供 SSE 与看板刷新使用
│   │   ├── network.ts        # 局域网地址探测、反向代理来源与 PUBLIC_URL 解析
│   │   ├── agentJobs.ts      # 外部 Agent 作业队列、租约、去重与 webhook 派发
│   │   ├── agentService.ts   # 外部 Agent 上下文组装、Patch 落库、简报回写与双写动作
│   │   ├── push.ts           # 可选零依赖 fetch 单向推送（Webhook / Bark / TG sendMessage）
│   │   ├── cron.ts           # croner 定时任务管理与设置保存热重载
│   │   ├── ai/
│   │   │   ├── protocols.ts  # 原生 fetch 双协议（openai 兼容 + anthropic 原生）与错误人话诊断
│   │   │   ├── settings.ts   # 多厂商槽位合并、•••• 脱敏回显、跨 origin 防密钥外泄校验
│   │   │   ├── queue.ts      # 4s 防抖（15s 上限）+ 全局共享单飞串行队列 aiJobQueue
│   │   │   ├── prompts.ts    # Patch Ops 与各类回顾的 System Prompt
│   │   │   ├── reducer.ts    # 流水线 A：上下文组装 + JSON 提取/Zod 带错重试 + 同步事务落库
│   │   │   └── reviewer.ts   # 流水线 B：过期 snooze 唤醒 + 结构化简报落库 + 可选单向通知
│   │   └── routes/           # auth / logs / dashboard / tasks / reviews / settings / memories / agent / mcp
│   └── client/               # Vite + React 19 + Ant Design 6 (dark) + Tailwind CSS v4
│       ├── index.html
│       ├── public/           # manifest.json / sw.js / PWA 图标
│       ├── main.tsx
│       ├── App.tsx
│       ├── api.ts
│       ├── utils/            # clipboard.ts
│       └── components/       # BrandMark / CaptureBox / ReviewBanner / FocusSection / ZombieSection / TaskList / LogDrawer / LoginView / AiSettingsSection / SettingsDrawer
└── tests/                    # Vitest 单测（时区跨日、aiCatalog 思考载荷、脱敏防覆盖、reducer 同步事务、双写闭环、外部 Agent/MCP）
```

### Docker 生产打包与运行规范

* **`Dockerfile` 要点**：基于 `node:24-bookworm-slim` 多阶段构建；运行阶段设置 `ENV NODE_ENV=production IN_DOCKER=1`，安装 `gosu` 并通过 `docker-entrypoint.sh` 按 `PUID`/`PGID`（默认 `1000:1000`）自动对齐 `/app/data` 权限后降权运行，内置 `HEALTHCHECK` 请求 `http://127.0.0.1:3000/api/health`。
* **`compose.yaml` 要点**：开启 `init: true`、`restart: unless-stopped`，配置 `extra_hosts: ["host.docker.internal:host-gateway"]` 以便容器直连宿主机 Ollama / LM Studio，默认挂载命名卷 `minday_data:/app/data`（也可按需替换为宿主机目录绝对路径）。
* **镜像发布流程**：`.github/workflows/docker.yml` 在推送 `v*.*.*` tag 或手动触发时，优先读取 git tag（手动触发回退到 `package.json`）生成 semver tag（`1.2.3` / `1.2` / `1` / `latest`，预发布 tag 不覆盖 `latest`），构建 `linux/amd64` + `linux/arm64` 双架构镜像并推送到 `ghcr.io/rockbenben/minday` 与 Docker Hub（`DOCKERHUB_USERNAME` 变量 + `DOCKERHUB_TOKEN` 密钥）；构建阶段固定在原生平台，arm64 不重复跑 `npm ci` / `tsc` / `vite`。`compose.yaml` 的 `image` 与发布镜像同名，无源码时可直接 `docker compose pull`。
* **路由优先级与优雅停机**：`/api/*` 未命中一律回 JSON `404`（不回退 `index.html`）；其余 GET 静态托管 `dist/client` 并回退 SPA；收到 `SIGTERM/SIGINT` 时停止 `croner`、关闭 HTTP 监听并等待 `aiJobQueue` 当前执行中的任务落库后干净退出。

