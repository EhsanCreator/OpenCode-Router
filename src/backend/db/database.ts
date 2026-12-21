import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { Platform } from '../platform/platform';
import { ensureSecureDirectory } from '../security/file-guard';

const paths = Platform.getPaths();
const DB_DIR = paths.dataDir;
ensureSecureDirectory(DB_DIR);

// If legacy unhyphenated directory exists, safely migrate data before opening database
const legacyDir = Platform.isWindows()
  ? path.join(process.env.LOCALAPPDATA || path.join(require('os').homedir(), 'AppData', 'Local'), 'OpenCodeRouter')
  : path.join(require('os').homedir(), '.config', 'OpenCodeRouter');

if (fs.existsSync(legacyDir) && !fs.existsSync(paths.dbPath)) {
  Platform.migrateLegacyDataDirectory(legacyDir, DB_DIR);
}

const DB_PATH = paths.dbPath;
export const db = new Database(DB_PATH);
try {
  if (fs.existsSync(DB_PATH) && process.platform !== 'win32') {
    fs.chmodSync(DB_PATH, 0o600);
  }
} catch {}

// Enable WAL mode for high concurrency
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

export function initDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      url TEXT NOT NULL UNIQUE,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_fetched_at TEXT,
      fetch_status TEXT,
      config_count INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS configs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      protocol TEXT NOT NULL,
      address TEXT NOT NULL,
      port INTEGER NOT NULL,
      remark TEXT,
      security TEXT DEFAULT 'none',
      network TEXT DEFAULT 'tcp',
      raw_url TEXT NOT NULL,
      config_hash TEXT NOT NULL UNIQUE,
      source_id INTEGER REFERENCES sources(id) ON DELETE SET NULL,
      last_tested_at TEXT,
      last_latency_ms INTEGER,
      last_status TEXT DEFAULT 'untested',
      consecutive_failures INTEGER DEFAULT 0,
      success_count INTEGER DEFAULT 0,
      is_active INTEGER DEFAULT 0,
      details_json TEXT,
      quota_cooldown_until TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_configs_status ON configs(last_status);
    CREATE INDEX IF NOT EXISTS idx_configs_hash ON configs(config_hash);

    CREATE TABLE IF NOT EXISTS test_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      config_id INTEGER NOT NULL REFERENCES configs(id) ON DELETE CASCADE,
      timestamp TEXT DEFAULT (datetime('now')),
      latency_ms INTEGER,
      proxy_success INTEGER NOT NULL,
      opencode_success INTEGER NOT NULL,
      error_category TEXT,
      error_message TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_history_config ON test_history(config_id);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS active_connection (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      config_id INTEGER REFERENCES configs(id) ON DELETE SET NULL,
      pid INTEGER,
      socks_port INTEGER DEFAULT 10808,
      http_port INTEGER DEFAULT 10809,
      egress_ip TEXT,
      normal_ip TEXT,
      latency_ms INTEGER,
      reason TEXT,
      connected_at TEXT
    );

    CREATE TABLE IF NOT EXISTS proxy_slots (
      slot_id INTEGER PRIMARY KEY,
      label TEXT,
      socks_port INTEGER NOT NULL UNIQUE,
      http_port INTEGER NOT NULL UNIQUE,
      config_id INTEGER REFERENCES configs(id) ON DELETE SET NULL,
      pid INTEGER,
      egress_ip TEXT,
      latency_ms INTEGER,
      status TEXT NOT NULL DEFAULT 'idle',
      reason TEXT,
      connected_at TEXT,
      last_checked_at TEXT,
      consecutive_health_failures INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS session_leases (
      lease_id TEXT PRIMARY KEY,
      slot_id INTEGER NOT NULL REFERENCES proxy_slots(slot_id) ON DELETE CASCADE,
      pid INTEGER,
      cwd TEXT,
      label TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      last_heartbeat_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_session_leases_slot ON session_leases(slot_id);

    CREATE TABLE IF NOT EXISTS ip_cooldowns (
      egress_ip TEXT PRIMARY KEY,
      config_id INTEGER REFERENCES configs(id) ON DELETE SET NULL,
      reason TEXT,
      retry_after_seconds INTEGER,
      reset_at_utc TEXT NOT NULL,
      reset_status TEXT NOT NULL DEFAULT 'estimated',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // Safe migration for existing databases missing quota_cooldown_until on configs
  try {
    db.exec('ALTER TABLE configs ADD COLUMN quota_cooldown_until TEXT');
  } catch {
    // column already exists
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_configs_cooldown ON configs(quota_cooldown_until)');

  // Seed default settings if missing
  const defaultSettings: Record<string, string> = {
    socks_port: '10808',
    http_port: '10809',
    opencode_path: '/usr/local/bin/opencode',
    max_test_attempts: '25',
    test_timeout_seconds: '15',
    opencode_timeout_seconds: '20',
    rank_by: 'latency',
    scan_candidate_limit: '100',
    opencode_verification_model: 'opencode/deepseek-v4.1-flash-free',
    slot_count: '3',
    auto_failover_enabled: 'true',
    health_check_interval_seconds: '60',
    standby_pool_size: '2',
    gateway_max_retries: '3',
    default_cooldown_minutes: '1440'
  };

  const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(defaultSettings)) {
    insertSetting.run(k, v);
  }
  // Upgrade untouched legacy 120-minute default to 24 hours (1440 minutes)
  db.prepare("UPDATE settings SET value = '1440' WHERE key = 'default_cooldown_minutes' AND value = '120'").run();

  // Seed Slot 1 into proxy_slots if empty
  const slotCountRow = db.prepare('SELECT COUNT(*) as count FROM proxy_slots').get() as { count: number } | undefined;
  if (!slotCountRow || slotCountRow.count === 0) {
    const baseSocks = parseInt(getSetting('socks_port', '10808'), 10) || 10808;
    const baseHttp = parseInt(getSetting('http_port', '10809'), 10) || 10809;
    db.prepare(`
      INSERT OR IGNORE INTO proxy_slots (slot_id, label, socks_port, http_port, status)
      VALUES (1, 'Slot 1', ?, ?, 'idle')
    `).run(baseSocks, baseHttp);
  }

  // Seed default curated GitHub sources
  const defaultSources = [
    {
      name: 'ermaozi v2ray (VLESS/Trojan/SS/VMess)',
      url: 'https://raw.githubusercontent.com/ermaozi/get_subscribe/main/subscribe/v2ray.txt'
    },
    {
      name: 'Pawdroid Free Servers (VLESS/SS)',
      url: 'https://raw.githubusercontent.com/Pawdroid/Free-servers/main/sub'
    },
    {
      name: 'nyeinkokoaung404 V2Ray Configs (Mix)',
      url: 'https://raw.githubusercontent.com/nyeinkokoaung404/V2ray-Configs/main/All_Configs_Sub.txt'
    },
    {
      name: 'freefq Free Nodes (VMess/SS)',
      url: 'https://raw.githubusercontent.com/freefq/free/master/v2'
    }
  ];

  const insertSource = db.prepare('INSERT OR IGNORE INTO sources (name, url) VALUES (?, ?)');
  for (const s of defaultSources) {
    insertSource.run(s.name, s.url);
  }
}

export function getSetting(key: string, defaultValue: string = ''): string {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? row.value : defaultValue;
}

export function setSetting(key: string, value: string): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}
