import { randomBytes } from 'node:crypto';
import { accessSync, constants, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AI_PRESETS,
  createDefaultAiConfigStore,
  customEndpointId,
  defaultAiPreset,
  findMatchingPreset,
  reconcileThinking,
} from '../shared/aiCatalog.js';
import type { AiConfigStore, ExternalAgentConfig, PushConfig } from '../shared/types.js';
import { hashPassword, sha256Hex } from './password.js';

export const DEFAULT_USER_ID = 1;
const BUSY_TIMEOUT_MS = 5000;

const PER_USER_MIGRATED_SETTING_KEYS = [
  'ai_mode',
  'cron_morning',
  'cron_evening',
  'cron_salvage',
  'daily_brief',
  'daily_brief_at',
  'push_config',
  'external_agent_config',
  'last_agent_seen_at',
  'last_agent_name',
] as const;

const MIGRATIONS: Array<(db: DatabaseSync) => void> = [
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS raw_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        content TEXT NOT NULL,
        source TEXT NOT NULL,
        process_status TEXT NOT NULL DEFAULT 'pending',
        ai_summary TEXT,
        error_detail TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_raw_logs_status_created
        ON raw_logs(process_status, created_at);

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        context TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        due_date TEXT,
        snooze_until TEXT,
        mention_count INTEGER NOT NULL DEFAULT 1,
        is_focus INTEGER NOT NULL DEFAULT 0,
        zombie_reason TEXT,
        source_log_id INTEGER REFERENCES raw_logs(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_status_due
        ON tasks(status, due_date);

      CREATE TABLE IF NOT EXISTS memory_notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        content TEXT NOT NULL,
        source_log_id INTEGER REFERENCES raw_logs(id) ON DELETE SET NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        review_type TEXT NOT NULL,
        content TEXT NOT NULL,
        read_at TEXT,
        pushed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  },
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_type TEXT NOT NULL,
        trigger_source TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        payload_json TEXT,
        claimed_by TEXT,
        claimed_until TEXT,
        error_detail TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_jobs_status_type
        ON agent_jobs(status, job_type, created_at);
    `);
  },
  (db) => {
    db.exec(`
      ALTER TABLE tasks ADD COLUMN parent_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id);
    `);
  },
  (db) => {
    db.exec(`
      ALTER TABLE tasks ADD COLUMN category TEXT NOT NULL DEFAULT 'action';
      ALTER TABLE tasks ADD COLUMN analysis TEXT NOT NULL DEFAULT '';
      ALTER TABLE tasks ADD COLUMN steps_json TEXT NOT NULL DEFAULT '[]';
      CREATE INDEX IF NOT EXISTS idx_tasks_category ON tasks(category);
    `);
  },
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        display_name TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT 'user',
        password_hash TEXT NOT NULL DEFAULT '',
        api_token TEXT NOT NULL UNIQUE,
        token_version INTEGER NOT NULL DEFAULT 1,
        disabled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_lower ON users(lower(username));
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_api_token ON users(api_token);

      CREATE TABLE IF NOT EXISTS user_settings (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (user_id, key)
      );
    `);

    const nowIso = new Date().toISOString();
    const existingTokenRow = db
      .prepare("SELECT value FROM settings WHERE key = 'api_token'")
      .get() as { value: string } | undefined;
    const adminToken =
      existingTokenRow?.value?.trim() || randomBytes(32).toString('hex');

    db.prepare(
      `INSERT OR IGNORE INTO users (
         id, username, display_name, role, password_hash, api_token, token_version, disabled, created_at, updated_at
       ) VALUES (?, 'admin', '管理员', 'admin', '', ?, 1, 0, ?, ?)`,
    ).run(DEFAULT_USER_ID, adminToken, nowIso, nowIso);

    const readGlobalStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
    const insertUserSettingStmt = db.prepare(
      'INSERT OR IGNORE INTO user_settings(user_id, key, value) VALUES (?, ?, ?)',
    );
    for (const key of PER_USER_MIGRATED_SETTING_KEYS) {
      const row = readGlobalStmt.get(key) as { value: string } | undefined;
      if (row) {
        insertUserSettingStmt.run(DEFAULT_USER_ID, key, row.value);
      }
    }
    insertUserSettingStmt.run(DEFAULT_USER_ID, 'ai_config_source', 'system');

    db.exec(`
      ALTER TABLE raw_logs ADD COLUMN user_id INTEGER NOT NULL DEFAULT 1;
      CREATE INDEX IF NOT EXISTS idx_raw_logs_user_status_created
        ON raw_logs(user_id, process_status, created_at);

      ALTER TABLE tasks ADD COLUMN user_id INTEGER NOT NULL DEFAULT 1;
      CREATE INDEX IF NOT EXISTS idx_tasks_user_status_due
        ON tasks(user_id, status, due_date);

      ALTER TABLE memory_notes ADD COLUMN user_id INTEGER NOT NULL DEFAULT 1;
      CREATE INDEX IF NOT EXISTS idx_memory_notes_user_active
        ON memory_notes(user_id, active, id);

      ALTER TABLE reviews ADD COLUMN user_id INTEGER NOT NULL DEFAULT 1;
      CREATE INDEX IF NOT EXISTS idx_reviews_user_read
        ON reviews(user_id, read_at, id);

      ALTER TABLE agent_jobs ADD COLUMN user_id INTEGER NOT NULL DEFAULT 1;
      CREATE INDEX IF NOT EXISTS idx_agent_jobs_user_status_type
        ON agent_jobs(user_id, status, job_type, created_at);
    `);
  },
];

