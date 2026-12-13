'use strict';
/**
 * 平台适配器与签到引擎
 * - 内置平台：trae / workbuddy / codebuddy
 * - 通用平台：custom（任意平台，自行填写接口信息）
 *
 * 说明：各平台的签到接口可能随官方更新而变化。内置适配器均支持通过
 * “签到接口地址”字段覆盖默认值；也可直接使用“自定义平台”接入任意平台。
 */
const { db, notify, getNow } = require('./db');
const config = require('./config');
const { addDays } = require('./security');
const crypto = require('node:crypto');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

// ---------- Trae OAuth 自动续期常量与工具 ----------
const TRAE_AUTH_HOST = 'https://api.trae.cn';
const TRAE_WEB_HOST = 'https://www.trae.cn';
const TRAE_CLIENT_ID = 'ono9krqynydwx5';        // Trae CN IDE 客户端
const TRAE_SOLO_CLIENT_ID = 'en1oxy7wnw8j9n';   // TRAE SOLO CN 客户端
const TRAE_IDE_VERSION = '3.3.65';
const TRAE_PLUGIN_VERSION = '2.3.24254';
const TRAE_BRAND = 'ASUS TUF Gaming A15 FA507RM_FA507RM';
const TRAE_DEVICE_EXCHANGE_PATH = '/trae/api/v3/oauth/ExchangeToken';
const TRAE_CLOUDIDE_EXCHANGE_PATH = '/cloudide/api/v3/trae/oauth/ExchangeToken';

function safeParseJSON(s) {
  if (s && typeof s === 'object') return s;
  try { const v = JSON.parse(String(s ?? '')); return v && typeof v === 'object' ? v : {}; }
  catch { return {}; }
}
// 解析 Trae 返回的到期时间：秒 / 毫秒 / ISO 字符串，返回毫秒时间戳，0 表示无
function traeWhenOf(v) {
  if (v === undefined || v === null || v === '') return 0;
  if (typeof v === 'string' && !/^\d+$/.test(v.trim())) {
    const t = Date.parse(v);
    return isNaN(t) ? 0 : t;
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e11 ? n * 1000 : n;
}
// 从 JWT 载荷取 exp（毫秒）
function jwtExp(token) {
  try {
    const p = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString());
    return traeWhenOf(p && p.exp);
  } catch { return 0; }
}
// 腾讯 copilot（WorkBuddy / CodeBuddy）用 refresh_token 换新 access_token + refresh_token
async function tencentRefreshToken(refreshTokenStr) {
  const url = 'https://copilot.tencent.com/v2/plugin/auth/token/refresh';
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Refresh-Token': refreshTokenStr,
      'X-Auth-Refresh-Source': 'plugin',
      'User-Agent': UA
    },
    body: '{}',
    signal: AbortSignal.timeout(15000)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* ignore */ }
  if (res.status !== 200 || !json || json.code !== 0) {
    const msg = json && (json.message || json.msg) ? (json.message || json.msg) : `HTTP ${res.status}`;
    throw new Error(`refresh_token 刷新失败：${msg}`);
  }
  const data = json.data || {};
  const accessToken = data.accessToken || data.access_token || '';
  const newRefreshToken = data.refreshToken || data.refresh_token || refreshTokenStr;
  if (!accessToken) throw new Error('refresh 响应中未返回 accessToken');
  return { access_token: accessToken, refresh_token: newRefreshToken };
}
// AiPy Pro（Trustoken 账号）用 refresh_token 换新 access_token + refresh_token
async function aipyRefreshToken(refreshTokenStr) {
  const res = await fetch('https://www.trustoken.cn/api/oauth/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json',
      'User-Agent': UA
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshTokenStr,
      client_id: 'aipy-pro'
    }).toString(),
    signal: AbortSignal.timeout(15000)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* ignore */ }
  const accessToken = json && (json.access_token || json.data?.access_token);
  if (res.status !== 200 || !accessToken) {
    const msg = json && (json.message || json.msg || json.error_description || json.error);
    throw new Error(`refresh_token 刷新失败：${msg || `HTTP ${res.status}`}`);
  }
  const expiresIn = Number(json.expires_in || json.data?.expires_in) || 0;
  return {
    access_token: accessToken,
    refresh_token: json.refresh_token || json.data?.refresh_token || refreshTokenStr,
    token_expires_at: expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null
  };
}

// ---------- 加速乐（Jiasule）人机校验 ----------
// 部分平台（AiPy Pro）的签到接口被人机校验（WAF）保护，会返回 HTTP 521 的挑战页。
// 按 host 缓存校验 cookie，命中挑战时离线求解后重放原请求：
//   第 1 轮：纯字符串/算术拼接，直接求值得到 __jsl_clearance_s；
//   第 2 轮：混淆脚本末尾 go({bts,chars,ct,ha,tn,vt})，用对应哈希算法暴力匹配 2 个字符。
// 只做离线计算，不执行远程脚本。
const wafJars = new Map(); // host -> { cookies: Map, clearanceExpiresAt: number }

