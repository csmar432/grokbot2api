// client-detect.mjs — Cross-platform (macOS + Windows + Linux) local AI client detector
// & safe ON/OFF toggle switches (uses Node 22 built-in node:sqlite, zero external dependencies).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

let _DatabaseSync = null;
async function getDatabaseSync() {
  if (_DatabaseSync) return _DatabaseSync;
  try {
    const mod = await import('node:sqlite');
    _DatabaseSync = mod.DatabaseSync;
    return _DatabaseSync;
  } catch {
    throw new Error('当前 Node.js 版本不支持内置 node:sqlite（需 Node >= 22.13.0）');
  }
}

const IS_WIN = process.platform === 'win32';
const HOME = os.homedir();
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const PROGRAM_FILES = process.env.ProgramFiles || 'C:\\Program Files';

const DATA_DIR = process.env.GROKBOT_DATA_DIR || (IS_WIN
  ? path.join(APPDATA, 'GrokBot Studio')
  : process.platform === 'darwin'
    ? path.join(HOME, 'Library', 'Application Support', 'GrokBot Studio')
    : path.join(HOME, '.local', 'share', 'GrokBot Studio'));

function resolveIdeDb() {
  const brands = ['Grok Build', 'Cursor'];
  const paths = brands.map((brand) => {
    if (IS_WIN) return path.join(APPDATA, brand, 'User', 'globalStorage', 'state.vscdb');
    if (process.platform === 'darwin') return path.join(HOME, 'Library', 'Application Support', brand, 'User', 'globalStorage', 'state.vscdb');
    return path.join(HOME, '.config', brand, 'User', 'globalStorage', 'state.vscdb');
  });
  let best = paths[1];
  let bestMtime = -1;
  for (const p of paths) {
    if (!fs.existsSync(p)) continue;
    let m = 0;
    try { m = Math.max(m, fs.statSync(p).mtimeMs); } catch {}
    try { m = Math.max(m, fs.statSync(p + '-wal').mtimeMs); } catch {}
    if (m > bestMtime) { bestMtime = m; best = p; }
  }
  return best;
}

const CURSOR_DB = resolveIdeDb();

const CURSOR_APP_USER_KEY = 'src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser';
const CURSOR_BAK_JSON = path.join(DATA_DIR, 'cursor-openai-backup.json');
const SEARCH_PATH = `${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}`;