function migrate(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  let version = Number(row?.user_version ?? 0);
  while (version < MIGRATIONS.length) {
    const step = MIGRATIONS[version]!;
    inTransaction(db, () => {
      step(db);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    });
    version++;
  }
}

export function resolveDbPath(dataDir?: string): string {
  const dir = (dataDir ?? process.env.DATA_DIR ?? './data').trim() || './data';
  return join(dir, 'app.db');
}

export function assertDataDirWritable(dbPath: string): void {
  if (dbPath === ':memory:') return;
  const dir = dirname(dbPath);
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.R_OK | constants.W_OK);
    const probePath = join(dir, `.minday-write-test-${process.pid}`);
    writeFileSync(probePath, 'ok', 'utf8');
    unlinkSync(probePath);
  } catch (err) {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'N/A';
    const gid = typeof process.getgid === 'function' ? process.getgid() : 'N/A';
    const code = (err as NodeJS.ErrnoException)?.code ?? 'ERR';
    throw new Error(
      `数据目录 "${dir}" 不可写（${code}），当前进程 UID=${uid}, GID=${gid}。` +
        `NAS/Docker 部署请通过 PUID/PGID（或 compose.yaml 的 user: "<UID>:<GID>"）匹配宿主机目录属主，` +
        `或将宿主机目录属主设为 ${uid}:${gid}（chown -R ${uid}:${gid} ./data）。原始错误：${(err as Error).message}`,
    );
  }
}

export function openDb(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  return db;
}

export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback failure if transaction already aborted
    }
    throw err;
  }
}

export function getSetting(db: DatabaseSync, key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row ? row.value : null;
}

