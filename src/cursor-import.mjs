// cursor-import.mjs — Cross-platform (macOS + Windows + Linux) Cursor desktop account importer
// Uses Node 22 built-in node:sqlite (zero external sqlite3 binary required)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { GrokBotEngine } from './engine.mjs';

async function openSqliteReadOnly(dbPath) {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    throw new Error('当前 Node.js 版本不支持内置 node:sqlite（请升级至 Node.js >= 22.13.0）');
  }
}

const ROOT = process.env.GROKBOT_DATA_DIR || path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OUT_DIR = path.join(ROOT, 'accounts');

function storageMtime(dir) {
  let latest = 0;
  for (const name of ['state.vscdb', 'state.vscdb-wal']) {
    try {
      const m = fs.statSync(path.join(dir, name)).mtimeMs;
      if (m > latest) latest = m;
    } catch {}
  }
  return latest;
}

export function defaultCursorStorageDir() {
  const brands = ['Grok Build', 'Cursor'];
  const candidates = brands.map((brand) => {
    if (process.platform === 'darwin') {
      return { brand, dir: path.join(os.homedir(), 'Library', 'Application Support', brand, 'User', 'globalStorage') };
    }
    if (process.platform === 'win32') {
      return { brand, dir: path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), brand, 'User', 'globalStorage') };
    }
    return { brand, dir: path.join(os.homedir(), '.config', brand, 'User', 'globalStorage') };
  });
  const existing = candidates
    .filter(c => fs.existsSync(path.join(c.dir, 'state.vscdb')))
    .sort((a, b) => storageMtime(b.dir) - storageMtime(a.dir));
  return existing[0]?.dir || candidates[0].dir;
}

function jwtPayload(jwt) {
  try {
    const seg = String(jwt || '').split('.')[1] || '';
    return JSON.parse(Buffer.from(seg, 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}

export async function importFromCursor({ storageDir = defaultCursorStorageDir(), verifyBot = true } = {}) {
  const dbPath = path.join(storageDir, 'state.vscdb');
  if (!fs.existsSync(dbPath)) {
    throw new Error(`未找到 Cursor 状态库：${dbPath}`);
  }

  const db = await openSqliteReadOnly(dbPath);
  let rows = [];
  try {
    rows = db.prepare(`SELECT key, value FROM ItemTable WHERE key IN ('cursorAuth/accessToken','cursorAuth/refreshToken','cursorAuth/cachedEmail','cursorAuth/stripeMembershipType')`).all();
  } finally {
    db.close();
  }

  const kv = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const access = String(kv['cursorAuth/accessToken'] || '').trim();
  const refresh = String(kv['cursorAuth/refreshToken'] || '').trim();
  if (!access || access.split('.').length < 3) {
    throw new Error('本机 Cursor 客户端未登录或未找到有效的 cursorAuth/accessToken');
  }

  let machineId = '';
  try {
    const storageJson = JSON.parse(fs.readFileSync(path.join(storageDir, 'storage.json'), 'utf8'));
    machineId = storageJson['telemetry.machineId'] || storageJson['telemetry.devDeviceId'] || '';
  } catch {}
  if (!machineId) {
    try {
      for (const f of fs.readdirSync(OUT_DIR).filter(x => x.endsWith('.json'))) {
        const j = JSON.parse(fs.readFileSync(path.join(OUT_DIR, f), 'utf8'));
        if (j.machine_id) { machineId = j.machine_id; break; }
      }
    } catch {}
  }
  if (!machineId) machineId = crypto.randomUUID();

  const payload = jwtPayload(access);
  const email = String(kv['cursorAuth/cachedEmail'] || payload.email || '').trim();
  if (!email) throw new Error('未能从 Cursor Token 解析出邮箱');

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, `${email.replace(/[^a-z0-9@._-]/gi, '_')}.json`);
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}

  const account = {
    ...prev,
    id: prev.id || crypto.randomUUID(),
    machine_id: prev.machine_id || machineId,
    email,
    sub: payload.sub || prev.sub || '',
    membership: kv['cursorAuth/stripeMembershipType'] || prev.membership || '',
    source: 'cursor',
    access_token: access,
    refresh_token: refresh || prev.refresh_token || '',
    access_exp: payload.exp ? new Date(Number(payload.exp) * 1000).toISOString() : new Date(Date.now() + 30 * 86400e3).toISOString(),
  };

  let usagePercent = null;
  if (verifyBot) {
    const eng = new GrokBotEngine(account);
    const usage = await eng.getUsage();
    usagePercent = usage?.usagePercent ?? null;
    const accessCheck = await eng.checkBotAccess();
    if (accessCheck.agentId) account.agent_id = accessCheck.agentId;
  }

  fs.writeFileSync(file, JSON.stringify(account, null, 2), { mode: 0o600 });
  return {
    imported: 1,
    email,
    membership: account.membership,
    usagePercent,
    message: `已从 Cursor 客户端导入 ${email}（${account.membership || 'unknown'}，Bot 用量 ${usagePercent != null ? usagePercent.toFixed(1) + '%' : '未知'}）`,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = await importFromCursor();
  console.log(res.message);
}