function which(bin) {
  try {
    if (IS_WIN) {
      const out = execFileSync('where.exe', [bin], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      return out.split(/\r?\n/)[0]?.trim() || null;
    }
    return execFileSync('/bin/sh', ['-c', `PATH="${SEARCH_PATH}" command -v "${bin}" 2>/dev/null || true`], { encoding: 'utf8' }).trim() || null;
  } catch { return null; }
}

function findDesktopApp(kind) {
  if (IS_WIN) {
    const winMap = {
      cursor: [
        path.join(LOCALAPPDATA, 'Programs', 'Grok Build', 'Grok Build.exe'),
        path.join(PROGRAM_FILES, 'Grok Build', 'Grok Build.exe'),
        path.join(LOCALAPPDATA, 'Programs', 'cursor', 'Cursor.exe'),
        path.join(PROGRAM_FILES, 'cursor', 'Cursor.exe'),
      ],
      vscode: [
        path.join(LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe'),
        path.join(PROGRAM_FILES, 'Microsoft VS Code', 'Code.exe'),
      ],
      cherry: [
        path.join(LOCALAPPDATA, 'Programs', 'Cherry Studio', 'Cherry Studio.exe'),
        path.join(PROGRAM_FILES, 'Cherry Studio', 'Cherry Studio.exe'),
      ],
      chatbox: [
        path.join(LOCALAPPDATA, 'Programs', 'Chatbox', 'Chatbox.exe'),
        path.join(PROGRAM_FILES, 'Chatbox', 'Chatbox.exe'),
      ],
    };
    for (const p of winMap[kind] || []) if (fs.existsSync(p)) return p;
    return null;
  }
  if (process.platform === 'linux') {
    const linuxBins = {
      cursor: ['grok-build', 'cursor'],
      vscode: ['code', 'code-insiders'],
      cherry: ['cherry-studio', 'CherryStudio'],
      chatbox: ['chatbox'],
    };
    for (const b of linuxBins[kind] || []) {
      const found = which(b);
      if (found) return found;
    }
    return null;
  }
  const macMap = {
    cursor: ['Grok Build.app', 'Cursor.app'],
    vscode: ['Visual Studio Code.app'],
    cherry: ['Cherry Studio.app'],
    chatbox: ['Chatbox.app'],
  };
  const apps = macMap[kind];
  if (!apps) return null;
  for (const app of apps) {
    if (fs.existsSync(`/Applications/${app}`)) return `/Applications/${app}`;
    const userApp = path.join(HOME, 'Applications', app);
    if (fs.existsSync(userApp)) return userApp;
  }
  return null;
}

async function readCursorAppUser() {
  const dbPath = resolveIdeDb();
  if (!fs.existsSync(dbPath)) return null;
  try {
    const DatabaseSync = await getDatabaseSync();
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(CURSOR_APP_USER_KEY);
      return row?.value ? JSON.parse(row.value) : null;
    } finally { db.close(); }
  } catch { return null; }
}

async function writeCursorAppUser(obj) {
  const dbPath = resolveIdeDb();
  const DatabaseSync = await getDatabaseSync();
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare('UPDATE ItemTable SET value = ? WHERE key = ?').run(JSON.stringify(obj), CURSOR_APP_USER_KEY);
  } finally { db.close(); }
}

