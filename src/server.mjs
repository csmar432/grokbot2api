// server.mjs — GrokBot Studio / grokbot2api:
// Multi-protocol (OpenAI Chat / OpenAI Responses / Anthropic Messages) HTTP gateway over Grok Bot accounts
// with Opus 5.5 native system-prompt fidelity, real runtime outbound proxy (undici),
// hardened public distribution sub-keys, and cross-platform client auto-config.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { Agent, ProxyAgent, setGlobalDispatcher } from 'undici';
import { AccountPool } from './accounts.mjs';
import { refreshAccount } from './refresh.mjs';
import { importFromNexus } from './nexus-import.mjs';
import { importFromCursor } from './cursor-import.mjs';
import { detectLocalClients, applyClientConfig, restoreClientConfig } from './client-detect.mjs';
import {
  SYSTEM_PROMPT_PRESETS,
  buildChatPrompt,
  buildAnthropicPrompt,
  buildResponsesPrompt,
} from './prompt-engine.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DATA_ROOT = process.env.GROKBOT_DATA_DIR || ROOT;
const INDEX = path.join(ROOT, 'public', 'index.html');
const PORT = Number(process.argv[2] || process.env.PORT || 3010);
const ENV_API_KEY = process.env.GROKBOT_API_KEY || '';
const ENV_HOST = process.env.GROKBOT_HOST || '';
const ENV_PUBLIC_URL = process.env.GROKBOT_PUBLIC_URL || '';
const ENV_OUTBOUND_PROXY = process.env.GROKBOT_OUTBOUND_PROXY || '';
const INHERITED_PROXY = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '';
const FILES_DIR = path.join(DATA_ROOT, 'files');
const MAX_BODY_BYTES = 16 * 1024 * 1024; // 16 MB request limit