export function setSetting(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    'INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

export function getUserSetting(db: DatabaseSync, userId: number, key: string): string | null {
  const row = db
    .prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?')
    .get(userId, key) as { value: string } | undefined;
  return row ? row.value : null;
}

export function setUserSetting(
  db: DatabaseSync,
  userId: number,
  key: string,
  value: string,
): void {
  db.prepare(
    `INSERT INTO user_settings(user_id, key, value)
     VALUES (?, ?, ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value`,
  ).run(userId, key, value);
}

export function getUserApiToken(db: DatabaseSync, userId: number = DEFAULT_USER_ID): string {
  const row = db
    .prepare('SELECT api_token FROM users WHERE id = ?')
    .get(userId) as { api_token: string } | undefined;
  return row?.api_token ?? '';
}

/**
 * 事务内分配短唯一任务 ID（t_101, t_102...）。
 * 字符串拼接在 JS 侧完成，避免 node:sqlite 把数字绑成 REAL 出现 t_101.0。
 */
export function allocateTaskId(db: DatabaseSync): string {
  const raw = getSetting(db, 'next_task_seq');
  let seq = raw ? Number.parseInt(raw, 10) : 101;
  if (!Number.isFinite(seq) || seq < 101) {
    seq = 101;
  }
  setSetting(db, 'next_task_seq', String(seq + 1));
  return `t_${seq}`;
}

export function wakeExpiredSnoozedTasks(
  db: DatabaseSync,
  today: string,
  nowIso: string,
  userId: number = DEFAULT_USER_ID,
): number {
  const info = db
    .prepare(
      `UPDATE tasks
       SET status = 'active',
           snooze_until = NULL,
           zombie_reason = NULL,
           updated_at = ?
       WHERE user_id = ?
         AND status = 'snoozed'
         AND snooze_until IS NOT NULL
         AND snooze_until <= ?`,
    )
    .run(nowIso, userId, today);
  return Number(info.changes ?? 0);
}

export const MAX_ACTIVE_MEMORIES = 15;

export function parsePositiveIntId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export type SetMemoryActiveResult =
  | { ok: true }
  | { ok: false; reason: 'not_found' | 'limit_reached'; maxActive?: number };

export function setMemoryActive(
  db: DatabaseSync,
  id: number,
  active: 0 | 1,
  userId: number = DEFAULT_USER_ID,
): SetMemoryActiveResult {
  return inTransaction(db, () => {
    const row = db
      .prepare('SELECT id, active FROM memory_notes WHERE id = ? AND user_id = ?')
      .get(id, userId) as { id: number; active: number } | undefined;
    if (!row) {
      return { ok: false, reason: 'not_found' };
    }
    if (active === 1 && Number(row.active) === 0) {
      const cntRow = db
        .prepare('SELECT COUNT(*) AS cnt FROM memory_notes WHERE user_id = ? AND active = 1')
        .get(userId) as { cnt: number } | undefined;
      if (Number(cntRow?.cnt ?? 0) >= MAX_ACTIVE_MEMORIES) {
        return { ok: false, reason: 'limit_reached', maxActive: MAX_ACTIVE_MEMORIES };
      }
    }
    db.prepare('UPDATE memory_notes SET active = ? WHERE id = ? AND user_id = ?').run(
      active,
      id,
      userId,
    );
    return { ok: true };
  });
}

export const DEFAULT_PUSH_CONFIG: PushConfig = {
  barkUrl: '',
  webhookUrl: '',
  telegramBotToken: '',
  telegramChatId: '',
};

export const DEFAULT_EXTERNAL_AGENT_CONFIG: ExternalAgentConfig = {
  webhookUrl: '',
  webhookSecret: '',
  publicUrl: '',
};

function seedAiConfigFromEnv(env: NodeJS.ProcessEnv): AiConfigStore {
  const base = createDefaultAiConfigStore();
  const providerHint = env.AI_PROVIDER?.trim();
  const baseUrlEnv = env.AI_BASE_URL?.trim();
  const apiKeyEnv = env.AI_API_KEY?.trim();
  const modelEnv = env.AI_MODEL?.trim();

  if (!providerHint && !baseUrlEnv && !apiKeyEnv && !modelEnv) {
    return base;
  }

  const preset =
    (providerHint
      ? AI_PRESETS.find(
          (p) => p.providerKey === providerHint || p.label.toLowerCase() === providerHint.toLowerCase(),
        )
      : undefined) ??
    (baseUrlEnv ? findMatchingPreset(baseUrlEnv) : undefined) ??
    defaultAiPreset();

  const targetUrl = baseUrlEnv || preset?.base;
  if (!targetUrl) return base;
  const targetId = preset?.providerKey ?? customEndpointId(targetUrl);
  const targetModel = modelEnv || preset?.model || '';
  const targetProtocol = preset?.protocol ?? 'openai';

  return {
    activeProviderId: targetId,
    showCodingPlans: Boolean(preset?.hidden),
    endpoints: {
      ...base.endpoints,
      [targetId]: {
        protocol: targetProtocol,
        baseUrl: targetUrl,
        apiKey: apiKeyEnv ?? '',
        model: targetModel,
        ...reconcileThinking(targetUrl, targetModel, undefined, true, targetProtocol),
      },
    },
  };
}

export function ensureUserDefaultSettings(
  db: DatabaseSync,
  userId: number,
  env: NodeJS.ProcessEnv = process.env,
  isBootstrapAdmin = false,
): void {
  const seed = db.prepare(
    'INSERT OR IGNORE INTO user_settings(user_id, key, value) VALUES (?, ?, ?)',
  );
  const mode = isBootstrapAdmin && env.AI_MODE?.trim() === 'external' ? 'external' : 'api';
  seed.run(userId, 'ai_mode', mode);
  seed.run(userId, 'ai_config_source', 'system');
  seed.run(userId, 'ai_config', JSON.stringify(createDefaultAiConfigStore()));
  seed.run(userId, 'cron_morning', '0 9 * * *');
  seed.run(userId, 'cron_evening', '0 21 * * *');
  seed.run(userId, 'cron_salvage', '0 20 */3 * *');
  seed.run(userId, 'daily_brief', '');
  seed.run(userId, 'push_config', JSON.stringify(DEFAULT_PUSH_CONFIG));
  const seededExternal: ExternalAgentConfig = isBootstrapAdmin
    ? {
        webhookUrl: env.AGENT_WEBHOOK_URL?.trim() || '',
        webhookSecret: env.AGENT_WEBHOOK_SECRET?.trim() || '',
        publicUrl: env.PUBLIC_URL?.trim().replace(/\/+$/, '') || '',
      }
    : { ...DEFAULT_EXTERNAL_AGENT_CONFIG };
  seed.run(userId, 'external_agent_config', JSON.stringify(seededExternal));
}

export function ensureBootstrapSettings(db: DatabaseSync, env: NodeJS.ProcessEnv = process.env): void {
  inTransaction(db, () => {
    const nowIso = new Date().toISOString();
    if (!getSetting(db, 'cookie_secret')) {
      const secret = env.COOKIE_SECRET?.trim() || randomBytes(32).toString('hex');
      setSetting(db, 'cookie_secret', secret);
    }
    if (!getSetting(db, 'next_task_seq')) {
      setSetting(db, 'next_task_seq', '101');
    }
    if (!getSetting(db, 'ai_config')) {
      setSetting(db, 'ai_config', JSON.stringify(seedAiConfigFromEnv(env)));
    }
    if (getSetting(db, 'allow_registration') === null) {
      setSetting(db, 'allow_registration', env.ALLOW_REGISTRATION?.trim() === '1' ? '1' : '0');
    }

    const adminRow = db
      .prepare('SELECT id, password_hash, api_token FROM users WHERE id = ?')
      .get(DEFAULT_USER_ID) as
      | { id: number; password_hash: string; api_token: string }
      | undefined;

    if (!adminRow) {
      const adminToken = env.API_TOKEN?.trim() || randomBytes(32).toString('hex');
      db.prepare(
        `INSERT INTO users (
           id, username, display_name, role, password_hash, api_token, token_version, disabled, created_at, updated_at
         ) VALUES (?, 'admin', '管理员', 'admin', '', ?, 1, 0, ?, ?)`,
      ).run(DEFAULT_USER_ID, adminToken, nowIso, nowIso);
      if (env.API_TOKEN?.trim()) {
        setSetting(db, 'api_token_env_seeded', '1');
      }
    } else if (env.API_TOKEN?.trim() && !getSetting(db, 'api_token_env_seeded')) {
      db.prepare('UPDATE users SET api_token = ?, updated_at = ? WHERE id = ?').run(
        env.API_TOKEN.trim(),
        nowIso,
        DEFAULT_USER_ID,
      );
      setSetting(db, 'api_token_env_seeded', '1');
    }

    const envPassword = env.APP_PASSWORD?.trim() ?? '';
    if (envPassword) {
      const digest = sha256Hex(envPassword);
      const currentAdmin = db
        .prepare('SELECT password_hash FROM users WHERE id = ?')
        .get(DEFAULT_USER_ID) as { password_hash: string } | undefined;
      const seededDigest = getSetting(db, 'seeded_app_password_sha256');
      if (!currentAdmin?.password_hash || seededDigest !== digest) {
        const nextHash = hashPassword(envPassword);
        db.prepare(
          `UPDATE users
           SET password_hash = ?,
               token_version = CASE WHEN password_hash != '' THEN token_version + 1 ELSE token_version END,
               updated_at = ?
           WHERE id = ?`,
        ).run(nextHash, nowIso, DEFAULT_USER_ID);
        setSetting(db, 'seeded_app_password_sha256', digest);
      }
    }

    ensureUserDefaultSettings(db, DEFAULT_USER_ID, env, true);
  });
}