export async function detectLocalClients(port = 3010) {
  const origin = `http://127.0.0.1:${port}`;
  const baseV1 = `${origin}/v1`;
  const clients = [];

  // 1. Grok Build / Cursor IDE
  const cursorDb = resolveIdeDb();
  const cursorPath = findDesktopApp('cursor');
  const hasCursor = Boolean(cursorPath || fs.existsSync(cursorDb));
  let curConnected = false;
  let curTarget = '';
  const curUser = await readCursorAppUser();
  if (curUser) {
    curTarget = curUser.openAIBaseUrl || '官方默认';
    curConnected = Boolean(curUser.useOpenAIKey && String(curUser.openAIBaseUrl || '').includes(`127.0.0.1:${port}`));
  }
  clients.push({
    id: 'cursor',
    name: 'Grok Build / Cursor IDE',
    protocol: 'OpenAI /v1/chat/completions',
    installed: hasCursor,
    path: cursorPath || (fs.existsSync(cursorDb) ? cursorDb : ''),
    connected: curConnected,
    currentTarget: curTarget,
    canAutoApply: fs.existsSync(cursorDb),
    hasBackup: fs.existsSync(CURSOR_BAK_JSON),
    note: '双品牌自动择优 state.vscdb，原子修改 openAIBaseUrl / availableAPIKeyModels（关闭即还原）',
  });

  // 2. Claude Code (CC)
  const ccBin = which('claude');
  const ccCfg = path.join(HOME, '.claude', 'settings.json');
  const ccBak = ccCfg + '.grokbot.bak';
  let ccConnected = false;
  let ccCurrentUrl = '';
  if (fs.existsSync(ccCfg)) {
    try {
      const j = JSON.parse(fs.readFileSync(ccCfg, 'utf8'));
      ccCurrentUrl = j?.env?.ANTHROPIC_BASE_URL || '';
      ccConnected = ccCurrentUrl.includes(`127.0.0.1:${port}`);
    } catch {}
  }
  clients.push({
    id: 'claude',
    name: 'Claude Code (CC)',
    protocol: 'Anthropic /v1/messages',
    installed: Boolean(ccBin || fs.existsSync(ccCfg)),
    path: ccBin || (fs.existsSync(ccCfg) ? ccCfg : ''),
    connected: ccConnected,
    currentTarget: ccCurrentUrl,
    canAutoApply: true,
    hasBackup: fs.existsSync(ccBak),
    note: '写入 ~/.claude/settings.json（自动备份 .grokbot.bak，关闭即还原）',
  });

  // 3. Codex CLI
  const cxBin = which('codex');
  const cxCfg = path.join(HOME, '.codex', 'config.toml');
  const cxBak = cxCfg + '.grokbot.bak';
  let cxConnected = false;
  let cxCurrent = '';
  if (fs.existsSync(cxCfg)) {
    try {
      const txt = fs.readFileSync(cxCfg, 'utf8');
      const m = txt.match(/^\s*model_provider\s*=\s*"([^"]+)"/m);
      cxCurrent = m ? m[1] : '';
      cxConnected = cxCurrent === 'grokbot' && txt.includes(`127.0.0.1:${port}`);
    } catch {}
  }
  clients.push({
    id: 'codex',
    name: 'Codex CLI',
    protocol: 'OpenAI /v1/responses',
    installed: Boolean(cxBin || fs.existsSync(cxCfg)),
    path: cxBin || (fs.existsSync(cxCfg) ? cxCfg : ''),
    connected: cxConnected,
    currentTarget: cxCurrent ? `provider=${cxCurrent}` : '',
    canAutoApply: true,
    hasBackup: fs.existsSync(cxBak),
    note: '写入 [model_providers.grokbot] 并切换（自动备份 .grokbot.bak，关闭即还原）',
  });

  // 4. DeepSeek Harness (DSH)
  const dshBin = which('dsh');
  const dshWrap = path.join(HOME, '.local', 'bin', IS_WIN ? 'dsh-grokbot.cmd' : 'dsh-grokbot');
  clients.push({
    id: 'dsh',
    name: 'DeepSeek Harness (dsh)',
    protocol: 'OpenAI /v1/chat/completions',
    installed: Boolean(dshBin),
    path: dshBin || '',
    connected: fs.existsSync(dshWrap),
    currentTarget: fs.existsSync(dshWrap) ? `已生成 ${path.basename(dshWrap)}` : (dshBin || ''),
    canAutoApply: Boolean(dshBin),
    hasBackup: fs.existsSync(dshWrap),
    note: '生成独立启动命令 dsh-grokbot，不改动原 dsh 配置',
  });

  // 5. VS Code / Continue
  const vscodePath = findDesktopApp('vscode');
  const contCfg = path.join(HOME, '.continue', 'config.json');
  const contBak = contCfg + '.grokbot.bak';
  let contConnected = false;
  if (fs.existsSync(contCfg)) {
    try { contConnected = fs.readFileSync(contCfg, 'utf8').includes(`127.0.0.1:${port}`); } catch {}
  }
  clients.push({
    id: 'continue',
    name: 'VS Code (Continue)',
    protocol: 'OpenAI /v1/chat/completions',
    installed: Boolean(vscodePath || fs.existsSync(contCfg)),
    path: vscodePath || '',
    connected: contConnected,
    currentTarget: fs.existsSync(contCfg) ? contCfg : '未配置 ~/.continue/config.json',
    canAutoApply: Boolean(vscodePath || fs.existsSync(contCfg)),
    hasBackup: fs.existsSync(contBak),
    note: '写入 ~/.continue/config.json 添加 GrokBot 模型（自动备份，关闭即还原）',
  });

  // 6. OpenCode
  const ocBin = which('opencode');
  const ocCfg = path.join(HOME, '.config', 'opencode', 'opencode.json');
  const ocBak = ocCfg + '.grokbot.bak';
  let ocConnected = false;
  if (fs.existsSync(ocCfg)) {
    try { ocConnected = fs.readFileSync(ocCfg, 'utf8').includes(`127.0.0.1:${port}`); } catch {}
  }
  clients.push({
    id: 'opencode',
    name: 'OpenCode',
    protocol: 'OpenAI /v1/chat/completions',
    installed: Boolean(ocBin || fs.existsSync(ocCfg)),
    path: ocBin || '',
    connected: ocConnected,
    currentTarget: fs.existsSync(ocCfg) ? ocCfg : '',
    canAutoApply: true,
    hasBackup: fs.existsSync(ocBak),
    note: '写入 ~/.config/opencode/opencode.json（自动备份，关闭即还原）',
  });

  // 7. Aider
  const aiderBin = which('aider');
  const aiderCfg = path.join(HOME, '.aider.conf.yml');
  const aiderBak = aiderCfg + '.grokbot.bak';
  let aiderConnected = false;
  if (fs.existsSync(aiderCfg)) {
    try { aiderConnected = fs.readFileSync(aiderCfg, 'utf8').includes(`127.0.0.1:${port}`); } catch {}
  }
  clients.push({
    id: 'aider',
    name: 'Aider CLI',
    protocol: 'OpenAI /v1/chat/completions',
    installed: Boolean(aiderBin || fs.existsSync(aiderCfg)),
    path: aiderBin || '',
    connected: aiderConnected,
    currentTarget: fs.existsSync(aiderCfg) ? aiderCfg : '',
    canAutoApply: true,
    hasBackup: fs.existsSync(aiderBak),
    note: '写入 ~/.aider.conf.yml（自动备份，关闭即还原）',
  });

  // 8. Cherry Studio / Chatbox (GUI manual)
  for (const item of [
    { id: 'cherry', name: 'Cherry Studio' },
    { id: 'chatbox', name: 'Chatbox' },
  ]) {
    const p = findDesktopApp(item.id);
    clients.push({
      id: item.id,
      name: item.name,
      protocol: 'OpenAI /v1/chat/completions',
      installed: Boolean(p),
      path: p || '',
      connected: false,
      currentTarget: p ? `Base URL: ${baseV1}` : '',
      canAutoApply: false,
      hasBackup: false,
      note: '在应用内「自定义 OpenAI」填入 Base URL 与 grok-bot-new',
    });
  }

  return { origin, baseV1, clients };
}