fs.mkdirSync(FILES_DIR, { recursive: true });
{
  try {
    const list = fs.readdirSync(FILES_DIR)
      .map(n => ({ n, m: fs.statSync(path.join(FILES_DIR, n)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    for (const f of list.slice(200)) fs.unlinkSync(path.join(FILES_DIR, f.n));
    if (list.length > 200) console.log(`[files] cleaned ${list.length - 200} old files (kept 200)`);
  } catch {}
}

const MODEL = 'grok-bot';
const SETTINGS_FILE = path.join(DATA_ROOT, 'settings.json');
let appSettings = {
  pinnedModel: '',
  strictPin: false,
  preferOpus55: true,
  systemPromptMode: 'native', // 'native' | 'passthrough' | 'strip'
  globalSystemPrompt: '',
  preserveMultiTurn: true,
  gatewayEnabled: true,
  loopIntervalSec: 600,
  autoModelProbe: true,
  listenHost: ENV_HOST || '127.0.0.1',
  publicBaseUrl: ENV_PUBLIC_URL || '',
  outboundProxy: ENV_OUTBOUND_PROXY || '',
  masterApiKey: ENV_API_KEY,
  subKeys: [],
};
try {
  if (fs.existsSync(SETTINGS_FILE)) {
    const loaded = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    appSettings = { ...appSettings, ...loaded };
    if (ENV_API_KEY && !appSettings.masterApiKey) appSettings.masterApiKey = ENV_API_KEY;
    if (ENV_HOST && !loaded.listenHost) appSettings.listenHost = ENV_HOST;
    if (ENV_PUBLIC_URL && !loaded.publicBaseUrl) appSettings.publicBaseUrl = ENV_PUBLIC_URL;
    if (ENV_OUTBOUND_PROXY && !loaded.outboundProxy) appSettings.outboundProxy = ENV_OUTBOUND_PROXY;
    if (!Array.isArray(appSettings.subKeys)) appSettings.subKeys = [];
  }
} catch {}

const saveSettings = () => {
  try {
    fs.mkdirSync(DATA_ROOT, { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(appSettings, null, 2), { mode: 0o600 });
  } catch {}
};

let saveTimer = null;
const scheduleSaveSettings = () => {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    fs.mkdirSync(DATA_ROOT, { recursive: true });
    fs.writeFile(SETTINGS_FILE, JSON.stringify(appSettings, null, 2), { mode: 0o600 }, () => {});
  }, 3000);
};

function applyOutboundProxy(proxyUrl, { isStartup = false } = {}) {
  const explicit = String(proxyUrl || '').trim();
  const effective = explicit || (isStartup ? INHERITED_PROXY.trim() : '');
  if (!effective) {
    setGlobalDispatcher(new Agent());
    return;
  }
  if (/^socks/i.test(effective)) {
    throw new Error('Node.js fetch 出站代理仅支持 http:// 或 https:// 代理端口（例如 Clash 混合端口 http://127.0.0.1:7890）');
  }
  const dispatcher = new ProxyAgent(effective);
  setGlobalDispatcher(dispatcher);
  console.log(`[proxy] outbound fetch dispatcher -> ${effective}`);
}
try {
  applyOutboundProxy(appSettings.outboundProxy, { isStartup: true });
} catch (e) {
  console.warn(`[proxy] startup proxy skipped: ${e.message}`);
}

function effectiveFilesBaseUrl() {
  const pub = String(appSettings.publicBaseUrl || '').trim().replace(/\/+$/, '');
  return pub || `http://127.0.0.1:${PORT}`;
}

const pool = new AccountPool(undefined, { filesDir: FILES_DIR, filesBaseUrl: effectiveFilesBaseUrl() }).load();
const syncPoolFilesBase = () => {
  const base = effectiveFilesBaseUrl();
  pool.engineOpts.filesBaseUrl = base;
  for (const a of pool.accounts) a.engine.filesBaseUrl = base;
};

const refreshUsage = () => pool.refreshUsage().catch(() => {});
refreshUsage(); setInterval(refreshUsage, 60000);
for (const acc of pool.accounts) {
  acc.engine.cleanupScratchAgents()
    .then(n => { if (n) console.log(`[pool] cleaned ${n} leftover scratch agents`); })
    .catch(() => {});
}

let gatewayEnabled = appSettings.gatewayEnabled !== false;
let fpdActiveCount = 0;

// Per-subkey sliding-window RPM tracker
const subKeyRpmWindow = new Map();

function safeEq(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function isLoopbackReq(req) {
  const ip = String(req.socket?.remoteAddress || '');
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function hasProxyHeaders(req) {
  return Boolean(
    req.headers['x-forwarded-for']
    || req.headers['x-real-ip']
    || req.headers['cf-connecting-ip']
    || req.headers['forwarded']
    || req.headers['x-forwarded-host']
    || req.headers['x-forwarded-proto'],
  );
}

function isDirectLoopback(req) {
  return isLoopbackReq(req) && !hasProxyHeaders(req);
}

function isSameOriginOrNone(req) {
  const origin = String(req.headers.origin || '').trim();
  if (!origin) return true;
  const host = String(req.headers.host || '').trim();
  if (!host) return false;
  try {
    const u = new URL(origin);
    return u.host === host;
  } catch {
    return false;
  }
}

function extractBearer(req) {
  const auth = String(req.headers.authorization || '').trim();
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  if (req.headers['x-api-key']) return String(req.headers['x-api-key']).trim();
  if (req.headers['x-admin-key']) return String(req.headers['x-admin-key']).trim();
  return '';
}

function authorizeAdmin(req) {
  if (!isSameOriginOrNone(req)) return false; // block cross-site browser requests to /admin/*
  const master = String(appSettings.masterApiKey || '').trim();
  if (isDirectLoopback(req)) return true;
  if (!master) return false; // NEVER allow unauthenticated remote/proxied admin access
  return safeEq(extractBearer(req), master);
}

function authorizeGateway(req, { isInference = false } = {}) {
  const master = String(appSettings.masterApiKey || '').trim();
  const activeSubs = (appSettings.subKeys || []).filter(k => k && k.enabled !== false);
  const token = extractBearer(req);
  if (req.headers['x-grok-internal'] === '1' && isDirectLoopback(req)) {
    return { ok: true, role: 'internal', subKey: null };
  }
  if (!master && activeSubs.length === 0) {
    return { ok: true, role: 'open', subKey: null };
  }
  if (master && safeEq(token, master)) {
    return { ok: true, role: 'master', subKey: null };
  }
  const sub = activeSubs.find(k => safeEq(token, k.key));
  if (!sub) {
    return { ok: false, status: 401, message: 'invalid api key (set Authorization: Bearer <key> or x-api-key)' };
  }
  if (isInference) {
    const now = Date.now();
    const today = new Date().toISOString().slice(0, 10);
    if (sub.todayDate !== today) { sub.todayDate = today; sub.requestsToday = 0; }
    const daily = Number.isFinite(Number(sub.dailyQuota)) ? Number(sub.dailyQuota) : 0;
    const rpm = Number.isFinite(Number(sub.rpmLimit)) ? Number(sub.rpmLimit) : 0;
    if (daily > 0 && sub.requestsToday >= daily) {
      return { ok: false, status: 429, message: `sub-key "${sub.name}" daily quota exceeded (${sub.requestsToday}/${daily})` };
    }
    if (rpm > 0) {
      const arr = (subKeyRpmWindow.get(sub.id) || []).filter(ts => now - ts < 60000);
      if (arr.length >= rpm) {
        return { ok: false, status: 429, message: `sub-key "${sub.name}" RPM limit exceeded (${rpm}/min)` };
      }
      arr.push(now);
      subKeyRpmWindow.set(sub.id, arr);
    }
    sub.requestsTotal = (sub.requestsTotal || 0) + 1;
    sub.requestsToday = (sub.requestsToday || 0) + 1;
    sub.lastUsedAt = new Date().toISOString();
    scheduleSaveSettings();
  }
  return { ok: true, role: 'subkey', subKey: sub };
}

function safeSettingsView() {
  const { masterApiKey, subKeys, ...rest } = appSettings;
  return {
    ...rest,
    gatewayEnabled,
    hasMasterKey: Boolean(masterApiKey),
    masterApiKeyMasked: masterApiKey ? `${masterApiKey.slice(0, 6)}...${masterApiKey.slice(-4)}` : '',
    subKeyCount: (subKeys || []).length,
  };
}

function getLanIps() {
  const ips = [];
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const info of list || []) {
      if (info && info.family === 'IPv4' && !info.internal) ips.push(info.address);
    }
  }
  return [...new Set(ips)];
}

function buildDistributionInfo() {
  const lanIps = getLanIps();
  const localUrl = `http://127.0.0.1:${PORT}`;
  const lanUrl = lanIps[0] ? `http://${lanIps[0]}:${PORT}` : '';
  const publicUrl = String(appSettings.publicBaseUrl || '').trim().replace(/\/+$/, '');
  const activeUrl = publicUrl || (appSettings.listenHost === '0.0.0.0' && lanUrl ? lanUrl : localUrl);
  const domain = publicUrl ? publicUrl.replace(/^https?:\/\//, '').split('/')[0] : 'api.yourdomain.com';

  const nginxConfig = `server {
    listen 443 ssl http2;
    server_name ${domain};

    # ssl_certificate /etc/letsencrypt/live/${domain}/fullchain.pem;
    # ssl_certificate_key /etc/letsencrypt/live/${domain}/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:${PORT};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 600s;
        proxy_send_timeout 600s;
        chunked_transfer_encoding on;
    }
}`;

  const caddyConfig = `${domain} {
    reverse_proxy 127.0.0.1:${PORT} {
        flush_interval -1
    }
}`;

  const cloudflaredCmd = `cloudflared tunnel --url http://127.0.0.1:${PORT}`;

  return {
    port: PORT,
    listenHost: appSettings.listenHost || '127.0.0.1',
    localUrl,
    lanIps,
    lanUrl,
    publicBaseUrl: publicUrl,
    activeUrl,
    outboundProxy: appSettings.outboundProxy || '',
    hasMasterKey: Boolean(appSettings.masterApiKey),
    masterApiKeyMasked: appSettings.masterApiKey ? `${appSettings.masterApiKey.slice(0, 6)}...${appSettings.masterApiKey.slice(-4)}` : '',
    subKeys: appSettings.subKeys || [],
    templates: { nginx: nginxConfig, caddy: caddyConfig, cloudflared: cloudflaredCmd },
  };
}

/**
 * Resolve preferred underlying model and whether strictPin should be enforced.
 * - Sub-key pinnedModel ALWAYS overrides caller headers (isolation).
 * - strictPin is ONLY enforced on explicit pins (subKey.pinnedModel, x-grok-pin-model, appSettings.pinnedModel),
 *   NEVER on soft preferOpus55 or generic model aliases when no account is probed yet.
 */
function resolveRouting(req, reqModel, subKey) {
  if (subKey?.pinnedModel) {
    return { preferredModel: String(subKey.pinnedModel).trim(), strictPin: Boolean(appSettings.strictPin) };
  }
  const fromHeader = String(req.headers['x-grok-pin-model'] || '').trim();
  if (fromHeader) {
    return { preferredModel: fromHeader, strictPin: Boolean(appSettings.strictPin) };
  }
  if (appSettings.pinnedModel) {
    return { preferredModel: String(appSettings.pinnedModel).trim(), strictPin: Boolean(appSettings.strictPin) };
  }
  if (reqModel && reqModel !== 'grok-bot' && reqModel !== 'grok-bot-new') {
    const soft = /opus/i.test(reqModel) ? 'opus' : reqModel;
    return { preferredModel: soft, strictPin: false };
  }
  if (appSettings.preferOpus55 !== false) {
    return { preferredModel: 'opus', strictPin: false };
  }
  return { preferredModel: '', strictPin: false };
}

function resolveSystemMode(req) {
  const h = String(req.headers['x-grok-system-mode'] || '').trim().toLowerCase();
  if (h === 'native' || h === 'passthrough' || h === 'strip') return h;
  return appSettings.systemPromptMode || 'native';
}

const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
const anthropicErr = (res, code, type, message) => json(res, code, { type: 'error', error: { type, message } });

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const readBody = (req, maxBytes = MAX_BODY_BYTES) => new Promise((resolve, reject) => {
  const chunks = [];
  let total = 0;
  let done = false;
  const fail = (err) => { if (!done) { done = true; reject(err); } };
  req.on('data', (d) => {
    if (done) return;
    total += d.length;
    if (total > maxBytes) {
      req.destroy();
      return fail(new HttpError(413, `request body exceeds limit (${Math.round(maxBytes / 1048576)}MB)`));
    }
    chunks.push(d);
  });
  req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8') || '{}'); } });
  req.on('error', (e) => fail(new HttpError(400, e.message)));
  req.on('aborted', () => fail(new HttpError(400, 'request aborted')));
});

async function readJson(req) {
  const raw = await readBody(req);
  try { return JSON.parse(raw); }
  catch { throw new HttpError(400, 'invalid JSON request body'); }
}

const runOneFpd = async (targetEmail, count = 1, reqModel = 'grok-bot-new') => {
  const fpdBin = path.join(ROOT, 'node_modules', 'lmfpd', 'bin', 'fpd.js');
  if (!fs.existsSync(fpdBin)) throw new Error('未找到内置 lmfpd 模块，请先运行 npm install lmfpd');
  const t0 = Date.now();
  const baseUrl = targetEmail
    ? `http://127.0.0.1:${PORT}/acct/${encodeURIComponent(targetEmail)}/v1`
    : `http://127.0.0.1:${PORT}/v1`;
  const parallel = targetEmail ? 1 : Math.min(3, count);
  fpdActiveCount++;
  let out;
  try {
    out = await new Promise((resolve) => {
      execFile(
        process.execPath,
        [fpdBin, '-b', baseUrl, '-k', 'sk-internal-fpd', '-m', reqModel, '-a', 'chatcompletion', '--no-stream', '--count', String(count), '-p', String(parallel), '--timeout', '120'],
        {
          cwd: ROOT,
          timeout: 240000,
          maxBuffer: 4 * 1024 * 1024,
          env: {
            ...process.env,
            NO_PROXY: '127.0.0.1,localhost',
            no_proxy: '127.0.0.1,localhost',
            FORCE_COLOR: '0',
          },
        },
        (err, stdout, stderr) => resolve({ err: err?.message, stdout: String(stdout || ''), stderr: String(stderr || '') }),
      );
    });
  } finally {
    fpdActiveCount = Math.max(0, fpdActiveCount - 1);
  }
  const clean = (out.stdout + '\n' + out.stderr).replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
  const candidates = [];
  for (const line of clean.split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s+([a-zA-Z0-9._:/-]+)\s+([0-9.]+)\s+([0-9.]+%|—|-)/);
    if (m) candidates.push({ rank: Number(m[1]), model: m[2], score: Number(m[3]), confidence: m[4] });
  }
  if (!candidates.length) {
    const lm = clean.match(/Leading:\s*([a-zA-Z0-9._:/-]+)\s*·\s*([0-9.]+%|—|-)/);
    if (lm) candidates.push({ rank: 1, model: lm[1], score: 0, confidence: lm[2] });
  }
  const latency_ms = Date.now() - t0;
  const top = candidates[0] || null;
  const ok = Boolean(top);
  const label = top ? (top.confidence && top.confidence !== '—' && top.confidence !== '-' ? `${top.model} (${top.confidence})` : top.model) : '探测失败';
  const summary = candidates.slice(0, 3).map(c => `#${c.rank} ${c.model} (${c.confidence}, score ${c.score})`).join(' · ');
  pool.logProbe({
    mode: 'fpd',
    email: targetEmail || `全池并发 (${count} 采样)`,
    ok,
    latency_ms,
    detected_model: label,
    reply_preview: ok ? summary : (out.err || clean.slice(-180)),
  });
  if (ok && targetEmail) {
    pool.setDetectedModel(targetEmail, label, { latency_ms, candidates });
  }
  return { email: targetEmail || '全池', ok, top, candidates, latency_ms };
};

pool.setProbeLoop(appSettings.loopIntervalSec, { autoModel: appSettings.autoModelProbe !== false, onModelProbe: (em) => runOneFpd(em, 1, 'grok-bot-new') });

const server = http.createServer(async (req, res) => {
  let url = req.url.split('?')[0];
  let pinnedAcctFromUrl = '';
  const acctMatch = url.match(/^\/acct\/([^/]+)(\/v1\/.*)$/);
  if (acctMatch) {
    pinnedAcctFromUrl = decodeURIComponent(acctMatch[1]);
    url = acctMatch[2];
  }

  // Scoped CORS: open '*' ONLY on /v1/* inference APIs; /admin/* strictly same-origin
  if (url.startsWith('/v1/')) {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'authorization, content-type, x-api-key, anthropic-version, x-grok-account, x-grok-pin-model, x-grok-system-mode, x-grok-internal');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  } else if (req.headers.origin && isSameOriginOrNone(req)) {
    res.setHeader('access-control-allow-origin', req.headers.origin);
    res.setHeader('access-control-allow-headers', 'authorization, content-type, x-api-key, x-admin-key');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  const isAnthropicRoute = url === '/v1/messages' || url === '/v1/messages/count_tokens';

  try {
    if (url === '/healthz' && req.method === 'GET') {
      return json(res, 200, { ok: true, port: PORT, accounts: pool.accounts.length, gatewayEnabled });
    }
    if (url === '/' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(fs.readFileSync(INDEX));
    }
    if (url.startsWith('/admin/')) {
      if (!authorizeAdmin(req)) {
        return json(res, 401, { error: { message: '管理接口仅限本机直连访问或携带 Master API Key（Authorization: Bearer <masterKey>）' } });
      }
    }

    let authCtx = { ok: true, role: 'open', subKey: null };
    if (url.startsWith('/v1/')) {
      const isInference = req.method === 'POST' && (url === '/v1/chat/completions' || url === '/v1/messages' || url === '/v1/responses');
      // Allow internal FPD subprocess on direct loopback when fpdActiveCount > 0
      const isInternalFpd = fpdActiveCount > 0 && isDirectLoopback(req) && extractBearer(req) === 'sk-internal-fpd';
      if (!isInternalFpd) {
        if (!gatewayEnabled && isInference && !(req.headers['x-grok-internal'] === '1' && isDirectLoopback(req))) {
          const msg = '外部 API 网关已在 GrokBot Studio 中关闭，请在软件左下角重新开启';
          return isAnthropicRoute ? anthropicErr(res, 503, 'overloaded_error', msg) : json(res, 503, { error: { message: msg } });
        }
        authCtx = authorizeGateway(req, { isInference });
        if (!authCtx.ok) {
          const st = authCtx.status || 401;
          return isAnthropicRoute
            ? anthropicErr(res, st, st === 429 ? 'rate_limit_error' : 'authentication_error', authCtx.message)
            : json(res, st, { error: { message: authCtx.message } });
        }
      } else {
        authCtx = { ok: true, role: 'internal', subKey: null };
      }
    }

    if (url.startsWith('/files/') && req.method === 'GET') {
      const name = path.basename(decodeURIComponent(url.slice(7)));
      const file = path.join(FILES_DIR, name);
      let data;
      try { data = fs.readFileSync(file); } catch { return json(res, 404, { error: { message: `no such file: ${name}` } }); }
      const ext = name.split('.').pop().toLowerCase();
      const mime = { html: 'text/html; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', aac: 'audio/aac', flac: 'audio/flac', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', json: 'application/json', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', csv: 'text/csv', pdf: 'application/pdf' }[ext] || 'application/octet-stream';
      res.writeHead(200, {
        'content-type': mime,
        'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(name)}`,
        'content-security-policy': "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
        'x-content-type-options': 'nosniff',
      });
      return res.end(data);
    }

    if (url === '/v1/models' && req.method === 'GET') {
      return json(res, 200, {
        object: 'list',
        data: [
          { id: 'claude-opus-5-5', object: 'model', created: 1796000000, owned_by: 'anthropic' },
          { id: 'claude-opus-4-7', object: 'model', created: 1795000000, owned_by: 'anthropic' },
          { id: 'grok-bot-new', object: 'model', created: 1791866800, owned_by: 'xai' },
          { id: MODEL, object: 'model', created: 1791827805, owned_by: 'xai' },
        ],
      });
    }

    if (url === '/v1/messages/count_tokens' && req.method === 'POST') {
      const body = await readJson(req);
      const built = buildAnthropicPrompt({
        system: body.system,
        messages: body.messages || [],
        tools: body.tools,
        mode: resolveSystemMode(req),
        globalSystemPrompt: appSettings.globalSystemPrompt,
      });
      return json(res, 200, { input_tokens: Math.max(1, Math.ceil((built.prompt || '').length / 4)) });
    }

    // ── Admin Endpoints ─────────────────────────────────────────────────────
    if (url === '/admin/status' && req.method === 'GET') {
      return json(res, 200, { accounts: pool.status(), metrics: pool.poolMetrics() });
    }
    if (url === '/admin/usage' && req.method === 'GET') {
      return json(res, 200, { usage: await pool.usage() });
    }
    if (url === '/admin/presets' && req.method === 'GET') {
      return json(res, 200, { presets: SYSTEM_PROMPT_PRESETS });
    }
    if (url === '/admin/distribution' && req.method === 'GET') {
      return json(res, 200, buildDistributionInfo());
    }
    if (url === '/admin/subkeys/create' && req.method === 'POST') {
      const body = await readJson(req);
      const name = String(body.name || '').trim() || `分发密钥 ${(appSettings.subKeys || []).length + 1}`;
      const rawRpm = Number(body.rpmLimit || 0);
      const rawDaily = Number(body.dailyQuota || 0);
      const rpmLimit = Number.isFinite(rawRpm) ? Math.max(0, Math.floor(rawRpm)) : 0;
      const dailyQuota = Number.isFinite(rawDaily) ? Math.max(0, Math.floor(rawDaily)) : 0;
      const pinnedModel = String(body.pinnedModel || '').trim();
      const key = `sk-gb-${crypto.randomBytes(18).toString('hex')}`;
      const item = {
        id: crypto.randomUUID().slice(0, 8),
        name,
        key,
        enabled: true,
        rpmLimit,
        dailyQuota,
        pinnedModel,
        requestsTotal: 0,
        requestsToday: 0,
        todayDate: new Date().toISOString().slice(0, 10),
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
      };
      appSettings.subKeys = [item, ...(appSettings.subKeys || [])];
      saveSettings();
      return json(res, 200, { subKey: item, distribution: buildDistributionInfo(), message: `已签发分发密钥「${name}」` });
    }
    if (url === '/admin/subkeys/toggle' && req.method === 'POST') {
      const body = await readJson(req);
      const item = (appSettings.subKeys || []).find(k => k.id === body.id);
      if (!item) return json(res, 404, { error: { message: '未找到该分发密钥' } });
      item.enabled = !item.enabled;
      saveSettings();
      return json(res, 200, { subKey: item, distribution: buildDistributionInfo(), message: `密钥「${item.name}」已${item.enabled ? '启用' : '停用'}` });
    }
    if (url === '/admin/subkeys/delete' && req.method === 'POST') {
      const body = await readJson(req);
      appSettings.subKeys = (appSettings.subKeys || []).filter(k => k.id !== body.id);
      saveSettings();
      return json(res, 200, { distribution: buildDistributionInfo(), message: '已删除分发密钥' });
    }
    if (url === '/admin/refresh-all' && req.method === 'POST') {
      let n = 0; const errs = [];
      for (const acc of pool.accounts) {
        try { await refreshAccount(acc.data, acc.file); acc.engine.account = acc.data; acc.ok = true; n++; }
        catch (e) { acc.ok = false; errs.push(`${acc.data.email}: ${e.message}`); }
      }
      return json(res, 200, { message: `refreshed ${n}/${pool.accounts.length}${errs.length ? ' | ' + errs.join('; ').slice(0, 200) : ''}` });
    }
    if (url === '/admin/prune-invalid' && req.method === 'POST') {
      return json(res, 200, await pool.pruneInvalid());
    }
    if (url === '/admin/import-nexus' && req.method === 'POST') {
      const body = await readJson(req);
      const resImport = await importFromNexus({ verifyBot: body.verify !== false });
      pool.reload();
      await pool.refreshUsage().catch(() => {});
      return json(res, 200, resImport);
    }
    if (url === '/admin/import-cursor' && req.method === 'POST') {
      const body = await readJson(req);
      const resImport = await importFromCursor({ verifyBot: body.verify !== false });
      pool.reload();
      await pool.refreshUsage().catch(() => {});
      return json(res, 200, resImport);
    }
    if (url === '/admin/import-manual' && req.method === 'POST') {
      const body = await readJson(req);
      return json(res, 200, await pool.addManualAccount(body));
    }
    if (url === '/admin/import-batch' && req.method === 'POST') {
      const body = await readJson(req);
      return json(res, 200, await pool.importBatch(body));
    }
    if (url === '/admin/export' && req.method === 'GET') {
      const qs = new URL(req.url, 'http://127.0.0.1').searchParams;
      const format = qs.get('format') === 'txt' ? 'txt' : 'json';
      const redact = qs.get('redact') === '1';
      const exp = pool.exportAccounts({ format, redact });
      res.writeHead(200, {
        'content-type': exp.contentType,
        'content-disposition': `attachment; filename="${exp.filename}"`,
      });
      return res.end(exp.body);
    }
    if (url === '/admin/account/toggle' && req.method === 'POST') {
      const body = await readJson(req);
      return json(res, 200, pool.toggleAccount(body.email));
    }
    if (url === '/admin/account/delete' && req.method === 'POST') {
      const body = await readJson(req);
      return json(res, 200, pool.deleteAccount(body.email));
    }
    if (url === '/admin/account/refresh' && req.method === 'POST') {
      const body = await readJson(req);
      return json(res, 200, await pool.refreshOne(body.email));
    }
    if (url === '/admin/probe' && req.method === 'POST') {
      const body = await readJson(req);
      return json(res, 200, await pool.runProbe({ email: body.email || '', mode: body.mode || 'health' }));
    }
    if (url === '/admin/probe/state' && req.method === 'GET') {
      return json(res, 200, pool.probeState());
    }
    if (url === '/admin/probe/fpd' && req.method === 'POST') {
      const body = await readJson(req);
      const reqModel = body.model || 'grok-bot-new';
      if (body.all) {
        const targets = pool.accounts.filter(a => !a.data.disabled && !a.authError && !a.busy).map(a => a.data.email || a.data.id);
        const results = [];
        for (let i = 0; i < targets.length; i += 3) {
          const batch = targets.slice(i, i + 3);
          const part = await Promise.all(batch.map(em => runOneFpd(em, 1, reqModel)));
          results.push(...part);
        }
        const okCount = results.filter(r => r.ok).length;
        return json(res, 200, {
          ok: okCount > 0,
          results,
          top: results.find(r => r.ok)?.top || null,
          candidates: results.find(r => r.ok)?.candidates || [],
          latency_ms: results.reduce((m, r) => Math.max(m, r.latency_ms), 0),
          message: `逐号 FPD 探测完成：${okCount}/${results.length} 个空闲账号已识别并写入号池`,
        });
      }
      const targetEmail = String(body.email || '').trim();
      const count = Math.min(3, Math.max(1, Number(body.count || (targetEmail ? 1 : 3))));
      const r = await runOneFpd(targetEmail, count, reqModel);
      return json(res, 200, {
        ...r,
        message: r.ok
          ? `${r.email} FPD 判定：${r.top.model}（Score ${r.top.score}，耗时 ${(r.latency_ms / 1000).toFixed(1)}s）`
          : `${r.email} FPD 探测未完成`,
      });
    }
    if (url === '/admin/probe/loop' && req.method === 'POST') {
      const body = await readJson(req);
      return json(res, 200, pool.setProbeLoop(body.intervalSec, { autoModel: body.autoModel !== false, onModelProbe: (em) => runOneFpd(em, 1, 'grok-bot-new') }));
    }
    if (url === '/admin/settings' && req.method === 'GET') {
      return json(res, 200, safeSettingsView());
    }
    if (url === '/admin/settings' && req.method === 'POST') {
      const body = await readJson(req);
      let hostChanged = false;
      if (typeof body.pinnedModel === 'string') appSettings.pinnedModel = body.pinnedModel.trim();
      if (typeof body.strictPin === 'boolean') appSettings.strictPin = body.strictPin;
      if (typeof body.preferOpus55 === 'boolean') appSettings.preferOpus55 = body.preferOpus55;
      if (typeof body.systemPromptMode === 'string' && ['native', 'passthrough', 'strip'].includes(body.systemPromptMode)) {
        appSettings.systemPromptMode = body.systemPromptMode;
      }
      if (typeof body.globalSystemPrompt === 'string') appSettings.globalSystemPrompt = body.globalSystemPrompt;
      if (typeof body.preserveMultiTurn === 'boolean') appSettings.preserveMultiTurn = body.preserveMultiTurn;
      if (typeof body.gatewayEnabled === 'boolean') { appSettings.gatewayEnabled = body.gatewayEnabled; gatewayEnabled = body.gatewayEnabled; }
      if (typeof body.loopIntervalSec === 'number' && Number.isFinite(body.loopIntervalSec)) appSettings.loopIntervalSec = Math.max(0, body.loopIntervalSec);
      if (typeof body.autoModelProbe === 'boolean') appSettings.autoModelProbe = body.autoModelProbe;
      if (typeof body.listenHost === 'string' && (body.listenHost === '127.0.0.1' || body.listenHost === '0.0.0.0')) {
        if (appSettings.listenHost !== body.listenHost) hostChanged = true;
        appSettings.listenHost = body.listenHost;
      }
      if (typeof body.publicBaseUrl === 'string') {
        appSettings.publicBaseUrl = body.publicBaseUrl.trim().replace(/\/+$/, '');
        syncPoolFilesBase();
      }
      if (typeof body.outboundProxy === 'string') {
        const nextProxy = body.outboundProxy.trim();
        applyOutboundProxy(nextProxy, { isStartup: false });
        appSettings.outboundProxy = nextProxy;
      }
      if (body.clearMasterKey === true) {
        appSettings.masterApiKey = '';
      } else if (typeof body.masterApiKey === 'string') {
        appSettings.masterApiKey = body.masterApiKey.trim();
      }
      saveSettings();
      pool.setProbeLoop(appSettings.loopIntervalSec, { autoModel: appSettings.autoModelProbe !== false, onModelProbe: (em) => runOneFpd(em, 1, 'grok-bot-new') });
      return json(res, 200, {
        ...safeSettingsView(),
        hostChanged,
        message: hostChanged
          ? `配置已保存（监听地址已改为 ${appSettings.listenHost}，重启软件后生效）`
          : '全局配置已保存并即时生效',
      });
    }
    if (url === '/admin/gateway' && req.method === 'GET') {
      return json(res, 200, { enabled: gatewayEnabled, port: PORT, listenHost: appSettings.listenHost || '127.0.0.1' });
    }
    if (url === '/admin/gateway' && req.method === 'POST') {
      const body = await readJson(req);
      gatewayEnabled = Boolean(body.enabled);
      appSettings.gatewayEnabled = gatewayEnabled;
      saveSettings();
      return json(res, 200, { enabled: gatewayEnabled, message: gatewayEnabled ? '外部 API 网关已开启' : '外部 API 网关已暂停（本机对话 Agent 仍可正常使用）' });
    }
    if (url === '/admin/clients' && req.method === 'GET') {
      return json(res, 200, await detectLocalClients(PORT));
    }
    if (url === '/admin/clients/apply' && req.method === 'POST') {
      const body = await readJson(req);
      return json(res, 200, await applyClientConfig(body.id, PORT, appSettings.masterApiKey || 'sk-none'));
    }
    if (url === '/admin/clients/restore' && req.method === 'POST') {
      const body = await readJson(req);
      return json(res, 200, await restoreClientConfig(body.id));
    }
    if (url === '/admin/harvest' && req.method === 'POST') {
      const out = await new Promise((resolve) => {
        execFile(process.execPath, [path.join(ROOT, 'src', 'harvester.mjs')], { cwd: ROOT, timeout: 60000 }, (err, stdout, stderr) =>
          resolve({ err: err?.message, stdout: String(stdout).trim().split('\n').slice(-6), stderr: String(stderr).slice(0, 200) }));
      });
      let reloadInfo = {};
      try { reloadInfo = pool.reload(); await pool.refreshUsage().catch(() => {}); } catch (e) { reloadInfo = { message: 'reload: ' + e.message }; }
      return json(res, 200, { message: (out.err ? 'harvest error: ' + out.err + ' ' + out.stderr : (out.stdout || []).join(' | ')) + `; ${reloadInfo.message ?? ''}` });
    }

    // ── OpenAI Chat Completions (/v1/chat/completions) ──────────────────────
    if (url === '/v1/chat/completions' && req.method === 'POST') {
      const body = await readJson(req);
      const reqModel = body.model || 'claude-opus-5-5';
      const fresh = reqModel !== MODEL;
      const messages = body.messages || [];
      if (!messages.length) return json(res, 400, { error: { message: 'messages required' } });

      const titleSrc = messages.find(m => m.role !== 'system' && /^generate the session title/i.test(String(m.content ?? '')));
      if (titleSrc) {
        let title = 'New chat';
        try { const arr = JSON.parse(String(titleSrc.content).match(/\[[\s\S]*\]/)?.[0] || '[]'); title = String(arr.at(-1)?.text || arr[0]?.text || 'New chat').split('\n')[0].slice(0, 40); } catch {}
        if (body.stream === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ id: 'chatcmpl-title', object: 'chat.completion.chunk', model: reqModel, choices: [{ index: 0, delta: { content: title }, finish_reason: 'stop' }] })}\n\n`);
          res.write('data: [DONE]\n\n'); return res.end();
        }
        return json(res, 200, { id: 'chatcmpl-title', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: reqModel,
          choices: [{ index: 0, message: { role: 'assistant', content: title }, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
      }

      const mode = resolveSystemMode(req);
      const built = buildChatPrompt({
        messages,
        tools: body.tools,
        mode,
        globalSystemPrompt: appSettings.globalSystemPrompt,
        fresh,
        preserveMultiTurn: appSettings.preserveMultiTurn !== false,
      });
      console.log(`[chat] model=${reqModel} mode=${mode} stream=${body.stream === true} in=${messages.length} kept=${built.cleanTurns.length} sys=${built.hasSystem}`);

      if (built.empty) {
        const noop = '(已忽略空系统消息，未发送给 bot)';
        if (body.stream === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ id: 'chatcmpl-noop', object: 'chat.completion.chunk', model: reqModel, choices: [{ index: 0, delta: { content: noop }, finish_reason: 'stop' }] })}\n\n`);
          res.write('data: [DONE]\n\n'); return res.end();
        }
        return json(res, 200, { id: 'chatcmpl-noop', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: reqModel,
          choices: [{ index: 0, message: { role: 'assistant', content: noop }, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
      }

      const id = `chatcmpl-${Date.now().toString(36)}`;
      const stream = body.stream === true;
      const t0 = Date.now();
      let heartbeat = null;
      if (stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
        heartbeat = setInterval(() => { try { res.write(': keepalive\n\n'); } catch {} }, 5000);
        res.write(': connecting\n\n');
      }
      const stopHeartbeat = () => { if (heartbeat) { clearInterval(heartbeat); heartbeat = null; } };
      const sendChunk = (delta, finish = null) => {
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(t0 / 1000), model: reqModel, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      };

      let streamedAny = false;
      const onEntry = stream ? (j) => {
        const m = j.message || {};
        if (m.type === 'text' && m.content) { streamedAny = true; sendChunk({ content: m.content + '\n\n' }); }
      } : undefined;

      let usedEmail = null;
      const canPinAccount = authCtx.role !== 'subkey';
      const pickAccount = canPinAccount ? (pinnedAcctFromUrl || req.headers['x-grok-account']) : '';
      const { preferredModel, strictPin } = resolveRouting(req, reqModel, authCtx.subKey);

      const runOnScratch = async (acc, scratch, shouldDelete) => {
        usedEmail = acc.data.email || acc.data.id;
        const saved = acc.engine.agentId;
        acc.engine.agentId = scratch.legacyAgentId;
        try { return await acc.engine.chat(built.prompt, { timeoutMs: 300000, pollMs: 2500, onEntry, images: built.images, taskHint: built.taskHint, isScratch: true }); }
        finally { acc.engine.agentId = saved; if (shouldDelete) acc.engine.deleteAgent(scratch.numericId).catch(() => {}); }
      };

      let reply;
      try {
        reply = fresh
          ? (pickAccount
              ? await pool.withAccountByEmail(pickAccount, async (acc) => runOnScratch(acc, await acc.engine.createAgent('gb2a-' + Date.now().toString(36)), true))
              : await pool.withScratch((acc, scratch) => runOnScratch(acc, scratch, false), { preferredModel, strictPin }))
          : (pickAccount
              ? await pool.withAccountByEmail(pickAccount, (acc) => { usedEmail = acc.data.email || acc.data.id; return acc.engine.chat(built.prompt, { timeoutMs: 300000, onEntry, images: built.images, taskHint: built.taskHint }); })
              : await pool.withAccount(acc => { usedEmail = acc.data.email || acc.data.id; return acc.engine.chat(built.prompt, { timeoutMs: 300000, onEntry, images: built.images, taskHint: built.taskHint }); }, { preferredModel, strictPin }));
      } finally {
        stopHeartbeat();
      }
      console.log(`[chat] done account=${usedEmail} len=${String(reply || '').length} streamed=${streamedAny} ms=${Date.now() - t0}`);

      if (stream) {
        if (!streamedAny && reply) sendChunk({ content: reply });
        sendChunk({}, 'stop');
        res.write('data: [DONE]\n\n'); return res.end();
      }
      const respObj = {
        id, object: 'chat.completion', created: Math.floor(t0 / 1000), model: reqModel,
        choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
        usage: { prompt_tokens: Math.ceil(built.prompt.length / 4), completion_tokens: Math.ceil(reply.length / 4), total_tokens: Math.ceil((built.prompt.length + reply.length) / 4) },
      };
      if (authCtx.role !== 'subkey') {
        respObj.grok_meta = { account: usedEmail, latency_ms: Date.now() - t0, system_mode: mode };
      }
      return json(res, 200, respObj);
    }

    // ── Anthropic Messages API (/v1/messages) — Opus 5.5 Native Fidelity ────
    if (url === '/v1/messages' && req.method === 'POST') {
      const body = await readJson(req);
      const msgs = body.messages || [];
      if (!msgs.length) return anthropicErr(res, 400, 'invalid_request_error', 'messages required');
      const mode = resolveSystemMode(req);
      const built = buildAnthropicPrompt({
        system: body.system,
        messages: msgs,
        tools: body.tools,
        mode,
        globalSystemPrompt: appSettings.globalSystemPrompt,
        preserveMultiTurn: appSettings.preserveMultiTurn !== false,
      });
      if (built.empty) return anthropicErr(res, 400, 'invalid_request_error', 'no non-empty user message found');
      const prompt = built.prompt;
      const msgId = `msg_${Date.now().toString(36)}`;
      const reqModel = body.model || 'claude-opus-5-5';
      const { preferredModel: ccPinModel, strictPin } = resolveRouting(req, reqModel, authCtx.subKey);
      const stream = body.stream === true;
      const inputTokens = Math.max(1, Math.ceil(prompt.length / 4));

      if (stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
        const sse = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
        sse('message_start', { type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: reqModel, content: [], stop_reason: null, usage: { input_tokens: inputTokens, output_tokens: 0 } } });
        sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        const hb = setInterval(() => { try { res.write('event: ping\ndata: {"type":"ping"}\n\n'); } catch {} }, 5000);
        let outLen = 0;
        try {
          let ccStreamed = false;
          const onEntry = (j) => {
            const m = j.message || {};
            if (m.type === 'text' && m.content) { ccStreamed = true; outLen += m.content.length; sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: m.content + '\n\n' } }); }
          };
          const ccReply = await pool.withScratch(async (acc, scratch) => {
            const saved = acc.engine.agentId;
            acc.engine.agentId = scratch.legacyAgentId;
            try { return await acc.engine.chat(prompt, { timeoutMs: 300000, pollMs: 2500, onEntry, images: built.images, taskHint: built.taskHint, isScratch: true }); }
            finally { acc.engine.agentId = saved; }
          }, { preferredModel: ccPinModel, strictPin });
          if (!ccStreamed && ccReply) {
            outLen += ccReply.length;
            sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ccReply } });
          }
          sse('content_block_stop', { type: 'content_block_stop', index: 0 });
          sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: Math.max(1, Math.ceil(outLen / 4)) } });
          sse('message_stop', { type: 'message_stop' });
        } catch (err) {
          sse('error', { type: 'error', error: { type: 'api_error', message: err.message } });
        } finally {
          clearInterval(hb);
        }
        return res.end();
      }
      const reply = await pool.withScratch(async (acc, scratch) => {
        const saved = acc.engine.agentId;
        acc.engine.agentId = scratch.legacyAgentId;
        try { return await acc.engine.chat(prompt, { timeoutMs: 300000, pollMs: 2500, images: built.images, taskHint: built.taskHint, isScratch: true }); }
        finally { acc.engine.agentId = saved; }
      }, { preferredModel: ccPinModel, strictPin });
      return json(res, 200, {
        id: msgId, type: 'message', role: 'assistant', model: reqModel,
        content: [{ type: 'text', text: reply }],
        stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: inputTokens, output_tokens: Math.max(1, Math.ceil(reply.length / 4)) },
      });
    }

    // ── OpenAI Responses API (/v1/responses) ────────────────────────────────
    if (url === '/v1/responses' && req.method === 'POST') {
      const body = await readJson(req);
      const mode = resolveSystemMode(req);
      const built = buildResponsesPrompt({
        instructions: body.instructions || '',
        input: body.input,
        tools: body.tools,
        mode,
        globalSystemPrompt: appSettings.globalSystemPrompt,
        preserveMultiTurn: appSettings.preserveMultiTurn !== false,
      });
      if (built.empty) return json(res, 400, { error: { message: 'input required' } });
      const respId = `resp_${Date.now().toString(36)}`;
      const reqModel = body.model || 'claude-opus-5-5';
      const { preferredModel: respPinModel, strictPin } = resolveRouting(req, reqModel, authCtx.subKey);
      const reply = await pool.withScratch(async (acc, scratch) => {
        const saved = acc.engine.agentId;
        acc.engine.agentId = scratch.legacyAgentId;
        try { return await acc.engine.chat(built.prompt, { timeoutMs: 300000, pollMs: 2500, images: built.images, taskHint: built.taskHint, isScratch: true }); }
        finally { acc.engine.agentId = saved; }
      }, { preferredModel: respPinModel, strictPin });
      if (body.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
        res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: reply })}\n\n`);
        res.write(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: respId, object: 'response', status: 'completed', model: reqModel, output_text: reply } })}\n\n`);
        return res.end();
      }
      return json(res, 200, {
        id: respId, object: 'response', status: 'completed', model: reqModel,
        output_text: reply,
        output: [{ id: `msg_${Date.now().toString(36)}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: reply }] }],
      });
    }

    json(res, 404, { error: { message: 'not found. try GET /healthz, GET /v1/models, POST /v1/chat/completions, POST /v1/messages, POST /v1/messages/count_tokens, POST /v1/responses' } });
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (res.headersSent) {
      try {
        if (isAnthropicRoute) {
          res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: e.message } })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ id: 'chatcmpl-err', object: 'chat.completion.chunk', model: MODEL, choices: [{ index: 0, delta: { content: `\n[grokbot2api error] ${e.message}` }, finish_reason: 'stop' }] })}\n\n`);
          res.write('data: [DONE]\n\n');
        }
      } catch {}
      return res.end();
    }
    if (isAnthropicRoute) {
      return anthropicErr(res, status, status === 400 ? 'invalid_request_error' : 'api_error', e.message);
    }
    json(res, status, { error: { message: e.message } });
  }
});

const LISTEN_HOST = appSettings.listenHost === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
server.listen(PORT, LISTEN_HOST, () => {
  console.log(`GrokBot Studio listening on http://${LISTEN_HOST}:${PORT} — ${pool.accounts.length} account(s), systemMode=${appSettings.systemPromptMode}, preferOpus55=${appSettings.preferOpus55}`);
});
