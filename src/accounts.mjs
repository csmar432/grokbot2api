// accounts.mjs — account pool: loads accounts/*.json, lazy refresh, 401/403 circuit-breaker, failover, loop-probe
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { GrokBotEngine } from './engine.mjs';
import { refreshAccount, isExpiring } from './refresh.mjs';
import { FAST_VERIFIER_PROMPT, FRUIT_VERIFIER_PROMPT, evaluateFastVerifier, evaluateFruitVerifier } from './fingerprint.mjs';

const DATA_ROOT = process.env.GROKBOT_DATA_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(DATA_ROOT, 'accounts');
const isAuthFailure = (msg) => /->\s*(401|403)\b|shouldLogout|invalid_grant|unauthorized/i.test(String(msg || ''));

function extractModelHint(text) {
  const s = String(text || '');
  const m = s.match(/\b(Grok[\s-]?\d+(?:\.\d+)?(?:\s*(?:Mini|Heavy|Fast|Beta|Pro|Bot|Code))?|Claude[\s-]?(?:3\.5|3\.7|4(?:\.\d+)?|Opus|Sonnet|Haiku)[\w.\s-]{0,16}|GPT[\s-]?(?:4o|4\.1|4\.5|5(?:\.\d+)?|o[134])[\w.-]{0,12}|Gemini[\s-]?\d+(?:\.\d+)?[\w.\s-]{0,12}|DeepSeek[\s-]?(?:R1|V3)[\w.-]{0,8})\b/i);
  if (m) return m[1].trim();
  if (/grok/i.test(s)) return 'Grok (Bot)';
  return s.replace(/\s+/g, ' ').slice(0, 40) || '未知';
}

export function normalizeToken(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/^Bearer\s+/i, '').trim();
  const cookieMatch = s.match(/WorkosCursorSessionToken=([^;\s]+)/i);
  if (cookieMatch) s = cookieMatch[1];
  try {
    if (/%3A%3A/i.test(s)) s = decodeURIComponent(s);
  } catch {}
  if (s.includes('::')) {
    const after = s.split('::').slice(1).join('::').trim();
    if (after.split('.').length >= 3) s = after;
  }
  const jwtMatch = s.match(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/);
  return jwtMatch ? jwtMatch[0] : s;
}

export class AccountPool {
  constructor(dir = DIR, engineOpts = {}) {
    this.dir = dir;
    this.engineOpts = engineOpts;
    this.accounts = [];
    this.rr = 0;
    this.probeLogs = [];
    this.loopIntervalSec = 0;
    this.loopAutoModel = true;
    this.loopTimer = null;
    this.lastLoopAt = null;
    this.userWaiters = 0;
    this.fpdBgRunning = false;
  }

  logProbe(entry) {
    this.probeLogs.unshift({ at: new Date().toISOString(), ...entry });
    if (this.probeLogs.length > 60) this.probeLogs.length = 60;
  }