function wafJar(host) {
  let jar = wafJars.get(host);
  if (!jar) {
    jar = { cookies: new Map(), clearanceExpiresAt: 0 };
    wafJars.set(host, jar);
  }
  return jar;
}
function wafSetCookieLine(jar, line) {
  const parts = String(line).split(';');
  const first = parts.shift();
  const i = first.indexOf('=');
  if (i <= 0) return;
  const name = first.slice(0, i).trim();
  jar.cookies.set(name, first.slice(i + 1).trim());
  if (name === '__jsl_clearance_s') {
    let ttl = 0;
    for (const p of parts) {
      const eq = p.indexOf('=');
      if (eq < 0) continue;
      const key = p.slice(0, eq).trim().toLowerCase();
      const val = p.slice(eq + 1).trim();
      if (key === 'max-age' && /^\d+$/.test(val)) ttl = Number(val);
      else if (key === 'expires') {
        const t = Date.parse(val);
        if (!isNaN(t)) ttl = Math.round((t - Date.now()) / 1000);
      }
    }
    if (ttl > 0) jar.clearanceExpiresAt = Date.now() + ttl * 1000;
  }
}
function wafStoreResponseCookies(jar, res) {
  const list = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean);
  for (const line of list) {
    // 合并的 Set-Cookie 可能含多个（按 ", name=" 拆分）
    for (const one of String(line).split(/,(?=\s*[^;,=\s]+=)/)) wafSetCookieLine(jar, one);
  }
}
function wafCookieHeader(jar) {
  const out = [];
  const expired = jar.clearanceExpiresAt > 0 && jar.clearanceExpiresAt < Date.now();
  for (const [name, value] of jar.cookies) {
    if (name === '__jsl_clearance_s' && expired) continue;
    out.push(`${name}=${value}`);
  }
  return out.join('; ');
}
function isWafChallenge(body) {
  return typeof body === 'string' && body.length < 200000 &&
    /<script[\s>]/i.test(body) && /__jsl_clearance_s|document\.cookie/.test(body);
}
// 第 1 轮：document.cookie=('_')+... 纯算术表达式，白名单校验后求值
function solveJslArithmetic(script) {
  const m = script.match(/document\.cookie\s*=\s*([\s\S]*?);\s*location\.href/);
  if (!m) return null;
  const expr = m[1];
  const bare = expr.replace(/'[^']*'/g, '')
    .replace(/\btrue\b/g, '1').replace(/\bfalse\b/g, '0')
    .replace(/\bnull\b/g, '0').replace(/\bundefined\b/g, '0');
  if (!/^[0-9+\-~!^&()[\]{}|.<>/*\s]+$/.test(bare)) return null;
  let value;
  try { value = String(Function('"use strict";return (' + expr + ')')()); } catch (e) { return null; }
  const first = value.split(';')[0];
  const eq = first.indexOf('=');
  if (eq <= 0) return null;
  let ttl = 3600;
  const mm = value.match(/max-age\s*=\s*(\d+)/i);
  if (mm) ttl = Number(mm[1]);
  return { name: first.slice(0, eq).trim(), value: first.slice(eq + 1).trim(), ttl };
}
// 从脚本末尾取出 go({...}) 的参数（括号配对截取，避免贪婪匹配）
function extractJslGoArgs(script) {
  const start = script.lastIndexOf('go(');
  if (start < 0) return null;
  let depth = 0, inStr = false, quote = '', i = start + 3;
  for (; i < script.length; i++) {
    const ch = script[i];
    if (inStr) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'") { inStr = true; quote = ch; continue; }
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') {
      if (depth === 0) break;
      depth--;
    }
  }
  try { return JSON.parse(script.slice(start + 3, i).trim()); } catch (e) { return null; }
}
// 第 2 轮：枚举 2 个字符，使 hash(bts[0]+c1+c2+bts[1]) === ct
function solveJslHash(args) {
  if (!args || !Array.isArray(args.bts) || args.bts.length < 2 ||
      typeof args.chars !== 'string' || !args.ct) return null;
  const algo = /sha1/i.test(args.ha) ? 'sha1' : /sha256/i.test(args.ha) ? 'sha256' : 'md5';
  const chars = args.chars;
  for (let i = 0; i < chars.length; i++) {
    for (let j = 0; j < chars.length; j++) {
      const v = args.bts[0] + chars[i] + chars[j] + args.bts[1];
      if (crypto.createHash(algo).update(v).digest('hex') === String(args.ct)) {
        const ttl = Number(args.vt) || 3600;
        return { name: args.tn || '__jsl_clearance_s', value: v, ttl };
      }
    }
  }
  return null;
}
function solveWafChallenge(body) {
  const m = String(body).match(/<script[^>]*>([\s\S]*?)<\/script>/i);
  const script = m ? m[1] : String(body);
  if (/location\.href\s*=\s*location\.pathname/.test(script) && /document\.cookie\s*=/.test(script)) {
    return solveJslArithmetic(script);
  }
  return solveJslHash(extractJslGoArgs(script));
}
// 带人机校验处理的 fetch：命中挑战时离线求解并重放，返回 { status, body }
async function wafFetch(url, options = {}) {
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new Error('人机校验仅支持 https 接口');
  const jar = wafJar(u.host);
  const method = (options.method || 'GET').toUpperCase();
  const timeout = options.timeout || 20000;
  for (let round = 0; round < 6; round++) {
    const headers = { ...(options.headers || {}) };
    const extra = wafCookieHeader(jar);
    if (extra) headers['Cookie'] = headers['Cookie'] ? `${headers['Cookie']}; ${extra}` : extra;
    const res = await fetch(url, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : options.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout)
    });
    wafStoreResponseCookies(jar, res);
    const body = await res.text();
    if (res.status !== 521 && !isWafChallenge(body)) return { status: res.status, body };
    const solved = solveWafChallenge(body);
    if (!solved || !solved.value) return { status: res.status, body };
    jar.cookies.set(solved.name, solved.value);
    jar.clearanceExpiresAt = Date.now() + (solved.ttl || 3600) * 1000;
  }
  throw new Error('人机校验求解超过最大轮数');
}
// 统一请求出口：adapter.waf 为真时走人机校验流程
async function httpRequest(req, timeout, waf) {
  if (waf) return wafFetch(req.url, { method: req.method, headers: req.headers, body: req.body, timeout });
  const res = await fetch(req.url, {
    method: req.method,
    headers: req.headers,
    body: req.body,
    redirect: 'follow',
    signal: AbortSignal.timeout(timeout)
  });
  return { status: res.status, body: await res.text() };
}

// 生成 Trae 设备：16 位数字 device_id、32 位 hex machine_id、ECDSA P-256 密钥对
function traeGenDevice() {
  const deviceId = Array.from({ length: 16 }, (_, i) =>
    (i === 0 ? crypto.randomInt(1, 10) : crypto.randomInt(0, 10))).join('');
  const machineId = crypto.randomBytes(16).toString('hex');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    device_id: deviceId,
    machine_id: machineId,
    device_public_key: publicKey.export({ type: 'spki', format: 'pem' }),
    device_private_key: privateKey.export({ type: 'pkcs8', format: 'pem' })
  };
}
// 构造 Trae 扫码授权 URL（回调必须是 127.0.0.1，服务器部署走“粘贴回调链接”兜底）
function traeOAuthUrl(device, callbackUrl) {
  const p = new URLSearchParams({
    login_version: '1',
    auth_from: 'solo',
    login_channel: 'native_ide',
    plugin_version: TRAE_PLUGIN_VERSION,
    auth_type: 'local',
    client_id: TRAE_CLIENT_ID,
    redirect: '0',
    login_trace_id: crypto.randomUUID(),
    auth_callback_url: callbackUrl,
    machine_id: device.machine_id,
    device_id: device.device_id,
    x_device_id: device.device_id,
    x_machine_id: device.machine_id,
    x_device_brand: TRAE_BRAND,
    x_device_type: 'windows',
    x_os_version: 'Windows 10 Pro',
    x_env: '',
    x_app_version: TRAE_IDE_VERSION,
    x_app_type: 'stable',
    hide_saas_login: 'false'
  });
  return `${TRAE_WEB_HOST}/authorization?${p.toString()}`;
}
// 解析 Trae 回调链接中的 userJwt / userInfo
function traeParseCallback(callbackUrl) {
  const u = new URL(callbackUrl);
  const q = u.searchParams;
  const jwt = safeParseJSON(q.get('userJwt'));
  const info = safeParseJSON(q.get('userInfo'));
  const token = jwt.Token || jwt.token || '';
  const refreshToken = jwt.RefreshToken || jwt.refreshToken || q.get('refreshToken') || '';
  const expiresAt = traeWhenOf(jwt.TokenExpireAt || jwt.tokenExpireAt);
  const uid = String(info.UserID || info.userId || q.get('userId') || '');
  const name = String(info.ScreenName || info.screenName || '');
  if (!token) throw new Error('回调链接中未找到 Token，请确认已在 Trae 完成登录');
  if (!refreshToken) throw new Error('回调链接中未找到 Refresh Token，无法启用自动续期');
  return { token, refreshToken, expiresAt, uid, name };
}
// 设备绑定 ExchangeToken（主）：用 refresh_token 换新 Token，不消耗 refresh_token；
// 失败时回退到 /cloudide/... ExchangeToken（会轮换 refresh_token）
async function traeExchangeToken(refreshToken, device, currentToken) {
  const clients = [
    { clientId: TRAE_SOLO_CLIENT_ID, platform: 'SOLO_PC', version: '0.1.64' },
    { clientId: TRAE_CLIENT_ID, platform: 'IDE_PC', version: '3.3.99' }
  ];
  let lastErr = null;
  for (const as of clients) {
    try {
      const ts = Math.floor(Date.now() / 1000);
      const nonce = crypto.randomBytes(16).toString('hex');
      const signText = ['POST', TRAE_DEVICE_EXCHANGE_PATH, as.clientId, refreshToken, String(ts), nonce].join('\n');
      const priv = crypto.createPrivateKey(device.device_private_key);
      const signature = crypto.sign('sha256', Buffer.from(signText), priv).toString('base64');
      const body = {
        ClientID: as.clientId,
        ClientSecret: '',
        RefreshToken: refreshToken,
        DeviceInfo: {
          DeviceID: device.device_id,
          MachineID: device.machine_id,
          PlatformCode: as.platform,
          DeviceType: 'PC',
          DeviceName: '',
          DeviceModel: '',
          ClientVersion: as.version,
          DevicePublicKey: device.device_public_key,
          DeviceBrand: TRAE_BRAND,
          DeviceCPU: 'AMD',
          OSInfo: 'Windows',
          OSVersion: '10.0.22631'
        },
        DeviceProof: { Signature: signature, Timestamp: ts, Nonce: nonce },
        IDEVersion: as.version
      };
      const headers = { 'Content-Type': 'application/json' };
      if (currentToken) headers['Authorization'] = `Cloud-IDE-JWT ${currentToken}`;
      const res = await fetch(TRAE_AUTH_HOST + TRAE_DEVICE_EXCHANGE_PATH, {
        method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(20000)
      });
      const text = await res.text();
      const r = (safeParseJSON(text).Result) || safeParseJSON(text).result || {};
      const token = r.Token || r.token || '';
      if (res.ok && token) {
        return {
          token,
          refreshToken: r.RefreshToken || r.refreshToken || refreshToken,
          expiresAt: traeWhenOf(r.TokenExpireAt || r.tokenExpireAt) || jwtExp(token)
        };
      }
      lastErr = new Error(`设备绑定续期失败(${as.platform})：HTTP ${res.status} ${text.slice(0, 200)}`);
    } catch (e) { lastErr = e; }
  }
  // 回退：cloudide ExchangeToken
  try {
    const res = await fetch(TRAE_AUTH_HOST + TRAE_CLOUDIDE_EXCHANGE_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ClientID: TRAE_CLIENT_ID, RefreshToken: refreshToken, ClientSecret: '-', UserID: '' }),
      signal: AbortSignal.timeout(20000)
    });
    const text = await res.text();
    const r = (safeParseJSON(text).Result) || safeParseJSON(text).result || {};
    const token = r.Token || r.token || '';
    if (res.ok && token) {
      return {
        token,
        refreshToken: r.RefreshToken || r.refreshToken || refreshToken,
        expiresAt: traeWhenOf(r.TokenExpireAt || r.tokenExpireAt) || jwtExp(token)
      };
    }
    const msg = text.slice(0, 200);
    if ([400, 401, 403].includes(res.status) || /refresh|expired|invalid|not matched|revoked|unauthori/i.test(msg)) {
      throw new Error('Refresh Token 已失效，请重新扫码授权');
    }
    throw new Error(`回退续期失败：HTTP ${res.status} ${msg}`);
  } catch (e) {
    throw lastErr || e;
  }
}


// ---------- 积分识别 ----------
/** 常见积分字段名（小写匹配） */
const POINT_KEYS = [
  'points', 'point', 'credit', 'credits', 'score', 'integral', 'integrals',
  'reward', 'rewards', 'coin', 'coins', 'balance', 'total_points', 'earned',
  '积分', '奖励'
];

function toNumber(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v * 100) / 100;
  if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) {
    return Math.round(Number(v) * 100) / 100;
  }
  return null;
}

/** 按点分路径取值，如 data.points / result.reward.points */
function lookupPath(obj, path) {
  return String(path).split('.').reduce((cur, key) => (cur == null ? undefined : cur[key]), obj);
}

/** 在 JSON 中递归查找积分字段；优先常见字段名，最多 5 层 */
function findPoints(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return null;
  for (const key of Object.keys(obj)) {
    if (!POINT_KEYS.includes(key.toLowerCase())) continue;
    const direct = toNumber(obj[key]);
    if (direct !== null) return direct;
    if (obj[key] && typeof obj[key] === 'object') {
      const nested = findPoints(obj[key], depth + 1);
      if (nested !== null) return nested;
    }
  }
  for (const key of Object.keys(obj)) {
    const child = obj[key];
    if (child && typeof child === 'object') {
      const found = findPoints(child, depth + 1);
      if (found !== null) return found;
    }
  }
  return null;
}

/** 提取积分：优先自定义路径，其次自动识别；识别不到返回 null */
function extractPoints(json, cred) {
  if (!json) return null;
  if (cred && cred.points_path) {
    const v = toNumber(lookupPath(json, cred.points_path));
    if (v !== null) return v;
  }
  return findPoints(json);
}

function withPoints(baseMessage, points) {
  return points === null || points === 0 ? baseMessage : `${baseMessage}，获得 ${points} 积分`;
}

/** 生成 UUID（用于 ZCode x-request-id） */
function generateUUID() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}