export async function applyClientConfig(id, port = 3010, apiKey = 'sk-none') {
  const origin = `http://127.0.0.1:${port}`;
  const baseV1 = `${origin}/v1`;
  const key = apiKey || 'sk-none';

  if (id === 'cursor') {
    const curUser = await readCursorAppUser();
    if (!curUser) throw new Error('未找到 Grok Build / Cursor state.vscdb，请确认已安装并运行过客户端');
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(CURSOR_BAK_JSON)) {
      fs.writeFileSync(CURSOR_BAK_JSON, JSON.stringify({
        openAIBaseUrl: curUser.openAIBaseUrl ?? null,
        useOpenAIKey: Boolean(curUser.useOpenAIKey),
        availableAPIKeyModels: Array.isArray(curUser.availableAPIKeyModels) ? curUser.availableAPIKeyModels : [],
      }, null, 2), { mode: 0o600 });
    }
    curUser.openAIBaseUrl = baseV1;
    curUser.useOpenAIKey = true;
    const prevModels = Array.isArray(curUser.availableAPIKeyModels) ? curUser.availableAPIKeyModels : [];
    curUser.availableAPIKeyModels = [...new Set(['claude-opus-5-5', 'grok-bot-new', 'grok-bot', ...prevModels])];
    await writeCursorAppUser(curUser);
    return { ok: true, message: 'Grok Build / Cursor IDE 已接入本网关（重启后可选 claude-opus-5-5 / grok-bot-new；关闭开关即无损还原）' };
  }

  if (id === 'claude') {
    const cfg = path.join(HOME, '.claude', 'settings.json');
    const bak = cfg + '.grokbot.bak';
    fs.mkdirSync(path.dirname(cfg), { recursive: true });
    let data = {};
    if (fs.existsSync(cfg)) {
      if (!fs.existsSync(bak)) fs.copyFileSync(cfg, bak);
      try { data = JSON.parse(fs.readFileSync(cfg, 'utf8')); } catch {}
    }
    data.env = { ...(data.env || {}), ANTHROPIC_BASE_URL: origin, ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_MODEL: 'claude-opus-5-5' };
    fs.writeFileSync(cfg, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    return { ok: true, message: 'Claude Code 已接入（默认模型 claude-opus-5-5，已备份原配置，关闭开关即还原）' };
  }

  if (id === 'codex') {
    const cfg = path.join(HOME, '.codex', 'config.toml');
    const bak = cfg + '.grokbot.bak';
    fs.mkdirSync(path.dirname(cfg), { recursive: true });
    let txt = '';
    if (fs.existsSync(cfg)) {
      if (!fs.existsSync(bak)) fs.copyFileSync(cfg, bak);
      txt = fs.readFileSync(cfg, 'utf8');
    }
    txt = /^\s*model_provider\s*=/m.test(txt)
      ? txt.replace(/^\s*model_provider\s*=.*$/m, 'model_provider = "grokbot"')
      : 'model_provider = "grokbot"\n' + txt;
    txt = /^\s*model\s*=/m.test(txt)
      ? txt.replace(/^\s*model\s*=.*$/m, 'model = "grok-bot-new"')
      : 'model = "grok-bot-new"\n' + txt;
    const block = `\n[model_providers.grokbot]\nname = "GrokBot Studio"\nbase_url = "${baseV1}"\nwire_api = "responses"\nenv_key = "GROKBOT_API_KEY"\n`;
    txt = /\[model_providers\.grokbot\]/.test(txt)
      ? txt.replace(/\[model_providers\.grokbot\][\s\S]*?(?=\n\[|$)/, block.trim())
      : txt.trimEnd() + '\n' + block;
    fs.writeFileSync(cfg, txt, { mode: 0o600 });
    return { ok: true, message: 'Codex CLI 已接入（已备份原配置，关闭开关即还原）' };
  }

  if (id === 'dsh') {
    const dshBin = which('dsh');
    if (!dshBin) throw new Error('未检测到 dsh 可执行文件');
    const wrap = path.join(HOME, '.local', 'bin', IS_WIN ? 'dsh-grokbot.cmd' : 'dsh-grokbot');
    fs.mkdirSync(path.dirname(wrap), { recursive: true });
    if (IS_WIN) {
      fs.writeFileSync(wrap, `@echo off\r\nset OPENAI_BASE_URL=${baseV1}\r\nset OPENAI_API_KEY=${key}\r\nset OPENAI_MODEL=grok-bot-new\r\n"${dshBin}" %*\r\n`);
    } else {
      fs.writeFileSync(wrap, `#!/usr/bin/env bash\nexport OPENAI_BASE_URL="${baseV1}"\nexport OPENAI_API_KEY="${key}"\nexport OPENAI_MODEL="grok-bot-new"\nexec "${dshBin}" "$@"\n`, { mode: 0o755 });
    }
    return { ok: true, message: `已生成 ${path.basename(wrap)} 快捷启动器` };
  }

  if (id === 'continue') {
    const cfg = path.join(HOME, '.continue', 'config.json');
    const bak = cfg + '.grokbot.bak';
    fs.mkdirSync(path.dirname(cfg), { recursive: true });
    let data = { models: [] };
    if (fs.existsSync(cfg)) {
      if (!fs.existsSync(bak)) fs.copyFileSync(cfg, bak);
      try { data = JSON.parse(fs.readFileSync(cfg, 'utf8')); } catch {}
    }
    const entry = { title: 'GrokBot Studio (Opus)', provider: 'openai', model: 'grok-bot-new', apiBase: baseV1, apiKey: key };
    data.models = [entry, ...(Array.isArray(data.models) ? data.models.filter(m => m?.title !== entry.title) : [])];
    fs.writeFileSync(cfg, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    return { ok: true, message: 'VS Code (Continue) 已写入 GrokBot 模型配置' };
  }

  if (id === 'opencode') {
    const cfg = path.join(HOME, '.config', 'opencode', 'opencode.json');
    const bak = cfg + '.grokbot.bak';
    fs.mkdirSync(path.dirname(cfg), { recursive: true });
    let data = {};
    if (fs.existsSync(cfg)) {
      if (!fs.existsSync(bak)) fs.copyFileSync(cfg, bak);
      try { data = JSON.parse(fs.readFileSync(cfg, 'utf8')); } catch {}
    }
    data.provider = { ...(data.provider || {}), grokbot: { npm: '@ai-sdk/openai-compatible', name: 'GrokBot Studio', options: { baseURL: baseV1, apiKey: key }, models: { 'grok-bot-new': { name: 'GrokBot (Opus)' } } } };
    fs.writeFileSync(cfg, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    return { ok: true, message: 'OpenCode 已写入 GrokBot Provider 配置' };
  }

  if (id === 'aider') {
    const cfg = path.join(HOME, '.aider.conf.yml');
    const bak = cfg + '.grokbot.bak';
    if (fs.existsSync(cfg) && !fs.existsSync(bak)) fs.copyFileSync(cfg, bak);
    fs.writeFileSync(cfg, `openai-api-base: ${baseV1}\nopenai-api-key: ${key}\nmodel: openai/grok-bot-new\n`, { mode: 0o600 });
    return { ok: true, message: 'Aider CLI 已写入 ~/.aider.conf.yml' };
  }

  throw new Error(`客户端 ${id} 请使用复制地址手动配置`);
}

export async function restoreClientConfig(id) {
  if (id === 'cursor') {
    const curUser = await readCursorAppUser();
    if (!curUser) throw new Error('未找到 Grok Build / Cursor state.vscdb');
    if (fs.existsSync(CURSOR_BAK_JSON)) {
      const bak = JSON.parse(fs.readFileSync(CURSOR_BAK_JSON, 'utf8'));
      curUser.openAIBaseUrl = bak.openAIBaseUrl;
      curUser.useOpenAIKey = bak.useOpenAIKey;
      curUser.availableAPIKeyModels = bak.availableAPIKeyModels;
      await writeCursorAppUser(curUser);
      fs.unlinkSync(CURSOR_BAK_JSON);
    } else {
      curUser.openAIBaseUrl = null;
      curUser.useOpenAIKey = false;
      curUser.availableAPIKeyModels = (curUser.availableAPIKeyModels || []).filter(m => m !== 'claude-opus-5-5' && m !== 'grok-bot-new' && m !== 'grok-bot');
      await writeCursorAppUser(curUser);
    }
    return { ok: true, message: '已无损还原 Grok Build / Cursor IDE 原始配置' };
  }

  const fileMap = {
    claude: path.join(HOME, '.claude', 'settings.json'),
    codex: path.join(HOME, '.codex', 'config.toml'),
    continue: path.join(HOME, '.continue', 'config.json'),
    opencode: path.join(HOME, '.config', 'opencode', 'opencode.json'),
    aider: path.join(HOME, '.aider.conf.yml'),
  };
  if (id === 'dsh') {
    const wrap = path.join(HOME, '.local', 'bin', IS_WIN ? 'dsh-grokbot.cmd' : 'dsh-grokbot');
    if (fs.existsSync(wrap)) fs.unlinkSync(wrap);
    return { ok: true, message: '已移除 dsh-grokbot 快捷启动器' };
  }
  const cfg = fileMap[id];
  if (!cfg) throw new Error(`客户端 ${id} 无需还原`);
  const bak = cfg + '.grokbot.bak';
  if (fs.existsSync(bak)) {
    fs.copyFileSync(bak, cfg);
    fs.unlinkSync(bak);
    return { ok: true, message: `已还原 ${id} 原始配置` };
  }
  throw new Error(`未找到 ${id} 的备份文件`);
}
