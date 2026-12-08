// nexus-import.mjs — import Bot-capable Cursor/Grok-Bot accounts directly from local Nexus SQLite DB
// Usage: node src/nexus-import.mjs [--db <path>] [--all]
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

export function defaultNexusDbPath() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'com.roviix.nexus', 'nexus.db');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'com.roviix.nexus', 'nexus.db');
  }
  return path.join(os.homedir(), '.local', 'share', 'com.roviix.nexus', 'nexus.db');
}

function resolveMachineId() {
  try {
    if (fs.existsSync(OUT_DIR)) {
      for (const f of fs.readdirSync(OUT_DIR).filter(x => x.endsWith('.json'))) {
        const j = JSON.parse(fs.readFileSync(path.join(OUT_DIR, f), 'utf8'));
        if (j.machine_id && String(j.machine_id).length >= 16) return j.machine_id;
      }
    }
  } catch {}
  return crypto.randomUUID();
}

function jwtPayload(jwt) {
  try {
    const seg = String(jwt || '').split('.')[1] || '';
    return JSON.parse(Buffer.from(seg, 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}

export async function importFromNexus({ dbPath = defaultNexusDbPath(), verifyBot = true } = {}) {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`未找到 Nexus 数据库：${dbPath}`);
  }

  const sql = `
    SELECT
      a.id,
      a.email,
      a.status,
      COALESCE(a.membership, '') AS membership,
      COALESCE(a.note, '') AS note,
      COALESCE(sa.value, '') AS access_token,
      COALESCE(sr.value, '') AS refresh_token
    FROM accounts a
    LEFT JOIN secrets sa ON sa.ref = 'acct/' || a.id || '/access'
    LEFT JOIN secrets sr ON sr.ref = 'acct/' || a.id || '/refresh'
    WHERE a.archived_at IS NULL
      AND a.status = 'active'
      AND sa.value IS NOT NULL
      AND length(sa.value) > 20
    ORDER BY a.updated_at DESC;
  `;

  const db = await openSqliteReadOnly(dbPath);
  let rows = [];
  try {
    rows = db.prepare(sql).all();
  } finally {
    db.close();
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const machineId = resolveMachineId();

  const imported = [];
  const skipped = [];

  await Promise.all(rows.map(async (row) => {
    const payload = jwtPayload(row.access_token);
    const expIso = payload.exp ? new Date(Number(payload.exp) * 1000).toISOString() : new Date(Date.now() + 30 * 86400e3).toISOString();
    const safeName = `${(row.email || row.id).replace(/[^a-z0-9@._-]/gi, '_')}.json`;
    const file = path.join(OUT_DIR, safeName);

    let prev = {};
    try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}

    const account = {
      ...prev,
      id: row.id,
      machine_id: prev.machine_id || machineId,
      email: row.email,
      sub: payload.sub || prev.sub || '',
      membership: row.membership || prev.membership || '',
      note: row.note || prev.note || '',
      source: 'nexus',
      access_token: row.access_token,
      refresh_token: row.refresh_token || prev.refresh_token || '',
      access_exp: expIso,
    };

    if (verifyBot) {
      const eng = new GrokBotEngine(account);
      try {
        const usage = await eng.getUsage();
        const access = await eng.checkBotAccess();
        if (access.agentId) account.agent_id = access.agentId;
        fs.writeFileSync(file, JSON.stringify(account, null, 2), { mode: 0o600 });
        imported.push({
          email: account.email,
          membership: account.membership,
          usagePercent: usage?.usagePercent ?? null,
          agent: access.agentId || '(待首次对话自动创建)',
        });
      } catch (e) {
        skipped.push({
          email: account.email,
          membership: account.membership,
          reason: String(e.message || e).slice(0, 80),
        });
      }
    } else {
      fs.writeFileSync(file, JSON.stringify(account, null, 2), { mode: 0o600 });
      imported.push({ email: account.email, membership: account.membership });
    }
  }));

  imported.sort((a, b) => (a.usagePercent ?? 999) - (b.usagePercent ?? 999));
  return {
    scanned: rows.length,
    imported: imported.length,
    skipped: skipped.length,
    accounts: imported,
    skippedList: skipped,
    message: `扫描 Nexus ${rows.length} 个活跃账号：成功导入 ${imported.length} 个可用 Bot 账号，跳过 ${skipped.length} 个无权限/失效账号`,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dbIdx = process.argv.indexOf('--db');
  const dbPath = dbIdx >= 0 ? process.argv[dbIdx + 1] : defaultNexusDbPath();
  const verifyBot = !process.argv.includes('--no-verify');
  const res = await importFromNexus({ dbPath, verifyBot });
  console.log(res.message);
  for (const a of res.accounts) {
    console.log(`  ✔ ${a.email.padEnd(36)} [${(a.membership || '-').padEnd(10)}] bot=${a.usagePercent != null ? a.usagePercent.toFixed(1) + '%' : '-'}`);
  }
  for (const s of res.skippedList) {
    console.log(`  ✘ ${s.email.padEnd(36)} [${(s.membership || '-').padEnd(10)}] ${s.reason}`);
  }
}
