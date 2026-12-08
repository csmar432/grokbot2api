// harvester.mjs — decrypt Grok Bot local credentials into accounts/*.json
// Supports both:
//   - macOS: Keychain ("Grok Bot Safe Storage") + PBKDF2-SHA1(1003, "saltysalt") + AES-128-CBC ("v10", IV = 16 spaces)
//   - Windows: DPAPI (via PowerShell) + AES-256-GCM ("v10" Chromium scheme)
// Usage: node src/harvester.mjs [--appdata <path>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

function defaultAppDataDir() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Grok Bot');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Grok Bot');
  }
  return path.join(os.homedir(), '.config', 'Grok Bot');
}

const appData = process.argv.includes('--appdata')
  ? process.argv[process.argv.indexOf('--appdata') + 1]
  : defaultAppDataDir();
const DATA_ROOT = process.env.GROKBOT_DATA_DIR || path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outDir = path.join(DATA_ROOT, 'accounts');

function createDecryptor() {
  if (process.platform === 'darwin') {
    let password = '';
    for (const service of ['Grok Bot Safe Storage', 'Grok Bot']) {
      try {
        password = execFileSync('/usr/bin/security', ['find-generic-password', '-s', service, '-w'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        if (password) break;
      } catch {}
    }
    if (!password) {
      throw new Error(
        '钥匙串里没有找到 "Grok Bot Safe Storage" 口令。请确认已安装 Grok Bot 并至少登录过一次，且在系统弹窗时点击「允许 / 始终允许」。',
      );
    }
    const key = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), Buffer.from('saltysalt', 'utf8'), 1003, 16, 'sha1');
    const iv = Buffer.alloc(16, 0x20);
    console.log(`macOS safeStorage key derived (${key.toString('hex').slice(0, 8)}...)`);

    return function decryptMac(b64) {
      if (typeof b64 !== 'string') throw new Error('encrypted field is not a string');
      if (b64.startsWith('plaintext:v1:')) return b64.slice('plaintext:v1:'.length);
      const raw = Buffer.from(b64.trim(), 'base64');
      if (raw.subarray(0, 3).toString('utf8') === 'v10') {
        const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
        return Buffer.concat([d.update(raw.subarray(3)), d.final()]).toString('utf8');
      }
      throw new Error('unknown macOS blob prefix: ' + raw.subarray(0, 4).toString('hex'));
    };
  }

  if (process.platform === 'win32') {
    const localState = JSON.parse(fs.readFileSync(path.join(appData, 'Local State'), 'utf8'));
    const encKey = Buffer.from(localState.os_crypt.encrypted_key, 'base64');
    const dpapiBlob = encKey.subarray(0, 5).toString('utf8') === 'DPAPI' ? encKey.subarray(5) : encKey;
    const masterKey = Buffer.from(
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String('${dpapiBlob.toString('base64')}'); $k=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'); [Convert]::ToBase64String($k)`,
        ],
        { encoding: 'utf8' },
      ).trim(),
      'base64',
    );
    if (masterKey.length !== 32) throw new Error(`master key length ${masterKey.length} != 32`);
    console.log(`Windows DPAPI master key: ${masterKey.toString('hex').slice(0, 12)}...`);

    return function decryptWin(b64) {
      if (typeof b64 !== 'string') throw new Error('encrypted field is not a string');
      if (b64.startsWith('plaintext:v1:')) return b64.slice('plaintext:v1:'.length);
      const raw = Buffer.from(b64.trim(), 'base64');
      if (raw.subarray(0, 3).toString('utf8') === 'v10') {
        const iv = raw.subarray(3, 15);
        const tag = raw.subarray(raw.length - 16);
        const data = raw.subarray(15, raw.length - 16);
        const d = crypto.createDecipheriv('aes-256-gcm', masterKey, iv);
        d.setAuthTag(tag);
        return Buffer.concat([d.update(data), d.final()]).toString('utf8');
      }
      throw new Error('unknown Windows blob prefix: ' + raw.subarray(0, 4).toString('hex'));
    };
  }

  throw new Error(`Unsupported platform: ${process.platform}`);
}

const decryptBlob = createDecryptor();

const secretsPath = path.join(appData, 'sand-secrets.json');
if (!fs.existsSync(secretsPath)) {
  throw new Error(`未找到 ${secretsPath}。请先安装并登录一次 Grok Bot 桌面客户端。`);
}

const secrets = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
const machineId = decryptBlob(secrets['cursor-machine-id']);
const accountsIdx =
  typeof secrets['cursor-accounts'] === 'string'
    ? JSON.parse(secrets['cursor-accounts'])
    : secrets['cursor-accounts'] || {};
fs.mkdirSync(outDir, { recursive: true });

const jwtPayload = (jwt) => {
  const seg = String(jwt || '').split('.')[1] || '';
  return JSON.parse(Buffer.from(seg, 'base64url').toString('utf8'));
};

let n = 0;
for (const [id, blobs] of Object.entries(accountsIdx.accounts || {})) {
  try {
    const access = decryptBlob(blobs['cursor-access-token']);
    const refresh = decryptBlob(blobs['cursor-refresh-token']);
    let profile = {};
    try {
      profile = JSON.parse(decryptBlob(blobs['cursor-account-profile']));
    } catch {}
    const payload = jwtPayload(access);
    const account = {
      id,
      machine_id: machineId,
      active: accountsIdx.active === id,
      email: profile.email || payload.email || '',
      sub: payload.sub || '',
      access_token: access,
      refresh_token: refresh,
      access_exp: Number.isFinite(Number(payload.exp)) && Number(payload.exp) > 0
        ? new Date(Number(payload.exp) * 1000).toISOString()
        : new Date(Date.now() + 30 * 86400e3).toISOString(),
    };
    const file = path.join(outDir, `${(account.email || id).replace(/[^a-z0-9@._-]/gi, '_')}.json`);
    try {
      const prev = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (prev.session_id) account.session_id = prev.session_id;
    } catch {}
    fs.writeFileSync(file, JSON.stringify(account, null, 2), { mode: 0o600 });
    console.log(`✔ ${account.email || id}  access_exp=${account.access_exp}  -> ${path.basename(file)}`);
    n++;
  } catch (err) {
    console.warn(`⚠ 跳过无法解密的账号槽 ${id.slice(0, 12)}...: ${err.message}`);
  }
}
console.log(`\n${n} account(s) harvested into ${outDir} (machine_id=${machineId})`);