  load(prevAccounts = null) {
    const previous = prevAccounts || this.accounts;
    const loaded = [];
    fs.mkdirSync(this.dir, { recursive: true });
    for (const f of fs.readdirSync(this.dir).filter(f => f.endsWith('.json')).sort()) {
      const file = path.join(this.dir, f);
      try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        const prev = previous.find(a => a.file === file);
        const engine = prev?.engine || new GrokBotEngine(data, undefined, this.engineOpts);
        engine.account = data;
        if (this.engineOpts.filesBaseUrl) engine.filesBaseUrl = this.engineOpts.filesBaseUrl;
        loaded.push({
          file,
          data,
          engine,
          busy: Boolean(prev?.busy),
          ok: prev?.ok ?? null,
          authError: prev?.authError ?? null,
          lastProbe: prev?.lastProbe ?? (data.detected_model ? {
            detected_model: data.detected_model,
            at: data.detected_at || null,
            confidence: data.detected_confidence ?? null,
            latency_ms: data.detected_latency_ms ?? null,
          } : null),
          requests: prev?.requests || 0,
          last_used: prev?.last_used || null,
        });
      } catch (e) { console.warn(`[pool] skip ${f}: ${e.message}`); }
    }
    this.accounts = loaded;
    console.log(`[pool] loaded ${this.accounts.length} account(s) from ${this.dir}`);
    return this;
  }

  reload() {
    const prev = this.accounts;
    this.load(prev);
    return { added: this.accounts.length, message: `号池已重载：当前 ${this.accounts.length} 个账号` };
  }

  async ensureAuth(acc) {
    if (isExpiring(acc.data) && acc.data.refresh_token) {
      console.log(`[pool] refreshing ${acc.data.email || acc.data.id}...`);
      await refreshAccount(acc.data, acc.file);
      acc.engine.account = acc.data;
    }
    if (!acc.engine.agentId) await acc.engine.ensureAgent(acc.file);
  }

  async refreshUsage() {
    const u = await this.usage();
    this.usageMap = Object.fromEntries(u.map(x => [x.email || x.id, x]));
    this.usageAt = Date.now();
    for (const a of this.accounts) {
      const info = this.usageMap[a.data.email || a.data.id];
      if (!info) continue;
      if (info.error && isAuthFailure(info.error)) {
        a.ok = false;
        a.authError = info.error;
      } else if (!info.error) {
        a.ok = true;
        a.authError = null;
      }
    }
    return this.usageMap;
  }

  usable(a) {
    if (a.data.disabled) return false;
    if (a.authError) return false;
    const u = (this.usageMap || {})[a.data.email || a.data.id];
    if (u && u.error && isAuthFailure(u.error)) return false;
    return !u || u.error || u.hasAvailable !== false;
  }

  toggleAccount(email) {
    const acc = this.accounts.find(a => (a.data.email || a.data.id) === email);
    if (!acc) throw new Error(`未找到账号：${email}`);
    acc.data.disabled = !acc.data.disabled;
    fs.writeFileSync(acc.file, JSON.stringify(acc.data, null, 2), { mode: 0o600 });
    return { email, disabled: acc.data.disabled, message: `${email} 已${acc.data.disabled ? '移出调度池' : '加入调度池'}` };
  }

  deleteAccount(email) {
    const acc = this.accounts.find(a => (a.data.email || a.data.id) === email);
    if (!acc) throw new Error(`未找到账号：${email}`);
    try { fs.unlinkSync(acc.file); } catch {}
    this.reload();
    return { email, message: `已删除账号 ${email}` };
  }

  async refreshOne(email) {
    const acc = this.accounts.find(a => (a.data.email || a.data.id) === email);
    if (!acc) throw new Error(`未找到账号：${email}`);
    await refreshAccount(acc.data, acc.file);
    acc.engine.account = acc.data;
    acc.ok = true;
    acc.authError = null;
    return { email, exp: acc.data.access_exp, message: `${email} Token 刷新成功` };
  }

  async addManualAccount({ email, access_token, refresh_token = '', membership = '', machine_id = '', source = 'manual', verify = true, skipReload = false }) {
    const at = normalizeToken(access_token);
    if (!at || at.split('.').length < 3) throw new Error('access_token 格式无效（支持 3 段 JWT 或 user_xxx%3A%3AeyJ... 会话令牌）');
    let payload = {};
    try { payload = JSON.parse(Buffer.from(at.split('.')[1], 'base64url').toString('utf8')); } catch {}
    const resolvedEmail = String(email || payload.email || (payload.sub ? `${String(payload.sub).replace(/^auth0\|/, '')}@session` : `manual-${Date.now().toString(36)}`)).trim();
    fs.mkdirSync(this.dir, { recursive: true });
    const file = path.join(this.dir, `${resolvedEmail.replace(/[^a-z0-9@._-]/gi, '_')}.json`);
    let prev = {};
    let isUpdate = false;
    try {
      if (fs.existsSync(file)) { prev = JSON.parse(fs.readFileSync(file, 'utf8')); isUpdate = true; }
    } catch {}
    const mid = machine_id || prev.machine_id || this.accounts[0]?.data?.machine_id || crypto.randomUUID();
    const rt = normalizeToken(refresh_token) || prev.refresh_token || '';
    const account = {
      ...prev,
      id: prev.id || crypto.randomUUID(),
      machine_id: mid,
      email: resolvedEmail,
      sub: payload.sub || prev.sub || '',
      membership: membership || prev.membership || '',
      source: source || prev.source || 'manual',
      access_token: at,
      refresh_token: rt,
      access_exp: payload.exp ? new Date(Number(payload.exp) * 1000).toISOString() : (prev.access_exp || new Date(Date.now() + 30 * 86400e3).toISOString()),
    };
    if (verify) {
      const eng = new GrokBotEngine(account);
      await eng.getUsage();
      const access = await eng.checkBotAccess();
      if (access.agentId) account.agent_id = access.agentId;
    }
    fs.writeFileSync(file, JSON.stringify(account, null, 2), { mode: 0o600 });
    if (!skipReload) {
      this.reload();
      await this.refreshUsage().catch(() => {});
    }
    return { email: resolvedEmail, updated: isUpdate, message: `已${isUpdate ? '更新' : '导入'}账号 ${resolvedEmail}` };
  }

  /** Export pool accounts as JSON or line-delimited text (optional redaction for safe sharing) */
  exportAccounts({ format = 'json', redact = false } = {}) {
    const items = this.accounts.map(a => {
      const d = a.data;
      const base = {
        email: d.email || d.id,
        membership: d.membership || '',
        source: d.source || 'grokbot',
        disabled: !!d.disabled,
        access_exp: d.access_exp || '',
        machine_id: redact ? '***' : (d.machine_id || ''),
        access_token: redact ? (d.access_token ? `${String(d.access_token).slice(0, 16)}...REDACTED` : '') : (d.access_token || ''),
        refresh_token: redact ? (d.refresh_token ? '***REDACTED' : '') : (d.refresh_token || ''),
        agent_id: d.agent_id || d.session_id || null,
      };
      return base;
    });
    if (format === 'txt') {
      const lines = items.map(x => [x.email, x.access_token, x.refresh_token, x.membership].join('----'));
      return { contentType: 'text/plain; charset=utf-8', filename: `grokbot-accounts-${new Date().toISOString().slice(0, 10)}.txt`, body: lines.join('\n') };
    }
    return {
      contentType: 'application/json; charset=utf-8',
      filename: `grokbot-accounts-${new Date().toISOString().slice(0, 10)}.json`,
      body: JSON.stringify({ version: 1, exported_at: new Date().toISOString(), redacted: !!redact, count: items.length, accounts: items }, null, 2),
    };
  }

  /** Batch import from JSON (object / array / {accounts:[]} / Nexus bundle / CLIProxyAPI) or multi-line text (email----token, WorkOS session token, CSV/TSV, bare JWT) */
  async importBatch({ raw = '', verify = true } = {}) {
    const text = String(raw || '').trim();
    if (!text) throw new Error('导入内容不能为空');
    const items = [];
    if (text.startsWith('{') || text.startsWith('[')) {
      const parsed = JSON.parse(text);
      const arr = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed.accounts) ? parsed.accounts : (Array.isArray(parsed.data) ? parsed.data : [parsed]));
      for (const obj of arr) {
        if (!obj || typeof obj !== 'object') continue;
        const creds = obj.credentials || obj.tokens || obj;
        const at = normalizeToken(
          creds.access_token || creds.accessToken || creds.session_token || creds.sessionToken || obj.token || obj.cookie || '',
        );
        const rt = normalizeToken(creds.refresh_token || creds.refreshToken || '');
        if (at && at.split('.').length >= 3) {
          items.push({
            email: obj.email || obj.account || obj.label || '',
            access_token: at,
            refresh_token: rt,
            membership: obj.membership || obj.tier || obj.plan || '',
            machine_id: obj.machine_id || obj.machineId || '',
            source: obj.source || 'import-json',
          });
        }
      }
    } else {
      for (const line of text.split(/\r?\n/).map(l => l.trim()).filter(Boolean)) {
        if (line.startsWith('#') || line.startsWith('//')) continue;
        const sep = line.includes('----') ? '----'
          : (line.includes('\t') ? '\t' : (line.includes('|') ? '|' : (line.includes(',') ? ',' : null)));
        if (sep) {
          const parts = line.split(sep).map(s => s.trim());
          const firstTok = normalizeToken(parts[0]);
          if (firstTok.split('.').length >= 3 && !parts[0].includes('@')) {
            items.push({ email: '', access_token: firstTok, refresh_token: normalizeToken(parts[1] || ''), membership: parts[2] || '', source: 'import-text' });
          } else {
            const at = normalizeToken(parts[1] || '');
            const rt = normalizeToken(parts[2] || '');
            if (at.split('.').length >= 3) {
              items.push({ email: parts[0] || '', access_token: at, refresh_token: rt, membership: parts[3] || '', source: 'import-text' });
            }
          }
        } else {
          const tok = normalizeToken(line);
          if (tok.split('.').length >= 3) {
            items.push({ email: '', access_token: tok, refresh_token: '', membership: '', source: 'import-text' });
          }
        }
      }
    }
    if (!items.length) throw new Error('未识别到有效的账号 Token（支持 JSON / Nexus 导出包 / email----user_xxx%3A%3AeyJ... / email----JWT / 裸 JWT）');

    const imported = [];
    const updated = [];
    const skipped = [];
    for (let i = 0; i < items.length; i += 4) {
      const batch = items.slice(i, i + 4);
      await Promise.all(batch.map(async (it) => {
        try {
          const res = await this.addManualAccount({ ...it, verify, skipReload: true });
          if (res.updated) updated.push(res.email);
          else imported.push(res.email);
        } catch (e) {
          skipped.push({ email: it.email || '(JWT)', reason: String(e.message || e).slice(0, 90) });
        }
      }));
    }
    this.reload();
    await this.refreshUsage().catch(() => {});
    return {
      total: items.length,
      imported: imported.length,
      updated: updated.length,
      skipped: skipped.length,
      emails: [...imported, ...updated],
      skippedList: skipped,
      message: `批量导入完成：新增 ${imported.length}、更新 ${updated.length}${skipped.length ? `、跳过 ${skipped.length}` : ''}（共 ${items.length} 条）`,
    };
  }

  async pruneInvalid() {
    await this.refreshUsage();
    await Promise.all(this.accounts.map(async a => {
      if (a.authError) return;
      try {
        await a.engine.checkBotAccess();
      } catch (e) {
        if (isAuthFailure(e.message)) {
          a.ok = false;
          a.authError = e.message;
        }
      }
    }));
    const removed = [];
    for (const a of this.accounts) {
      if (a.authError) {
        try { fs.unlinkSync(a.file); } catch {}
        removed.push(a.data.email || a.data.id);
      }
    }
    this.reload();
    return { removed: removed.length, kept: this.accounts.length, emails: removed,
      message: `已清理 ${removed.length} 个失效/无权限账号，保留 ${this.accounts.length} 个可用账号` };
  }

  /** Loop / on-demand probe:
   *  - mode='health': fast check (getUsage + checkBotAccess, 0 quota cost)
   *  - mode='model': live scratch-agent model-identity probe (reveals actual underlying model + latency)
   *  - mode='github': live scratch-agent GitHub connectivity/web-tool probe + model identity
   */
  async probeAccount(acc, mode = 'health') {
    const email = acc.data.email || acc.data.id;
    const t0 = Date.now();
    try {
      const usage = await acc.engine.getUsage();
      const access = await acc.engine.checkBotAccess();
      acc.ok = true;
      acc.authError = null;
      if (!this.usageMap) this.usageMap = {};
      this.usageMap[email] = { email, ...usage };

      if (mode === 'health') {
        const res = {
          mode, email, ok: true, latency_ms: Date.now() - t0,
          usagePercent: usage.usagePercent, agentCount: access.agentCount,
          detected_model: acc.lastProbe?.detected_model || null,
        };
        acc.lastProbe = { ...(acc.lastProbe || {}), ...res, at: new Date().toISOString() };
        this.logProbe(res);
        return res;
      }

      if (acc.busy) throw new Error('账号当前繁忙，跳过深度探测');
      acc.busy = true;
      let scratch = null;
      try {
        scratch = await acc.engine.createAgent('gb2a-probe-' + Date.now().toString(36));
        const saved = acc.engine.agentId;
        acc.engine.agentId = scratch.legacyAgentId;
        const isFruit = mode === 'fruit';
        const prompt = isFruit ? FRUIT_VERIFIER_PROMPT : FAST_VERIFIER_PROMPT;
        let reply = '';
        try {
          reply = await acc.engine.chat(prompt, { timeoutMs: isFruit ? 180000 : 90000, pollMs: 2500, taskHint: false });
        } finally {
          acc.engine.agentId = saved;
        }
        const fp = isFruit
          ? evaluateFruitVerifier(reply, { latencyMs: Date.now() - t0 })
          : evaluateFastVerifier(reply, { latencyMs: Date.now() - t0 });
        const res = {
          mode,
          email,
          ok: true,
          usagePercent: usage.usagePercent,
          ...fp,
        };
        acc.lastProbe = { ...(acc.lastProbe || {}), ...res, at: new Date().toISOString() };
        acc.requests++;
        acc.last_used = new Date().toISOString();
        this.logProbe(res);
        return res;
      } finally {
        acc.busy = false;
        if (scratch) acc.engine.deleteAgent(scratch.numericId).catch(() => {});
      }
    } catch (e) {
      if (isAuthFailure(e.message)) { acc.ok = false; acc.authError = e.message; }
      const res = { mode, email, ok: false, latency_ms: Date.now() - t0, error: String(e.message || e).slice(0, 140) };
      acc.lastProbe = { ...(acc.lastProbe || {}), ...res, at: new Date().toISOString() };
      this.logProbe(res);
      return res;
    }
  }

  async runProbe({ email = '', mode = 'health' } = {}) {
    if (email) {
      const acc = this.accounts.find(a => (a.data.email || a.data.id) === email);
      if (!acc) throw new Error(`未找到账号：${email}`);
      const r = await this.probeAccount(acc, mode);
      return { results: [r], message: r.ok ? `${email} 探测通过（${r.latency_ms}ms${r.detected_model ? ' · ' + r.detected_model : ''}）` : `${email} 探测失败：${r.error}` };
    }
    const targets = this.accounts.filter(a => !a.data.disabled);
    if (!targets.length) throw new Error('号池中没有已启用的账号');
    if (mode === 'health') {
      const results = await Promise.all(targets.map(a => this.probeAccount(a, 'health')));
      const okCount = results.filter(r => r.ok).length;
      return { results, message: `循环健康巡检完成：${okCount}/${results.length} 可用` };
    }
    // model / github deep probe: run sequentially across up to 3 freshest healthy accounts (or all if <=3) to avoid rate spikes
    const ordered = [...targets].filter(a => this.usable(a)).sort((a, b) => {
      const ua = (this.usageMap || {})[a.data.email]?.usagePercent ?? 50;
      const ub = (this.usageMap || {})[b.data.email]?.usagePercent ?? 50;
      return ua - ub;
    });
    const pick = ordered.slice(0, mode === 'github' ? 1 : 3);
    const results = [];
    for (const a of pick) results.push(await this.probeAccount(a, mode));
    const okCount = results.filter(r => r.ok).length;
    return { results, message: `${mode === 'github' ? 'GitHub 连通性' : '模型真身'}探测完成：${okCount}/${results.length} 通过` };
  }

  /** Pick 1 stalest idle healthy account for low-impact background model check.
   *  Returns null if pool headroom is tight (<=1 idle or user waiting) so user chats are NEVER impacted. */
  pickStaleIdleForModelProbe(staleMs = 30 * 60 * 1000) {
    if (this.userWaiters > 0 || this.fpdBgRunning) return null;
    const freeIdle = this.accounts.filter(a => !a.busy && !a.data.disabled && this.usable(a));
    if (freeIdle.length < 2) return null; // always keep >=1 idle headroom for user requests
    const now = Date.now();
    const stale = freeIdle
      .map(a => {
        const ts = a.data.detected_at ? new Date(a.data.detected_at).getTime() : 0;
        const conf = Number(a.data.detected_confidence ?? a.lastProbe?.confidence ?? 0);
        // Priority: unprobed (0) > low-confidence (<70%) > stalest timestamp
        const priority = ts === 0 ? 0 : (conf > 0 && conf < 70 ? 1 : 2);
        return { a, ts, priority };
      })
      .filter(x => x.ts === 0 || now - x.ts >= staleMs)
      .sort((x, y) => (x.priority - y.priority) || (x.ts - y.ts));
    return stale[0]?.a || null;
  }

  setProbeLoop(intervalSec, { autoModel = true, onModelProbe = null } = {}) {
    if (this.loopTimer) { clearInterval(this.loopTimer); this.loopTimer = null; }
    this.loopIntervalSec = Math.max(0, Number(intervalSec) || 0);
    this.loopAutoModel = Boolean(autoModel);
    if (onModelProbe) this._onModelProbe = onModelProbe;
    if (this.loopIntervalSec > 0) {
      const ms = Math.max(60, this.loopIntervalSec) * 1000;
      this.loopTimer = setInterval(async () => {
        this.lastLoopAt = new Date().toISOString();
        // 1) Zero-cost health/quota refresh (never sets busy)
        await this.refreshUsage().catch(() => {});
        // 2) Low-impact single-account model check ONLY when pool has >=2 idle accounts & 0 user waiters
        if (this.loopAutoModel && this._onModelProbe) {
          const cand = this.pickStaleIdleForModelProbe(Math.max(ms, 30 * 60 * 1000));
          if (cand) {
            this.fpdBgRunning = true;
            try { await this._onModelProbe(cand.data.email || cand.data.id); }
            catch {}
            finally { this.fpdBgRunning = false; }
          }
        }
      }, ms);
    }
    return this.probeState();
  }

  probeState() {
    return {
      intervalSec: this.loopIntervalSec,
      autoModel: this.loopAutoModel,
      lastLoopAt: this.lastLoopAt,
      logs: this.probeLogs,
    };
  }

  /** Match account's detected_model against requested preferredModel (case-insensitive substring) */
  matchesPreferredModel(a, preferredModel) {
    if (!preferredModel) return true;
    const want = String(preferredModel).toLowerCase().trim();
    if (!want || want === 'grok-bot' || want === 'grok-bot-new' || want === 'auto') return true;
    const actual = String(a.data.detected_model || a.lastProbe?.detected_model || '').toLowerCase();
    return Boolean(actual && actual.includes(want));
  }

  /** Weighted routing score: prioritizes Opus 5.5 > Opus 4.7/4.6 > Opus > low usage > high FPD confidence > low latency */
  scoreAccount(a, preferredModel = '') {
    const actual = String(a.data.detected_model || a.lastProbe?.detected_model || '').toLowerCase();
    let score = 0;
    if (/opus[\s._-]*5[._-]*5/i.test(actual)) score += 60;
    else if (/opus[\s._-]*(4[._-]*7|4[._-]*6)/i.test(actual)) score += 45;
    else if (/opus/i.test(actual)) score += 30;
    else if (preferredModel && this.matchesPreferredModel(a, preferredModel)) score += 25;
    else if (!actual) score += 5;

    const conf = Number(a.data.detected_confidence ?? a.lastProbe?.confidence ?? 0);
    if (Number.isFinite(conf) && conf > 0) score += Math.min(15, (conf / 100) * 15);

    const u = (this.usageMap || {})[a.data.email || a.data.id];
    const pct = (u && !u.error && typeof u.usagePercent === 'number') ? u.usagePercent : 35;
    score += Math.max(0, 100 - pct) * 0.4;

    const lat = Number(a.data.detected_latency_ms ?? a.lastProbe?.latency_ms ?? 0);
    if (Number.isFinite(lat) && lat > 0) score -= Math.min(10, lat / 2500);

    // Light jitter so multiple equally healthy Opus 5.5 accounts share load smoothly
    return score + Math.random() * 6;
  }

  async acquire(timeoutMs = 120000, exclude = new Set(), preferredModel = '', strictPin = false) {
    const t0 = Date.now();
    this.userWaiters++;
    try {
      for (;;) {
        const candidates = this.accounts.filter(a => !exclude.has(a) && !a.data.disabled);
        const idle = candidates.filter(a => !a.busy);
        const free = idle.filter(a => this.usable(a));
        if (free.length) {
          const isLowUsage = (a) => {
            const u = (this.usageMap || {})[a.data.email || a.data.id];
            return !u || u.error || (typeof u.usagePercent === 'number' ? u.usagePercent < 90 : true);
          };
          const matchedAll = preferredModel ? free.filter(a => this.matchesPreferredModel(a, preferredModel)) : [];
          if (preferredModel && strictPin && !matchedAll.length) {
            const anyCandidateMatches = candidates.some(a => this.usable(a) && this.matchesPreferredModel(a, preferredModel));
            if (!anyCandidateMatches) {
              throw new Error(`严格锁定模型 "${preferredModel}"：号池中当前没有匹配且可用的健康账号`);
            }
            // Matching account exists but is currently busy -> wait for it
            if (Date.now() - t0 >= timeoutMs) return null;
            await new Promise(r => setTimeout(r, 1500));
            continue;
          }
          const base = matchedAll.length ? matchedAll : free;
          const fresh = base.filter(isLowUsage);
          const pickFrom = fresh.length ? fresh : base;
          const ranked = pickFrom
            .map(a => ({ a, s: this.scoreAccount(a, preferredModel) }))
            .sort((x, y) => y.s - x.s);
          const acc = ranked[0].a;
          acc.busy = true;
          return acc;
        }
        if (!candidates.length || (idle.length && !free.length)) {
          const hasAuthErr = candidates.some(a => a.authError);
          throw new Error(hasAuthErr
            ? '所有候选账号已失效（401/403）或本周额度耗尽，请点击「清理失效账号」或重新导入'
            : 'all idle accounts have exhausted their weekly Grok Bot quota or are disabled');
        }
        if (Date.now() - t0 >= timeoutMs) return null;
        await new Promise(r => setTimeout(r, 1500));
      }
    } finally {
      this.userWaiters = Math.max(0, this.userWaiters - 1);
    }
  }

  async withAccount(fn, { preferredModel = '', strictPin = false } = {}) {
    const tried = new Set();
    let lastErr = null;
    const maxAttempts = Math.max(4, this.accounts.length);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const acc = await this.acquire(120000, tried, preferredModel, strictPin);
      if (!acc) throw lastErr || new Error('all accounts busy (waited 120s)');
      tried.add(acc);
      try {
        await this.ensureAuth(acc);
        const out = await fn(acc);
        acc.ok = true; acc.authError = null; acc.requests++; acc.last_used = new Date().toISOString();
        return out;
      } catch (e) {
        acc.ok = false;
        lastErr = e;
        if (isAuthFailure(e.message)) {
          acc.authError = e.message;
          console.warn(`[pool] account ${acc.data.email || acc.data.id} auth failed (${e.message}), failing over...`);
          continue;
        }
        throw e;
      } finally { acc.busy = false; }
    }
    throw lastErr || new Error('no healthy account available');
  }

  async withScratch(fn, { preferredModel = '', strictPin = false } = {}) {
    const tried = new Set();
    let lastErr = null;
    const maxAttempts = Math.max(4, this.accounts.length);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const acc = await this.acquire(120000, tried, preferredModel, strictPin);
      if (!acc) throw lastErr || new Error('all accounts busy (waited 120s)');
      tried.add(acc);
      let scratch;
      try {
        await this.ensureAuth(acc);
        scratch = await acc.engine.createAgent('gb2a-' + Date.now().toString(36));
        const out = await fn(acc, scratch);
        acc.ok = true; acc.authError = null; acc.requests++; acc.last_used = new Date().toISOString();
        return out;
      } catch (e) {
        acc.ok = false;
        lastErr = e;
        if (isAuthFailure(e.message)) {
          acc.authError = e.message;
          console.warn(`[pool] account ${acc.data.email || acc.data.id} auth failed (${e.message}), failing over...`);
          continue;
        }
        throw e;
      } finally {
        acc.busy = false;
        if (scratch) acc.engine.deleteAgent(scratch.numericId).catch(() => {});
      }
    }
    throw lastErr || new Error('no healthy account available');
  }

  async withAccountByEmail(email, fn) {
    const want = String(email || '').toLowerCase();
    const t0 = Date.now();
    for (;;) {
      const acc = this.accounts.find(x => !x.busy && String(x.data.email || x.data.id).toLowerCase().includes(want));
      if (acc) {
        acc.busy = true;
        try {
          await this.ensureAuth(acc);
          const out = await fn(acc);
          acc.ok = true; acc.authError = null; acc.requests++; acc.last_used = new Date().toISOString();
          return out;
        } catch (e) { acc.ok = false; throw e; }
        finally { acc.busy = false; }
      }
      if (Date.now() - t0 >= 120000) throw new Error(`account matching "${email}" is busy or not found (waited 120s)`);
      await new Promise(r => setTimeout(r, 2000));
    }
  }

  async usage() {
    return Promise.all(this.accounts.map(async a => {
      const base = { email: a.data.email || a.data.id };
      try { return { ...base, ...(await a.engine.getUsage()) }; }
      catch (e) { return { ...base, error: e.message }; }
    }));
  }

  setDetectedModel(email, detectedModel, probeInfo = {}) {
    const acc = this.accounts.find(a => (a.data.email || a.data.id) === email);
    if (!acc) return;
    acc.data.detected_model = detectedModel;
    acc.data.detected_at = new Date().toISOString();
    const pctMatch = String(detectedModel || '').match(/([0-9]+(?:\.[0-9]+)?)%/);
    const conf = pctMatch ? Number(pctMatch[1]) : (probeInfo.confidence ?? null);
    if (Number.isFinite(conf)) acc.data.detected_confidence = conf;
    if (Number.isFinite(Number(probeInfo.latency_ms))) acc.data.detected_latency_ms = Number(probeInfo.latency_ms);
    try { fs.writeFileSync(acc.file, JSON.stringify(acc.data, null, 2), { mode: 0o600 }); } catch {}
    acc.lastProbe = {
      ...(acc.lastProbe || {}),
      ...probeInfo,
      confidence: acc.data.detected_confidence ?? null,
      detected_model: detectedModel,
      at: acc.data.detected_at,
    };
  }

  poolMetrics() {
    const total = this.accounts.length;
    const usableList = this.accounts.filter(a => this.usable(a));
    const usable = usableList.length;
    const busy = this.accounts.filter(a => a.busy).length;
    const opusCount = usableList.filter(a => /opus/i.test(String(a.lastProbe?.detected_model || a.data.detected_model || ''))).length;
    const opus55Count = usableList.filter(a => /opus[\s._-]*(5[._-]5|4[._-]7|4[._-]6)/i.test(String(a.lastProbe?.detected_model || a.data.detected_model || ''))).length;
    const scaleTier = usable >= 15 ? 'large' : usable >= 5 ? 'medium' : 'small';
    const advice = scaleTier === 'small'
      ? `当前可用号 ${usable} 个（规模偏小）：Grok Bot 单号受沙盒并发槽位与周额度限制，建议个人高频至少准备 5–10 个号，公网/多人分发建议 15–30+ 个号，以便稳定命中并维持 Opus 5.5 原生路由。`
      : scaleTier === 'medium'
        ? `当前可用号 ${usable} 个（适合个人主力/轻度并发）：若计划开启公网分发或高并发 Opus 5.5 锁定，建议扩容至 15–30+ 个号以平滑周额度消耗。`
        : `当前可用号 ${usable} 个（号池充裕）：可稳定支撑多并发与公网分发，并优先将请求调度至高权重 Opus 5.5 账号。`;
    return { total, usable, busy, opusCount, opus55Count, scaleTier, advice };
  }

  status() {
    return this.accounts.map(a => ({
      email: a.data.email || a.data.id,
      membership: a.data.membership || '',
      source: a.data.source || 'grokbot',
      disabled: !!a.data.disabled,
      exp: a.data.access_exp,
      busy: a.busy,
      ok: a.ok,
      auth_error: a.authError || null,
      requests: a.requests,
      last_used: a.last_used,
      agent: a.engine.agentId || a.data.agent_id || a.data.session_id || null,
      last_probe: a.lastProbe || null,
    }));
  }
}