/** 解析适配器返回的响应体，尽量兼容常见 JSON 返回结构 */
function parseCommonBody(status, body) {
  if (status === 401 || status === 403) {
    return { success: false, authExpired: true, message: `授权已失效(HTTP ${status})，请重新登录授权` };
  }
  let json = null;
  try { json = JSON.parse(body); } catch (e) { /* 非 JSON */ }
  if (json && typeof json === 'object') {
    const code = json.code !== undefined ? json.code : json.errcode;
    const hasVerdict = code !== undefined || json.success !== undefined ||
                       json.status !== undefined || json.isSuccess !== undefined;
    // 有明确判定字段时按其结果；否则以 HTTP 状态码为准（避免 JSON 无 code 时被误判为失败）
    const ok = hasVerdict
      ? (code === 0 || code === '0' || code === 200 || code === '200' ||
         json.success === true || json.isSuccess === true ||
         json.status === 'success' || json.status === 'ok' ||
         json.status === 200 || json.status === '200')
      : (status >= 200 && status < 300);
    const msg = json.message || json.msg || (json.data && (json.data.message || json.data.msg)) || '';
    const points = ok ? extractPoints(json) : null;
    return {
      success: !!ok,
      points,
      message: msg ? withPoints(msg, points)
        : (ok ? withPoints('签到成功', points) : `签到失败：${JSON.stringify(json).slice(0, 200)}`)
    };
  }
  const ok = status >= 200 && status < 300;
  return { success: ok, points: null, message: ok ? '签到成功' : `签到失败：HTTP ${status}` };
}

/** 通用平台（custom）响应判定 */
function parseCustomBody(keyword, status, body, cred) {
  if (status === 401 || status === 403) {
    return { success: false, authExpired: true, message: `授权已失效(HTTP ${status})，请重新登录授权` };
  }
  const ok = status >= 200 && status < 300 && (!keyword || String(body).includes(keyword));
  let json = null;
  try { json = JSON.parse(body); } catch (e) { /* 非 JSON 响应 */ }
  const msg = (json && (json.message || json.msg)) || '';
  if (ok) {
    const points = extractPoints(json, cred);
    return { success: true, points, message: withPoints(msg ? `签到成功：${msg}` : '签到成功', points) };
  }
  return {
    success: false,
    message: `签到失败：HTTP ${status}${keyword && !msg ? ` 或未匹配关键字“${keyword}”` : ''}${msg ? `：${msg}` : ''}`
  };
}

// ---------- 内置平台注册表 ----------
const REGISTRY = {
  trae: {
    id: 'trae',
    name: 'Trae',
    desc: 'Trae AI IDE（字节跳动）',
    help: '推荐使用下方「OAuth 扫码授权（自动续期）」：系统生成 Trae 授权链接，扫码登录后把浏览器地址栏中无法打开的回调链接粘贴回来，系统自动保存 Token 与 Refresh Token，并在到期前自动续期，无需手动更新。也可手动填写 JWT Token（手动方式有效期约 12 小时，到期需重新获取）。',
    fields: [
      { key: 'token', label: 'JWT Token / 完整签到凭据 JSON', type: 'textarea', required: true, placeholder: '粘贴小助手复制的完整签到凭据 JSON（推荐，含设备 ID）；也可填写 JWT Token 并单独填写设备 ID' },
      { key: 'device_id', label: '设备 ID（可选）', type: 'text', required: false, placeholder: '设备 ID，部分接口可能需要' },
      { key: 'region', label: '用户区域（可选）', type: 'text', required: false, placeholder: '如 CN，部分接口可能需要' }
    ],
    // OAuth 扫码授权产生的字段（均可选，由前端自动填入隐藏域）
    oauthFields: [
      { key: 'refresh_token', required: false },
      { key: 'machine_id', required: false },
      { key: 'device_public_key', required: false },
      { key: 'device_private_key', required: false },
      { key: 'uid', required: false },
      { key: 'name', required: false },
      { key: 'token_expires_at', required: false }
    ],
    defaultUrl: 'https://api.trae.cn/trae/api/v2/ug/checkin_credits/claim',
    statusUrl: 'https://api.trae.cn/trae/api/v2/ug/checkin_credits/status',
    // 领取接口不返回积分，签到成功后需再查状态接口获取当日积分
    pointsFromStatus: true,
    // 小助手可将 Token 与签到必需的设备 ID 打包在同一个输入框中
    normalizeCredentials(cred) {
      const raw = String((cred && cred.token) || '').trim();
      if (raw.startsWith('{')) {
        try {
          const j = JSON.parse(raw);
          if (j.token) cred.token = String(j.token).trim();
          if (j.device_id) cred.device_id = String(j.device_id).trim();
        } catch (e) { /* 非有效 JSON 时按普通 Token 处理，后续会提示缺少设备 ID */ }
      }
      return cred;
    },
    buildRequest(cred) {
      if (!cred.device_id) {
        throw new Error('Trae 签到需要设备 ID，请粘贴小助手复制的完整签到凭据 JSON，或单独填写设备 ID');
      }
      const headers = { 'User-Agent': UA, 'Content-Type': 'application/json', 'Origin': 'https://www.trae.cn', 'Referer': 'https://www.trae.cn/' };
      if (cred.token) headers['Authorization'] = `Cloud-IDE-JWT ${cred.token}`;
      if (cred.device_id) headers['x-device-id'] = cred.device_id;
      if (cred.machine_id) headers['x-machine-id'] = cred.machine_id;
      if (cred.uid) headers['x-uid'] = cred.uid;
      if (cred.region) headers['X-User-Region'] = cred.region;
      return { url: this.defaultUrl, method: 'POST', headers, body: '{"req_source":1}' };
    },
    buildStatusRequest(cred) {
      const headers = { 'User-Agent': UA, 'Content-Type': 'application/json', 'Origin': 'https://www.trae.cn', 'Referer': 'https://www.trae.cn/' };
      if (cred.token) headers['Authorization'] = `Cloud-IDE-JWT ${cred.token}`;
      if (cred.device_id) headers['x-device-id'] = cred.device_id;
      if (cred.machine_id) headers['x-machine-id'] = cred.machine_id;
      if (cred.uid) headers['x-uid'] = cred.uid;
      if (cred.region) headers['X-User-Region'] = cred.region;
      return { url: this.statusUrl, method: 'POST', headers, body: '{"req_source":1}' };
    },
    // ---------- OAuth 自动续期 ----------
    // 生成设备并构造扫码授权 URL（callback 仅用于展示，实际走粘贴兜底）
    getOAuthAuthUrl(device, callbackUrl) {
      return traeOAuthUrl(device, callbackUrl);
    },
    // 解析用户粘贴的回调链接，返回 token/refreshToken/expiresAt/uid/name
    parseOAuthCallback(callbackUrl) {
      return traeParseCallback(callbackUrl);
    },
    // 用 refresh_token 换新 token；返回需写回 credentials 的字段
    async refreshToken(cred) {
      if (!cred.refresh_token || !cred.device_private_key) {
        throw new Error('缺少 Refresh Token 或设备密钥，无法自动续期');
      }
      const device = {
        device_id: cred.device_id,
        machine_id: cred.machine_id,
        device_public_key: cred.device_public_key,
        device_private_key: cred.device_private_key
      };
      const r = await traeExchangeToken(cred.refresh_token, device, cred.token);
      const out = {
        token: r.token,
        refresh_token: r.refreshToken,
        device_id: device.device_id,
        machine_id: device.machine_id,
        device_public_key: device.device_public_key,
        device_private_key: device.device_private_key
      };
      if (cred.uid) out.uid = cred.uid;
      if (cred.name) out.name = cred.name;
      if (cred.region) out.region = cred.region;
      if (r.expiresAt) out.token_expires_at = new Date(r.expiresAt).toISOString();
      return out;
    },
    parseResponse: (status, body) => {
      if (status === 401 || status === 403) {
        return { success: false, authExpired: true, message: `授权已失效(HTTP ${status})，请重新登录授权` };
      }
      let json = null;
      try { json = JSON.parse(body); } catch (e) { /* 非 JSON */ }
      if (json && typeof json === 'object') {
        const code = json.code;
        // 官方错误码：1001 认证错误 / 1002 鉴权失败 / 4010 风险账号自动登出，均需重新登录
        if (['1001', '1002', '4010'].includes(String(code))) {
          const reason = String(code) === '4010' ? '账号被判定风险已自动登出' : '登录凭证已失效';
          return { success: false, authExpired: true, message: `Trae ${reason}（code=${code}），请重新扫码授权` };
        }
        const checkedIn = json.checked_in === true || json.checked_in === 'true';
        // 仅取基础积分 credits；extra_credits 为抽奖/活动展示值，非实际到账积分
        const credits = toNumber(json.credits) || toNumber(json.data?.credits) || 0;
        if (code === 0 || checkedIn) {
          return { success: true, points: credits, message: withPoints('签到成功', credits) };
        }
        if (code === 9004) {
          return { success: false, message: json.message || json.msg || '签到参数错误(code=9004)，请检查设备 ID' };
        }
        if (code === 9095) {
          // 9095 可能只是本设备其它账号已签到，必须用状态接口核验当前账号
          return { success: true, alreadyCheckedIn: true, message: '领取接口返回本设备已签到' };
        }
        const msg = json.message || json.msg || '';
        return { success: false, message: msg || `签到失败(code=${code})` };
      }
      return { success: false, message: `签到失败：HTTP ${status}` };
    },
    parseStatusResponse: (status, body) => {
      if (status !== 200) return { checked: null, error: `HTTP ${status}` };
      let json = null;
      try { json = JSON.parse(body); } catch (e) { return { checked: null, error: '非 JSON 响应' }; }
      if (['1001', '1002', '4010'].includes(String(json.code))) {
        return { checked: null, error: `Trae 登录凭证已失效（code=${json.code}），请重新扫码授权`, authExpired: true };
      }
      const checked = json.checked_in === true || json.checked_in === 'true';
      return {
        checked,
        credits: toNumber(json.credits) || 0,
        extraCredits: toNumber(json.extra_credits) || 0,
        enable: json.enable === true,
        raw: json
      };
    }
  },

  workbuddy: {
    id: 'workbuddy',
    name: 'WorkBuddy',
    desc: '腾讯 WorkBuddy AI 编程助手（桌面端）',
    help: '获取 Access Token（WorkBuddy 5.9.3 / Electron 37 实测，唯一可用方式）：WorkBuddy 是 Electron 应用，Token 只存在内存中，需通过调试端口读取。①完全退出 WorkBuddy：托盘退出并在任务管理器结束所有 WorkBuddy 进程（单实例运行会忽略新参数）；②命令行启动（Win+R 或 PowerShell）："D:\\WorkBuddy\\WorkBuddy.exe" --remote-debugging-port=9223（路径按实际安装位置）；③浏览器打开 http://127.0.0.1:9223/json/list，返回含 "title": "WorkBuddy" 的 JSON 即成功（直接打开 http://127.0.0.1:9223 空白/404 属正常）；④从该 JSON 复制 devtoolsFrontendUrl 打开调试界面，切到 Console，执行 await wb.account.token()，返回的 eyJ 开头 JWT 即 Access Token，复制填入；⑤用户 ID 可留空（系统自动解析），或填 JWT 第二段解码的 sub（UUID）。Token 为 Keycloak JWT，有效期约 28 天；系统内账号授权保持 7 天，到期前重新获取。桥接不提供 Refresh Token，不支持自动续期，保持手动模式即可。',
    fields: [
      { key: 'access_token', label: 'Access Token', type: 'password', required: true, placeholder: 'DevTools Console 执行 await wb.account.token() 得到的 JWT' },
      { key: 'uid', label: '用户 ID（可选）', type: 'text', required: false, placeholder: 'JWT 载荷中的 sub 字段（UUID），一般可留空' },
      { key: 'domain', label: '域名（可选）', type: 'select', required: false, options: ['https://www.workbuddy.cn', 'https://www.codebuddy.cn'], placeholder: '默认 https://www.workbuddy.cn' }
    ],
    defaultUrl: 'https://www.workbuddy.cn/v2/billing/meter/daily-checkin',
    statusUrl: 'https://www.workbuddy.cn/v2/billing/meter/checkin-activity-status',
    domains: ['https://www.workbuddy.cn', 'https://www.codebuddy.cn'],
    buildRequest(cred) {
      const domain = cred.domain || this.domains[0];
      const headers = {
        'User-Agent': UA,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-Domain': domain.replace('https://', '')
      };
      if (cred.access_token) headers['Authorization'] = `Bearer ${cred.access_token}`;
      if (cred.uid) headers['X-User-Id'] = cred.uid;
      return {
        url: domain + '/v2/billing/meter/daily-checkin',
        method: 'POST',
        headers,
        body: '{}'
      };
    },
    buildStatusRequest(cred) {
      const domain = cred.domain || this.domains[0];
      const headers = {
        'User-Agent': UA,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-Domain': domain.replace('https://', '')
      };
      if (cred.access_token) headers['Authorization'] = `Bearer ${cred.access_token}`;
      if (cred.uid) headers['X-User-Id'] = cred.uid;
      return {
        url: domain + '/v2/billing/meter/checkin-activity-status',
        method: 'POST',
        headers,
        body: '{}'
      };
    },
    parseResponse: (status, body) => {
      if (status === 401 || status === 403) {
        return { success: false, authExpired: true, message: `授权已失效(HTTP ${status})，请重新登录授权` };
      }
      let json = null;
      try { json = JSON.parse(body); } catch (e) { /* 非 JSON */ }
      if (json && typeof json === 'object') {
        const code = json.code;
        const msg = json.message || json.msg || '';
        const data = json.data || {};
        const credit = toNumber(data.credit) || toNumber(data.todayCredit) || toNumber(data.today_credit) || 0;
        
        if (code === 0 || code === 10001 || msg.includes('已签到')) {
          return { success: true, points: credit, message: withPoints('签到成功', credit) };
        }
        if (code === 41000) {
          return { success: false, message: '签到活动未开始或已结束' };
        }
        return { success: false, message: msg || `签到失败(code=${code})` };
      }
      return { success: false, message: `签到失败：HTTP ${status}` };
    },
    parseStatusResponse: (status, body) => {
      if (status !== 200) return { checked: null, error: `HTTP ${status}` };
      let json = null;
      try { json = JSON.parse(body); } catch (e) { return { checked: null, error: '非 JSON 响应' }; }
      const data = json.data || json;
      const checked = data.todayCheckedIn === true || data.today_checked_in === true;
      return {
        checked,
        todayCredit: toNumber(data.todayCredit) || toNumber(data.today_credit) || 0,
        raw: data
      };
    }
  },

  codebuddy: {
    id: 'codebuddy',
    name: 'CodeBuddy',
    desc: '腾讯云 CodeBuddy AI 编程助手',
    help: '获取 Access Token：①网页版（最简单）：浏览器打开 www.codebuddy.cn 并登录 → F12 开发者工具 → Network（网络）面板 → 过滤 /v2/ → 按 F5 刷新或进入积分/签到页面 → 点击任意 www.codebuddy.cn/v2 请求 → Headers → Request Headers → 复制 Authorization: Bearer 后面的整串。②桌面客户端：完全退出 CodeBuddy 后，带调试端口启动（Windows："C:\\Program Files\\CodeBuddy\\CodeBuddy.exe" --remote-debugging-port=9224；macOS：/Applications/CodeBuddy.app/Contents/MacOS/CodeBuddy --remote-debugging-port=9224），浏览器打开 http://127.0.0.1:9224 开启 Network 监听并操作客户端，从 /v2 请求中复制 Authorization。Token 有效期约 28 天；用户 ID（可选）为 JWT 载荷中的 sub 字段。\n\n【自动续期】如需开启自动续期，请同时填入 Refresh Token：在 CodeBuddy 本地登录态文件中查找 refreshToken 字段（%APPDATA%/codebuddy 或应用数据目录下的 .info/.json 文件），复制 refreshToken 值填入。填入后可勾选「自动续期」，系统会在 Token 到期前自动刷新。',
    fields: [
      { key: 'access_token', label: 'Access Token', type: 'password', required: true, placeholder: '从 CodeBuddy 获取的 accessToken（Bearer Token）' },
      { key: 'refresh_token', label: 'Refresh Token（可选，填后可自动续期）', type: 'password', required: false, placeholder: '从 CodeBuddy 本地登录态文件获取的 refreshToken' },
      { key: 'uid', label: '用户 ID（可选）', type: 'text', required: false, placeholder: '用户 ID，部分接口可能需要' }
    ],
    defaultUrl: 'https://www.codebuddy.cn/v2/billing/meter/daily-checkin',
    statusUrl: 'https://www.codebuddy.cn/v2/billing/meter/checkin-activity-status',
    buildRequest(cred) {
      const headers = {
        'User-Agent': UA,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-Domain': 'www.codebuddy.cn'
      };
      if (cred.access_token) headers['Authorization'] = `Bearer ${cred.access_token}`;
      if (cred.uid) headers['X-User-Id'] = cred.uid;
      return {
        url: this.defaultUrl,
        method: 'POST',
        headers,
        body: '{}'
      };
    },
    buildStatusRequest(cred) {
      const headers = {
        'User-Agent': UA,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-Domain': 'www.codebuddy.cn'
      };
      if (cred.access_token) headers['Authorization'] = `Bearer ${cred.access_token}`;
      if (cred.uid) headers['X-User-Id'] = cred.uid;
      return {
        url: this.statusUrl,
        method: 'POST',
        headers,
        body: '{}'
      };
    },
    async refreshToken(cred) {
      if (!cred.refresh_token) throw new Error('缺少 Refresh Token，无法自动续期');
      const r = await tencentRefreshToken(cred.refresh_token);
      const out = { access_token: r.access_token, refresh_token: r.refresh_token };
      const expMs = jwtExp(r.access_token);
      if (expMs) out.token_expires_at = new Date(expMs).toISOString();
      return out;
    },
    parseResponse: (status, body) => {
      if (status === 401 || status === 403) {
        return { success: false, authExpired: true, message: `授权已失效(HTTP ${status})，请重新登录授权` };
      }
      let json = null;
      try { json = JSON.parse(body); } catch (e) { /* 非 JSON */ }
      if (json && typeof json === 'object') {
        const code = json.code;
        const msg = json.message || json.msg || '';
        const data = json.data || {};
        const credit = toNumber(data.credit) || toNumber(data.todayCredit) || toNumber(data.today_credit) || 0;
        
        if (code === 0 || code === 10001 || msg.includes('已签到')) {
          return { success: true, points: credit, message: withPoints('签到成功', credit) };
        }
        if (code === 41000) {
          return { success: false, message: '签到活动未开始或已结束' };
        }
        return { success: false, message: msg || `签到失败(code=${code})` };
      }
      return { success: false, message: `签到失败：HTTP ${status}` };
    },
    parseStatusResponse: (status, body) => {
      if (status !== 200) return { checked: null, error: `HTTP ${status}` };
      let json = null;
      try { json = JSON.parse(body); } catch (e) { return { checked: null, error: '非 JSON 响应' }; }
      const data = json.data || json;
      const checked = data.todayCheckedIn === true || data.today_checked_in === true;
      return {
        checked,
        todayCredit: toNumber(data.todayCredit) || toNumber(data.today_credit) || 0,
        raw: data
      };
    }
  },

  zcode: {
    id: 'zcode',
    name: 'ZCode',
    desc: '智谱 Z.ai 编程客户端',
    help: '获取 JWT Token（已按接口行为验证）：①登录 ZCode 客户端（zcode.z.ai）或浏览器打开 https://z.ai 并使用同一账号登录；②浏览器按 F12 → Network（网络）→ 过滤 zcode.z.ai，按 F5 刷新页面或触发任意套餐/计费操作；③点击任一发往 zcode.z.ai 的请求 → Headers → Request Headers，复制 Authorization: Bearer 后面的整串 JWT；④填入「JWT Token」即可。设备 MID 可在同一请求头 X-Device-Mid 中找到（可不填），应用版本默认 1.0.0。Token 随登录会话失效，失效后系统会提示重新授权。',
    fields: [
      { key: 'jwt_token', label: 'JWT Token', type: 'textarea', required: true, placeholder: '从 ZCode 客户端提取的 JWT Token' },
      { key: 'device_mid', label: '设备 MID（可选）', type: 'text', required: false, placeholder: '设备 MID，部分接口可能需要' },
      { key: 'app_version', label: '应用版本（可选）', type: 'text', required: false, placeholder: '如 1.0.0，部分接口可能需要' }
    ],
    defaultUrl: 'https://zcode.z.ai/api/v1/zcode-plan/billing/claim',
    previewUrl: 'https://zcode.z.ai/api/v1/zcode-plan/billing/preview',
    buildRequest(cred) {
      const headers = {
        'User-Agent': 'ZCode/' + (cred.app_version || '1.0.0'),
        'X-Title': 'Z Code@electron',
        'X-ZCode-App-Version': cred.app_version || '1.0.0',
        'X-Platform': 'win32-x64',
        'X-Release-Channel': 'stable',
        'X-Client-Language': 'zh-CN',
        'X-Client-Timezone': 'Asia/Shanghai',
        'X-Os-Category': 'windows',
        'X-Os-Version': '10.0.19041',
        'x-request-id': generateUUID()
      };
      if (cred.jwt_token) headers['Authorization'] = `Bearer ${cred.jwt_token}`;
      if (cred.device_mid) headers['X-Device-Mid'] = cred.device_mid;
      return {
        url: this.defaultUrl,
        method: 'POST',
        headers,
        body: '{}'
      };
    },
    buildStatusRequest(cred) {
      const headers = {
        'User-Agent': 'ZCode/' + (cred.app_version || '1.0.0'),
        'X-Title': 'Z Code@electron',
        'X-ZCode-App-Version': cred.app_version || '1.0.0',
        'X-Platform': 'win32-x64',
        'X-Release-Channel': 'stable',
        'X-Client-Language': 'zh-CN',
        'X-Client-Timezone': 'Asia/Shanghai',
        'X-Os-Category': 'windows',
        'X-Os-Version': '10.0.19041',
        'x-request-id': generateUUID()
      };
      if (cred.jwt_token) headers['Authorization'] = `Bearer ${cred.jwt_token}`;
      if (cred.device_mid) headers['X-Device-Mid'] = cred.device_mid;
      return {
        url: this.previewUrl + '?app_version=' + (cred.app_version || '1.0.0') + '&platform=win32-x64',
        method: 'GET',
        headers
      };
    },
    parseResponse: (status, body) => {
      if (status === 401 || status === 403) {
        return { success: false, authExpired: true, message: `授权已失效(HTTP ${status})，请重新登录授权` };
      }
      let json = null;
      try { json = JSON.parse(body); } catch (e) { /* 非 JSON */ }
      if (json && typeof json === 'object') {
        const code = json.code;
        const msg = json.message || json.msg || '';
        const data = json.data || {};
        const plan = data.plan || {};
        
        if (code === 0) {
          const units = toNumber(plan.units) || toNumber(data.units) || 0;
          return { success: true, points: units, message: withPoints('领取成功', units) };
        }
        if (code === 1003) {
          return { success: false, message: '该套餐已领取过' };
        }
        if (code === 1005) {
          return { success: false, message: '名额已领完' };
        }
        if (code === 1002) {
          return { success: false, message: '该活动已结束' };
        }
        if (code === 1004) {
          return { success: false, message: '不符合领取条件' };
        }
        return { success: false, message: msg || `领取失败(code=${code})` };
      }
      return { success: false, message: `领取失败：HTTP ${status}` };
    },
    parseStatusResponse: (status, body) => {
      if (status !== 200) return { checked: null, error: `HTTP ${status}` };
      let json = null;
      try { json = JSON.parse(body); } catch (e) { return { checked: null, error: '非 JSON 响应' }; }
      const data = json.data || json;
      const plans = data.plans || data.list || [];
      const hasClaimable = plans.some(p => !p.claimed && !p.expired);
      return {
        checked: !hasClaimable,
        hasClaimable,
        plans: plans,
        raw: data
      };
    }
  },

  qoder: {
    id: 'qoder',
    name: 'Qoder',
    desc: '阿里 Qoder AI 编程 IDE',
    help: '获取 Access Token（已按接口行为验证）：①安装并登录 Qoder CN 客户端，或浏览器打开 https://qoder.com.cn 登录同一账号；②按 F12 → Network（网络）→ 过滤 openapi.qoder.com.cn；③按 F5 刷新后点击任意发往 openapi.qoder.com.cn 的请求 → Headers → Request Headers，复制 Authorization: Bearer 后面的整串 Token；④填入「Access Token」即可（Qoder 暂不支持自动续期，无需填写 Refresh Token）。注意：Qoder 每日 10:00（UTC+8）后才刷新当日额度，建议把签到时间设置在 10:00 之后；未登录/Token 失效时接口返回 401，系统会自动标记授权失效并提示重新授权。',
    fields: [
      { key: 'token', label: 'Access Token', type: 'textarea', required: true, placeholder: '从 Qoder CN 客户端提取的 Access Token' }
    ],
    defaultUrl: 'https://openapi.qoder.com.cn/sash/api/v1/me/campaigns',
    buildHeaders(cred) {
      const headers = {
        'User-Agent': UA,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Origin': 'https://openapi.qoder.com.cn'
      };
      if (cred.token) headers['Authorization'] = `Bearer ${cred.token}`;
      return headers;
    },
    buildRequest(cred) {
      return {
        url: this.defaultUrl + '?forceRefresh=true',
        method: 'GET',
        headers: this.buildHeaders(cred)
      };
    },
    buildStatusRequest(cred) {
      return {
        url: this.defaultUrl + '?forceRefresh=true',
        method: 'GET',
        headers: this.buildHeaders(cred)
      };
    },
    // Qoder 自定义签到流程：先获取活动列表 → 找到可领取的 → 执行领取
    async customCheckin(cred, fetchFn) {
      const headers = this.buildHeaders(cred);
      // 1. 获取活动列表
      const listRes = await fetchFn(this.defaultUrl + '?forceRefresh=true', {
        method: 'GET',
        headers
      });
      const listBody = await listRes.text();
      if (listRes.status === 401 || listRes.status === 403) {
        return { success: false, authExpired: true, message: 'Qoder 登录已失效，请重新登录 Qoder CN 客户端' };
      }
      if (listRes.status !== 200) {
        return { success: false, message: `获取活动列表失败：HTTP ${listRes.status}` };
      }
      let listJson;
      try { listJson = JSON.parse(listBody); } catch (e) { return { success: false, message: '活动列表响应格式错误' }; }
      const data = listJson.data || listJson;
      const campaigns = data.campaigns || data.list || [];
      // 找今日可领取的活动（daily 且未领取）
      const target = campaigns.find(c => c.daily && !c.claimed && c.claimStatus !== 'CLAIMED');
      if (!target) {
        return { success: true, points: 0, message: '今日已领取或无活动可领' };
      }
      // 2. 执行领取
      const campaignId = target.campaignId || target.id;
      const claimUrl = this.defaultUrl + '/' + encodeURIComponent(campaignId) + '/claim';
      const claimRes = await fetchFn(claimUrl, {
        method: 'POST',
        headers,
        body: '{}'
      });
      const claimBody = await claimRes.text();
      if (claimRes.status === 401 || claimRes.status === 403) {
        return { success: false, authExpired: true, message: 'Qoder 登录已失效，请重新登录 Qoder CN 客户端' };
      }
      let claimJson;
      try { claimJson = JSON.parse(claimBody); } catch (e) { claimJson = null; }
      const result = claimJson?.result || claimJson?.status || '';
      const benefit = claimJson?.benefit || claimJson?.data?.benefit || {};
      const amount = toNumber(benefit.amount) || toNumber(target.amount) || 100;
      // 已领取过
      if (claimRes.status === 409 || result === 'ALREADY_CLAIMED' || claimJson?.replayed) {
        return { success: true, points: amount, message: `今日已领取 ${amount} Credits` };
      }
      if (claimRes.status >= 200 && claimRes.status < 300) {
        return { success: true, points: amount, message: `领取成功：+${amount} Credits` };
      }
      return { success: false, message: `领取失败：HTTP ${claimRes.status}` };
    },
    parseResponse: (status, body) => parseCommonBody(status, body),
    parseStatusResponse: (status, body) => {
      if (status !== 200) return { checked: null, error: `HTTP ${status}` };
      let json = null;
      try { json = JSON.parse(body); } catch (e) { return { checked: null, error: '非 JSON 响应' }; }
      const data = json.data || json;
      const campaigns = data.campaigns || data.list || [];
      const todayCampaign = campaigns.find(c => c.daily && !c.claimed && c.claimStatus !== 'CLAIMED');
      const checked = !todayCampaign;
      return {
        checked,
        hasClaimable: !!todayCampaign,
        campaignId: todayCampaign?.campaignId || todayCampaign?.id,
        raw: data
      };
    }
  },

  aipy: {
    id: 'aipy',
    name: 'AiPy Pro',
    desc: '爱派 AiPy Pro（Trustoken 账号，每日签到领灵石）',
    help: '获取 Access Token（2026-10 实测：AiPy Pro 客户端 / Trustoken 账号）：登录凭证保存在客户端本地 SQLite 数据库的 meta 表中。①完全退出 AiPy Pro（右键托盘退出，并在任务管理器结束所有 AiPyPro 进程）；②Win+R 输入 %APPDATA% 打开资源管理器，进入 aipy-pro 目录，把 aipy、aipy-wal、aipy-shm 三个文件（后两个可能不存在）复制到任意临时目录；③用 SQLite 工具（如 DB Browser for SQLite）打开复制出的 aipy，执行 SELECT value FROM meta WHERE field = "trustoken-token"，复制查询结果中的整段 JSON；④把整段 JSON 直接粘贴到下方「Access Token / 登录凭证 JSON」，系统会自动识别其中的 access_token、refresh_token 与到期时间（推荐）；也可只粘贴 JSON 里的 access_token，并把 refresh_token 填到「Refresh Token」字段。填入 Refresh Token 后勾选「启用自动续期」，系统会在 Token 到期前自动刷新。签到每日 8:00-22:00 开放（非开放时段接口会返回“距离下轮签到开启”）。注意：Trustoken 的 Refresh Token 为一次性轮换，客户端与本系统同时使用同一凭据时，后刷新方会使另一方失效。',
    fields: [
      { key: 'access_token', label: 'Access Token / 登录凭证 JSON', type: 'textarea', required: true, placeholder: '推荐粘贴整段 JSON（含 access_token/refresh_token/expires_at）；也可只粘贴 access_token' },
      { key: 'refresh_token', label: 'Refresh Token（可选，填后可自动续期）', type: 'password', required: false, placeholder: '同一 JSON 中的 refresh_token 字段' }
    ],
    defaultUrl: 'https://www.trustoken.cn/api/user/checkin',
    statusUrl: 'https://www.trustoken.cn/api/user/checkin/status',
    // 签到接口不返回奖励时，用状态接口补全当日灵石（由引擎写入签到记录）
    pointsFromStatus: true,
    // 签到接口被人机校验（加速乐 WAF）保护，请求需先求解校验 cookie
    waf: true,
    // 允许把客户端 meta 中的整段 JSON 直接粘贴到 Access Token 字段
    normalizeCredentials(cred) {
      const raw = String((cred && cred.access_token) || '').trim();
      if (raw.startsWith('{')) {
        try {
          const j = JSON.parse(raw);
          if (j.access_token) cred.access_token = String(j.access_token);
          if (j.refresh_token && !cred.refresh_token) cred.refresh_token = String(j.refresh_token);
          const expMs = traeWhenOf(j.expires_at);
          if (expMs) cred.token_expires_at = new Date(expMs).toISOString();
        } catch (e) { /* 非 JSON 时按普通 Token 处理 */ }
      }
      return cred;
    },
    buildHeaders(cred) {
      const headers = {
        'User-Agent': UA,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Origin': 'https://www.trustoken.cn',
        'Referer': 'https://www.trustoken.cn/'
      };
      if (cred.access_token) headers['Authorization'] = `Bearer ${cred.access_token}`;
      return headers;
    },
    buildRequest(cred) {
      return { url: this.defaultUrl, method: 'POST', headers: this.buildHeaders(cred), body: '{}' };
    },
    buildStatusRequest(cred) {
      return { url: this.statusUrl, method: 'GET', headers: this.buildHeaders(cred) };
    },
    async refreshToken(cred) {
      if (!cred.refresh_token) throw new Error('缺少 Refresh Token，无法自动续期');
      const r = await aipyRefreshToken(cred.refresh_token);
      const out = { access_token: r.access_token, refresh_token: r.refresh_token };
      if (r.token_expires_at) out.token_expires_at = r.token_expires_at;
      return out;
    },
    parseResponse(status, body) {
      if (status === 401 || status === 403) {
        return { success: false, authExpired: true, message: `授权已失效(HTTP ${status})，请重新登录授权` };
      }
      if (status === 521) {
        return { success: false, message: '被人机校验拦截（HTTP 521），请稍后重试' };
      }
      let json = null;
      try { json = JSON.parse(body); } catch (e) { /* 非 JSON */ }
      if (!json || typeof json !== 'object') {
        return { success: false, message: `签到失败：HTTP ${status}` };
      }
      const msg = json.message || json.msg || '';
      if (json.success === true) {
        // 实测：5000 额度 = 1 灵石（免费版每日签到 500000 额度 = 100 灵石）
        const d = json.data || {};
        const reward = toNumber(d.today_total_reward) || toNumber(d.today_reward) || 0;
        const points = reward ? Math.round((reward / 5e3) * 100) / 100 : null;
        return {
          success: true,
          points,
          message: msg ? msg : (points ? `签到成功，获得 ${points} 灵石` : '签到成功')
        };
      }
      if (/已签到|已经签到/.test(msg)) {
        return { success: true, alreadyCheckedIn: true, message: msg || '今日已签到' };
      }
      if (/token 无效|未登录|无权进行此操作|失效|无效/.test(msg)) {
        return { success: false, authExpired: true, message: msg || '授权已失效，请重新登录授权' };
      }
      return { success: false, message: msg || `签到失败：HTTP ${status}` };
    },
    parseStatusResponse(status, body) {
      if (status !== 200) return { checked: null, error: `HTTP ${status}` };
      let json = null;
      try { json = JSON.parse(body); } catch (e) { return { checked: null, error: '非 JSON 响应' }; }
      if (!json || json.success === false) {
        return { checked: null, error: (json && (json.message || json.msg)) || '授权已失效' };
      }
      const data = (json && json.data) || {};
      // 实测：5000 额度 = 1 灵石（免费版每日签到 500000 额度 = 100 灵石）
      const reward = toNumber(data.today_total_reward) || toNumber(data.today_reward) || 0;
      return {
        checked: data.checked_in_today === true || data.checked_in_today === 'true' || data.checked_in_today === 1,
        credits: reward ? Math.round((reward / 5e3) * 100) / 100 : 0,
        cycleDay: toNumber(data.cycle_day) || 0,
        canSign: data.can_sign === true,
        raw: data
      };
    }
  },

  custom: {
    id: 'custom',
    name: '自定义平台',
    desc: '接入任意平台：自行填写接口、方法、凭据与成功判定',
    fields: [
      { key: 'url', label: '签到接口地址', type: 'text', required: true, placeholder: 'https://example.com/api/checkin' },
      { key: 'method', label: '请求方法', type: 'select', required: true, options: ['POST', 'GET', 'PUT'], placeholder: '' },
      { key: 'cookie', label: 'Cookie（可选）', type: 'textarea', required: false, placeholder: 'k1=v1; k2=v2' },
      { key: 'headers', label: '额外请求头（可选，JSON）', type: 'textarea', required: false, placeholder: '{"Authorization": "Bearer xxx"}' },
      { key: 'body', label: '请求体（可选）', type: 'textarea', required: false, placeholder: '{"action":"checkin"}' },
      { key: 'keyword', label: '成功关键字（可选）', type: 'text', required: false, placeholder: '响应中包含该关键字才视为成功，留空则 HTTP 2xx 即成功' },
      { key: 'points_path', label: '积分字段路径（可选）', type: 'text', required: false, placeholder: '如 data.reward.points；留空自动识别 points/credit/reward 等字段' }
    ],
    buildRequest(cred) {
      const headers = { 'User-Agent': UA };
      if (cred.cookie) headers['Cookie'] = cred.cookie;
      if (cred.headers) {
        try { Object.assign(headers, JSON.parse(cred.headers)); } catch (e) { /* 忽略非法 JSON */ }
      }
      const method = (cred.method || 'POST').toUpperCase();
      const body = method === 'GET' ? undefined : (cred.body || undefined);
      if (body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
      return { url: cred.url, method, headers, body };
    },
    parseResponse(status, body, cred) {
      return parseCustomBody(cred && cred.keyword, status, body, cred);
    }
  }
};

function platformOptions() {
  return Object.values(REGISTRY).map(p => ({ id: p.id, name: p.name, desc: p.desc }));
}

// ---------- 签到引擎 ----------
const inFlight = new Set();

function parseCredentials(account) {
  try { return JSON.parse(account.credentials || '{}'); } catch (e) { return {}; }
}

async function runCheckin(account, trigger) {
  const adapter = REGISTRY[account.platform];
  if (!adapter) return { success: false, message: `未知平台 ${account.platform}` };
  if (account.status !== 'active') return { success: false, message: '账号已过期或被停用，请先重新授权' };
  if (inFlight.has(account.id)) return { success: false, message: '该账号签到正在执行中' };
  inFlight.add(account.id);

  const now = getNow();
  const cred = parseCredentials(account);
  if (typeof adapter.normalizeCredentials === 'function') adapter.normalizeCredentials(cred);
  let result;
  try {
    // 支持自定义签到流程（如 Qoder 需要先获取活动列表再领取）
    if (typeof adapter.customCheckin === 'function') {
      const fetchFn = (url, opts) => fetch(url, {
        ...opts,
        redirect: 'follow',
        signal: AbortSignal.timeout(20000)
      });
      result = await adapter.customCheckin(cred, fetchFn);
    } else {
      const req = adapter.buildRequest(cred);
      if (!/^https?:\/\//i.test(req.url)) throw new Error('无效的接口地址：' + req.url);
      const res = await httpRequest(req, 20000, adapter.waf === true);
      result = adapter.parseResponse(res.status, res.body, cred);
    }
  } catch (err) {
    result = { success: false, message: '请求异常：' + (err && err.message ? err.message : String(err)) };
  } finally {
    inFlight.delete(account.id);
  }

  // 部分平台的领取接口不返回积分，签到后用状态接口补全当日积分（已签到时也查，便于回填当天灵石）。
  // Trae 的领取返回码可能误报，无论是否提示已签到，都必须由状态接口确认。
  if (result.success && adapter.pointsFromStatus &&
      typeof adapter.buildStatusRequest === 'function' &&
      typeof adapter.parseStatusResponse === 'function' &&
      (account.platform === 'trae' ||
       (!(typeof result.points === 'number' && result.points > 0)))) {
    try {
      const sreq = adapter.buildStatusRequest(cred);
      const sres = await httpRequest(sreq, 10000, adapter.waf === true);
      const st = adapter.parseStatusResponse(sres.status, sres.body);
      // 仅取基础积分 credits；extra_credits 为抽奖/活动展示值，非实际到账积分
      const p = st.credits || 0;
      if (account.platform === 'trae') {
        if (st.checked !== true) {
          result.success = false;
          result.points = 0;
          result.message = st.error
            ? `签到状态核验失败：${st.error}`
            : '签到未完成：状态接口显示今日未签到';
          // 状态接口判定凭证失效时，交由下方自动续期/失效登出流程处理
          if (st.authExpired) result.authExpired = true;
        } else {
          result.points = p;
          result.message = withPoints(result.alreadyCheckedIn ? '今日已签到' : '签到成功', p);
        }
      } else if (p > 0) {
        result.points = p;
        result.message = `${result.message}，获得 ${p} 积分`;
      } else if (st.error) {
        // 非 Trae 平台：积分补全失败时把原因写进日志，避免静默丢分
        result.points = 0;
        result.message = `${result.message}（积分查询失败：${st.error}）`;
      } else if (account.platform === 'aipy') {
        // AiPy 签到必发灵石，状态接口却查不到奖励时在日志里标注，便于定位字段变化
        result.points = 0;
        result.message = `${result.message}（状态接口未返回今日奖励）`;
      }
    } catch (e) {
      if (account.platform === 'trae') {
        result.success = false;
        result.points = 0;
        result.message = '签到状态核验失败：' + (e && e.message ? e.message : String(e));
      }
      // 其它平台积分补全失败不影响签到结果
    }
  }

  // 授权失效时，若账号开启了自动续期且支持刷新，则先刷新 Token 再重试一次签到
  if (result.authExpired && account.auto_renew && typeof adapter.refreshToken === 'function') {
    try {
      const refreshed = await refreshAccountToken(account, true);
      if (refreshed) {
        const newCred = parseCredentials(db.prepare('SELECT credentials FROM accounts WHERE id = ?').get(account.id));
        const req2 = adapter.buildRequest(newCred);
        const res2 = await httpRequest(req2, 20000, adapter.waf === true);
        result = adapter.parseResponse(res2.status, res2.body, newCred);
      }
    } catch (e) { /* 刷新失败，保持原 authExpired 结果 */ }
  }

  // 写日志并更新账号状态
  const points = result.success && typeof result.points === 'number' ? result.points : 0;
  const resultText = `${result.success ? '成功' : '失败'}（${trigger === 'manual' ? '手动' : '定时'}）${points > 0 ? ` +${points}积分` : ''}：${result.message}`;
  db.prepare('INSERT INTO logs(account_id, user_id, platform, success, message, points, created_at) VALUES(?,?,?,?,?,?,?)')
    .run(account.id, account.user_id, account.platform, result.success ? 1 : 0, result.message, points, now);
  db.prepare('UPDATE accounts SET last_checkin_at = ?, last_result = ? WHERE id = ?')
    .run(now, resultText, account.id);

  if (result.authExpired) {
    // 授权失效：立即登出（清除本地凭据）并提示
    db.prepare(`UPDATE accounts SET status = 'expired', credentials = '{}' WHERE id = ?`).run(account.id);
    notify(account.user_id, 'session_expired',
      `「${account.name}」授权已失效`,
      `${adapter.name} 的授权已失效（可能已在别处登出或凭证过期），系统已自动登出。请前往“平台账号”重新授权。`);
  } else if (!result.success) {
    notify(account.user_id, 'checkin_failed',
      `「${account.name}」签到失败`,
      `${adapter.name}：${result.message}`);
  }
  return result;
}

/** 自动续期：用 refresh_token 换新 token，写回 credentials 与 token_expires_at。
 *  @param account 账号行
 *  @param silent  true=失败时不发通知、不置 expired（供签到内重试使用）
 *  @returns 刷新成功返回 true，否则 false
 */
async function refreshAccountToken(account, silent = false) {
  const adapter = REGISTRY[account.platform];
  if (!adapter || typeof adapter.refreshToken !== 'function') return false;
  const cred = parseCredentials(account);
  if (!cred.refresh_token) return false;
  try {
    const updated = await adapter.refreshToken(cred);
    const expiresAt = updated.token_expires_at || null;
    delete updated.token_expires_at;
    delete cred.token_expires_at;
    const newCred = { ...cred, ...updated };
    db.prepare(`UPDATE accounts SET credentials = ?, token_expires_at = ? WHERE id = ?`)
      .run(JSON.stringify(newCred), expiresAt, account.id);
    return true;
  } catch (e) {
    if (!silent) {
      const expired = /失效|expired|revoked|not matched/i.test(e.message || '');
      if (expired) {
        db.prepare(`UPDATE accounts SET status = 'expired' WHERE id = ?`).run(account.id);
        notify(account.user_id, 'session_expired',
          `「${account.name}」自动续期失败`,
          `Refresh Token 已失效，无法自动续期。请前往“平台账号”重新扫码授权。`);
      } else {
        notify(account.user_id, 'checkin_failed',
          `「${account.name}」自动续期失败`,
          `${adapter.name} 自动续期出错：${e.message}`);
      }
    }
    return false;
  }
}

/** 新增/重新授权时刷新授权时间与到期时间。
 *  开启自动续期的账号不受 7 天登出规则限制（expires_at 置空），由 token_expires_at 驱动续期。
 */
function authorizeFields(credentials, opts = {}) {
  const now = getNow();
  return {
    credentials: JSON.stringify(credentials),
    authorized_at: now,
    expires_at: opts.autoRenew ? null : addDays(now, config.AUTH_KEEP_DAYS),
    status: 'active'
  };
}

module.exports = { REGISTRY, platformOptions, runCheckin, parseCredentials, authorizeFields, refreshAccountToken, traeGenDevice, jwtExp };
