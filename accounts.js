'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ACCOUNTS_PATH = path.join(__dirname, 'accounts.json');
const GATEWAY_CHAT_URL = 'https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions';
const DEFAULT_ENTERPRISE_URL = 'https://neu.dumate.cn';
const DEFAULT_UA = 'DumateApp/1.0.104.678';

const DEFAULT_POOL = {
  strategy: 'round_robin', // round_robin | weighted | highest_credits | least_used
  cooldownSeconds: 60,
  minCreditsThreshold: 50,
  autoRefreshMinutes: 1,
  accounts: [],
};

let pool = loadPool();
let rrCursor = 0;
let weightedCursor = 0;
let saveTimer = null;

function getAppDataRoot() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'qianfan-desktop-app');
}

function loadPool() {
  try {
    if (fs.existsSync(ACCOUNTS_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(ACCOUNTS_PATH, 'utf8'));
      return {
        ...DEFAULT_POOL,
        ...parsed,
        accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
      };
    }
  } catch {
    // ignore corrupt file
  }
  return { ...DEFAULT_POOL, accounts: [] };
}

function saveImmediate() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    fs.writeFileSync(ACCOUNTS_PATH, JSON.stringify(pool, null, 2), 'utf8');
  } catch {
    // ignore
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.writeFileSync(ACCOUNTS_PATH, JSON.stringify(pool, null, 2), 'utf8');
    } catch {
      // ignore
    }
  }, 1200);
}

/**
 * Decrypts NeuMate's AES-256-GCM cookie blob using local .cookie-key.
 * Layout verified: 12-byte IV + 16-byte AuthTag + Ciphertext (base64).
 */
function decryptLocalCookieBlob(b64, keyBuf) {
  if (!b64 || !keyBuf || keyBuf.length !== 32) return null;
  try {
    const raw = Buffer.from(b64, 'base64');
    if (raw.length < 29) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const plain = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(plain);
    if (Array.isArray(parsed)) {
      return parsed.map((c) => `${c.name}=${c.value}`).join('; ');
    }
    if (parsed && typeof parsed === 'object') {
      return Object.entries(parsed).map(([k, v]) => `${k}=${v}`).join('; ');
    }
    return plain;
  } catch {
    return null;
  }
}

function normalizeCookieString(input) {
  const s = String(input || '').trim();
  if (!s) return '';
  // If user pasted JSON cookie array from browser extension
  if (s.startsWith('[')) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) {
        return arr.filter((c) => c && c.name).map((c) => `${c.name}=${c.value}`).join('; ');
      }
    } catch {
      // fall through
    }
  }
  // If user only pasted bare dumate_enterprise_sessionid value
  if (!s.includes('=')) {
    return `dumate_enterprise_sessionid=${s}`;
  }
  return s.replace(/^Cookie:\s*/i, '').trim();
}

function makeDeviceId(seed) {
  return '1|windows.' + crypto.createHash('sha256').update(String(seed || 'neumate')).digest('hex');
}

async function fetchUserInfoByCookie(enterpriseBaseUrl, cookieHeader) {
  const base = (enterpriseBaseUrl || DEFAULT_ENTERPRISE_URL).replace(/\/+$/, '');
  const r = await fetch(`${base}/api/dumate-enterprise/app/v1/user`, {
    headers: { Cookie: cookieHeader, 'User-Agent': DEFAULT_UA },
  });
  if (!r.ok) {
    throw new Error(`获取用户信息失败 (HTTP ${r.status})，请检查 Cookie 是否有效或已过期`);
  }
  const j = await r.json();
  if (!j || !j.userId) {
    throw new Error('Cookie 无效或未登录（返回数据缺少 userId）');
  }
  return {
    userId: j.userId,
    bceAccountId: j.bceAccountId || '',
    userName: j.userName || '',
    displayName: j.displayName || j.userName || 'NeuMate 用户',
    tenantId: j.tenantId || '',
    tenantName: j.tenantName || '企业版',
    enterpriseApiBaseUrl: base,
  };
}

async function fetchCreditsForAccount(acc) {
  if (!acc.cookie || !acc.userId) return null;
  const base = (acc.enterpriseApiBaseUrl || DEFAULT_ENTERPRISE_URL).replace(/\/+$/, '');
  const r = await fetch(`${base}/api/dumate-enterprise/app/users/${encodeURIComponent(acc.userId)}/info`, {
    headers: { Cookie: acc.cookie, 'User-Agent': DEFAULT_UA },
  });
  if (r.status === 401 || r.status === 403) {
    acc.status = 'auth_expired';
    acc.lastError = `会话已过期 (HTTP ${r.status})`;
    scheduleSave();
    return null;
  }
  if (!r.ok) {
    acc.lastError = `查询额度失败 (HTTP ${r.status})`;
    scheduleSave();
    return null;
  }
  const data = await r.json();
  const uc = data?.userCredits || {};
  const cs = data?.consume || {};
  const ag = data?.agent || {};

  acc.credits = {
    total: Number(uc.totalCredits ?? 0),
    used: Number(uc.usedCredits ?? 0),
    remaining: Number(uc.remainingCredits ?? 0),
    todayCredits: Number(cs.todayCredits ?? 0),
    todayCallCount: Number(cs.todayCallCount ?? 0),
    monthCredits: Number(cs.monthCredits ?? 0),
    monthCallCount: Number(cs.monthCallCount ?? 0),
    agentExpiredAt: ag.expiredAt ? ag.expiredAt * 1000 : null,
    updatedAt: new Date().toISOString(),
  };

  if (acc.status === 'auth_expired') acc.status = 'active';
  acc.lastError = null;
  scheduleSave();
  return acc.credits;
}

async function refreshGatewayToken(acc, force = false) {
  const now = Date.now();
  if (
    !force &&
    acc.gatewayToken &&
    acc.tokenExpiresAt &&
    new Date(acc.tokenExpiresAt).getTime() - now > 10 * 60 * 1000
  ) {
    return acc.gatewayToken;
  }
  if (!acc.cookie) {
    throw new Error(`账号「${acc.displayName}」缺少 Cookie，无法刷新令牌`);
  }
  const base = (acc.enterpriseApiBaseUrl || DEFAULT_ENTERPRISE_URL).replace(/\/+$/, '');
  const r = await fetch(`${base}/api/dumate-enterprise/app/v1/user_token`, {
    headers: { Cookie: acc.cookie, 'User-Agent': DEFAULT_UA },
  });
  if (!r.ok) {
    acc.status = 'auth_expired';
    acc.lastError = `刷新 user_token 失败 (HTTP ${r.status})`;
    scheduleSave();
    const err = new Error(acc.lastError);
    err.statusCode = r.status;
    throw err;
  }
  const j = await r.json();
  if (!j || !j.token) {
    acc.status = 'auth_expired';
    acc.lastError = 'user_token 响应为空';
    scheduleSave();
    const err = new Error(acc.lastError);
    err.statusCode = 401;
    throw err;
  }
  acc.gatewayToken = j.token;
  acc.tokenExpiresAt = j.expiredAt || j.expired_at || new Date(now + 12 * 3600 * 1000).toISOString();
  if (acc.status === 'auth_expired') acc.status = 'active';
  acc.lastError = null;
  scheduleSave();
  return acc.gatewayToken;
}

/**
 * Imports/updates all logged-in profiles from local NeuMate's auth.json.
 */
async function syncFromLocalNeuMate() {
  const appData = getAppDataRoot();
  const authPath = path.join(appData, 'auth.json');
  const keyPath = path.join(appData, '.cookie-key');

  if (!fs.existsSync(authPath) || !fs.existsSync(keyPath)) {
    return { synced: 0, updated: 0, message: '未找到本机 NeuMate 登录数据 (auth.json)' };
  }

  const keyBuf = fs.readFileSync(keyPath);
  const auth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
  const profiles = Array.isArray(auth.accountProfiles) ? auth.accountProfiles : [];

  let synced = 0;
  let updated = 0;

  for (const prof of profiles) {
    const cookieHeader = decryptLocalCookieBlob(prof.encryptedCookies || auth.cookies, keyBuf);
    if (!cookieHeader) continue;

    const userId = prof.bceUserId || prof.userId;
    const enterpriseApiBaseUrl = (prof.enterpriseApiBaseUrl || auth.enterpriseApiBaseUrl || DEFAULT_ENTERPRISE_URL).replace(/\/+$/, '');

    let info = {
      userId,
      bceAccountId: prof.bceAccountId || '',
      userName: prof.userName || '',
      displayName: prof.displayName || '本机 NeuMate',
      tenantName: prof.tenantName || '企业版',
      enterpriseApiBaseUrl,
    };

    try {
      const liveInfo = await fetchUserInfoByCookie(enterpriseApiBaseUrl, cookieHeader);
      info = { ...info, ...liveInfo };
    } catch {
      // keep cached profile info if offline
    }

    if (!info.userId) continue;

    let existing = pool.accounts.find((a) => a.userId === info.userId);
    if (existing) {
      existing.cookie = cookieHeader;
      existing.displayName = info.displayName || existing.displayName;
      existing.userName = info.userName || existing.userName;
      existing.bceAccountId = info.bceAccountId || existing.bceAccountId;
      existing.tenantName = info.tenantName || existing.tenantName;
      existing.enterpriseApiBaseUrl = info.enterpriseApiBaseUrl;
      existing.source = 'local_neumate';
      if (existing.status === 'auth_expired') existing.status = 'active';
      updated += 1;
    } else {
      existing = {
        id: 'acc_' + crypto.randomBytes(6).toString('hex'),
        userId: info.userId,
        bceAccountId: info.bceAccountId,
        userName: info.userName,
        displayName: info.displayName,
        tenantName: info.tenantName,
        enterpriseApiBaseUrl: info.enterpriseApiBaseUrl,
        deviceId: makeDeviceId(info.userId),
        cookie: cookieHeader,
        gatewayToken: null,
        tokenExpiresAt: null,
        source: 'local_neumate',
        enabled: true,
        weight: 1,
        status: 'active', // active | cooldown | auth_expired
        cooldownUntil: null,
        lastError: null,
        credits: null,
        requests: 0,
        errors: 0,
        tokens: 0,
        note: '自动从本机 NeuMate 客户端导入',
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
      };
      pool.accounts.push(existing);
      synced += 1;
    }

    // Fetch live credits & gateway token in background
    await Promise.allSettled([
      fetchCreditsForAccount(existing),
      refreshGatewayToken(existing, false),
    ]);
  }

  saveImmediate();
  return { synced, updated, total: pool.accounts.length };
}

async function addManualAccount(input = {}) {
  const cookieHeader = normalizeCookieString(input.cookie);
  if (!cookieHeader) {
    const err = new Error('请填写有效的 Cookie（包含 dumate_enterprise_sessionid）');
    err.statusCode = 400;
    throw err;
  }

  const base = (input.enterpriseApiBaseUrl || DEFAULT_ENTERPRISE_URL).replace(/\/+$/, '');
  const info = await fetchUserInfoByCookie(base, cookieHeader);

  let existing = pool.accounts.find((a) => a.userId === info.userId);
  if (existing) {
    existing.cookie = cookieHeader;
    existing.displayName = String(input.displayName || '').trim() || info.displayName;
    existing.userName = info.userName || existing.userName;
    existing.bceAccountId = info.bceAccountId || existing.bceAccountId;
    existing.tenantName = info.tenantName || existing.tenantName;
    existing.enterpriseApiBaseUrl = base;
    existing.weight = Math.max(1, Math.min(10, parseInt(input.weight, 10) || existing.weight || 1));
    if (input.note !== undefined) existing.note = String(input.note).trim().slice(0, 200);
    existing.status = 'active';
    existing.cooldownUntil = null;
    existing.lastError = null;
    existing.gatewayToken = null;
    await Promise.allSettled([
      fetchCreditsForAccount(existing),
      refreshGatewayToken(existing, true),
    ]);
    saveImmediate();
    return { account: sanitizeAccount(existing), updated: true };
  }

  const acc = {
    id: 'acc_' + crypto.randomBytes(6).toString('hex'),
    userId: info.userId,
    bceAccountId: info.bceAccountId,
    userName: info.userName,
    displayName: String(input.displayName || '').trim() || info.displayName,
    tenantName: info.tenantName,
    enterpriseApiBaseUrl: base,
    deviceId: makeDeviceId(info.userId),
    cookie: cookieHeader,
    gatewayToken: null,
    tokenExpiresAt: null,
    source: 'manual_cookie',
    enabled: true,
    weight: Math.max(1, Math.min(10, parseInt(input.weight, 10) || 1)),
    status: 'active',
    cooldownUntil: null,
    lastError: null,
    credits: null,
    requests: 0,
    errors: 0,
    tokens: 0,
    note: String(input.note || '').trim().slice(0, 200),
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
  };

  await Promise.allSettled([
    fetchCreditsForAccount(acc),
    refreshGatewayToken(acc, true),
  ]);

  pool.accounts.push(acc);
  saveImmediate();
  return { account: sanitizeAccount(acc), updated: false };
}

function updateAccount(id, patch = {}) {
  const acc = pool.accounts.find((a) => a.id === id);
  if (!acc) return null;
  if (patch.displayName !== undefined) {
    const n = String(patch.displayName).trim();
    if (n) acc.displayName = n;
  }
  if (patch.enabled !== undefined) acc.enabled = Boolean(patch.enabled);
  if (patch.weight !== undefined) {
    acc.weight = Math.max(1, Math.min(10, parseInt(patch.weight, 10) || 1));
  }
  if (patch.note !== undefined) acc.note = String(patch.note).trim().slice(0, 200);
  if (patch.clearCooldown === true) {
    acc.cooldownUntil = null;
    if (acc.status === 'cooldown') acc.status = 'active';
    acc.lastError = null;
  }
  if (patch.cookie) {
    const norm = normalizeCookieString(patch.cookie);
    if (norm) {
      acc.cookie = norm;
      acc.gatewayToken = null;
      acc.status = 'active';
      acc.cooldownUntil = null;
      acc.lastError = null;
    }
  }
  saveImmediate();
  return sanitizeAccount(acc);
}

function deleteAccount(id) {
  const idx = pool.accounts.findIndex((a) => a.id === id);
  if (idx === -1) return false;
  pool.accounts.splice(idx, 1);
  saveImmediate();
  return true;
}

function updatePoolSettings(patch = {}) {
  const validStrategies = ['round_robin', 'weighted', 'highest_credits', 'least_used'];
  if (validStrategies.includes(patch.strategy)) {
    pool.strategy = patch.strategy;
  }
  if (patch.cooldownSeconds !== undefined) {
    pool.cooldownSeconds = Math.max(5, Math.min(3600, parseInt(patch.cooldownSeconds, 10) || 60));
  }
  if (patch.minCreditsThreshold !== undefined) {
    pool.minCreditsThreshold = Math.max(0, Number(patch.minCreditsThreshold) || 0);
  }
  saveImmediate();
  return getPoolSettings();
}

function getPoolSettings() {
  return {
    strategy: pool.strategy,
    cooldownSeconds: pool.cooldownSeconds,
    minCreditsThreshold: pool.minCreditsThreshold,
  };
}

function sanitizeAccount(acc) {
  const now = Date.now();
  const inCooldown = acc.cooldownUntil && new Date(acc.cooldownUntil).getTime() > now;
  const lowCredits =
    acc.credits &&
    pool.minCreditsThreshold > 0 &&
    acc.credits.remaining < pool.minCreditsThreshold;

  let effectiveStatus = 'active';
  if (!acc.enabled) effectiveStatus = 'disabled';
  else if (acc.status === 'auth_expired') effectiveStatus = 'auth_expired';
  else if (inCooldown) effectiveStatus = 'cooldown';
  else if (lowCredits) effectiveStatus = 'low_credits';

  return {
    id: acc.id,
    userId: acc.userId,
    userName: acc.userName,
    displayName: acc.displayName,
    tenantName: acc.tenantName,
    enterpriseApiBaseUrl: acc.enterpriseApiBaseUrl,
    source: acc.source,
    enabled: acc.enabled,
    weight: acc.weight || 1,
    status: effectiveStatus,
    cooldownUntil: inCooldown ? acc.cooldownUntil : null,
    cooldownRemainingSec: inCooldown
      ? Math.ceil((new Date(acc.cooldownUntil).getTime() - now) / 1000)
      : 0,
    lastError: acc.lastError || null,
    tokenExpiresAt: acc.tokenExpiresAt || null,
    credits: acc.credits || null,
    requests: acc.requests || 0,
    errors: acc.errors || 0,
    tokens: acc.tokens || 0,
    note: acc.note || '',
    createdAt: acc.createdAt,
    lastUsedAt: acc.lastUsedAt,
  };
}

function getPoolSummary() {
  const sanitized = pool.accounts.map(sanitizeAccount);
  let totalCredits = 0;
  let usedCredits = 0;
  let remainingCredits = 0;
  let todayCredits = 0;
  let todayCallCount = 0;
  let monthCredits = 0;
  let monthCallCount = 0;

  for (const a of sanitized) {
    if (a.credits) {
      totalCredits += a.credits.total || 0;
      usedCredits += a.credits.used || 0;
      remainingCredits += a.credits.remaining || 0;
      todayCredits += a.credits.todayCredits || 0;
      todayCallCount += a.credits.todayCallCount || 0;
      monthCredits += a.credits.monthCredits || 0;
      monthCallCount += a.credits.monthCallCount || 0;
    }
  }

  return {
    settings: getPoolSettings(),
    summary: {
      totalAccounts: sanitized.length,
      healthyAccounts: sanitized.filter((a) => a.status === 'active').length,
      cooldownAccounts: sanitized.filter((a) => a.status === 'cooldown').length,
      expiredAccounts: sanitized.filter((a) => a.status === 'auth_expired').length,
      lowCreditAccounts: sanitized.filter((a) => a.status === 'low_credits').length,
      totalCredits: Math.round(totalCredits * 100) / 100,
      usedCredits: Math.round(usedCredits * 100) / 100,
      remainingCredits: Math.round(remainingCredits * 100) / 100,
      todayCredits: Math.round(todayCredits * 100) / 100,
      todayCallCount,
      monthCredits: Math.round(monthCredits * 100) / 100,
      monthCallCount,
    },
    accounts: sanitized,
  };
}

async function refreshAllCredits() {
  const results = await Promise.allSettled(
    pool.accounts.map((acc) => fetchCreditsForAccount(acc))
  );
  saveImmediate();
  return {
    refreshed: results.filter((r) => r.status === 'fulfilled' && r.value).length,
    total: pool.accounts.length,
  };
}

async function refreshSingleAccountCredits(id) {
  const acc = pool.accounts.find((a) => a.id === id);
  if (!acc) return null;
  await fetchCreditsForAccount(acc);
  await refreshGatewayToken(acc, false).catch(() => {});
  saveImmediate();
  return sanitizeAccount(acc);
}

/**
 * Returns candidate accounts ordered by the active scheduling strategy.
 */
function getOrderedCandidates(excludeIds = new Set()) {
  const now = Date.now();
  const eligible = pool.accounts.filter((a) => {
    if (excludeIds.has(a.id)) return false;
    if (!a.enabled) return false;
    if (a.status === 'auth_expired') return false;
    if (a.cooldownUntil && new Date(a.cooldownUntil).getTime() > now) return false;
    if (
      a.credits &&
      pool.minCreditsThreshold > 0 &&
      a.credits.remaining < pool.minCreditsThreshold
    ) {
      return false;
    }
    return true;
  });

  if (eligible.length <= 1) return eligible;

  const strategy = pool.strategy;

  if (strategy === 'highest_credits') {
    return [...eligible].sort(
      (a, b) => (b.credits?.remaining ?? 0) - (a.credits?.remaining ?? 0)
    );
  }

  if (strategy === 'least_used') {
    return [...eligible].sort((a, b) => (a.requests || 0) - (b.requests || 0));
  }

  if (strategy === 'weighted') {
    const expanded = [];
    for (const a of eligible) {
      const w = Math.max(1, Math.min(10, a.weight || 1));
      for (let i = 0; i < w; i++) expanded.push(a);
    }
    const startIdx = weightedCursor % expanded.length;
    weightedCursor = (weightedCursor + 1) % expanded.length;
    const first = expanded[startIdx];
    return [first, ...eligible.filter((a) => a.id !== first.id)];
  }

  // Default: round_robin
  const start = rrCursor % eligible.length;
  rrCursor = (rrCursor + 1) % eligible.length;
  return [...eligible.slice(start), ...eligible.slice(0, start)];
}

function markAccountCooldown(acc, reason, seconds) {
  const dur = seconds || pool.cooldownSeconds || 60;
  acc.status = 'cooldown';
  acc.cooldownUntil = new Date(Date.now() + dur * 1000).toISOString();
  acc.lastError = reason;
  acc.errors = (acc.errors || 0) + 1;
  scheduleSave();
}

function recordAccountSuccess(acc, tokens = 0) {
  if (!acc) return;
  acc.requests = (acc.requests || 0) + 1;
  acc.tokens = (acc.tokens || 0) + Math.max(0, Number(tokens) || 0);
  acc.lastUsedAt = new Date().toISOString();
  acc.lastError = null;
  if (acc.status === 'cooldown') {
    acc.status = 'active';
    acc.cooldownUntil = null;
  }
  scheduleSave();
}

async function sendDirectChatWithAccount(acc, openaiBody, signal) {
  const token = await refreshGatewayToken(acc, false);
  const payload = {
    ...openaiBody,
    extra_parameters: {
      ...(openaiBody.extra_parameters || {}),
      request_source: 'qianfan-desk',
      user_domain_id: acc.userId,
    },
  };

  const doCall = (tok) =>
    fetch(GATEWAY_CHAT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tok}`,
        'User-Agent': DEFAULT_UA,
        'X-Appbuilder-Dumate-Account-Id': acc.bceAccountId || '',
        'X-Dumate-Account-Id': acc.userId,
        'X-Dumate-Client-Type': 'desktop',
        'X-Dumate-Device-Id': acc.deviceId || makeDeviceId(acc.userId),
        'X-Dumate-Prd-Source': 'enterprise',
      },
      body: JSON.stringify(payload),
      signal,
    });

  let res = await doCall(token);
  // If 401, force-refresh user_token once and retry on same account
  if (res.status === 401 && !signal?.aborted) {
    const newTok = await refreshGatewayToken(acc, true);
    res = await doCall(newTok);
  }
  return res;
}

/**
 * Executes an OpenAI chat completion through the multi-account pool with
 * automatic failover on 429 / 401 / 5xx / network errors.
 * Returns { response, account } or null if no accounts exist in pool.
 */
async function executeWithPool(openaiBody, signal) {
  if (pool.accounts.length === 0) return null;

  const tried = new Set();
  const candidates = getOrderedCandidates(tried);
  if (candidates.length === 0) {
    const err = new Error(
      '账号池中暂无可用账号（可能全部已禁用、冷却中、额度不足或登录已过期），请前往「账号池与额度」检查。'
    );
    err.statusCode = 503;
    throw err;
  }

  let lastRes = null;
  let lastAcc = null;
  let lastErr = null;

  for (const acc of candidates) {
    tried.add(acc.id);
    lastAcc = acc;
    try {
      const res = await sendDirectChatWithAccount(acc, openaiBody, signal);
      if (res.ok) {
        return { response: res, account: acc };
      }

      // Rate limited -> cooldown and failover
      if (res.status === 429) {
        markAccountCooldown(acc, '触发上游限流 (429)', pool.cooldownSeconds);
        lastRes = res;
        continue;
      }

      // Auth expired even after refresh -> mark expired and failover
      if (res.status === 401 || res.status === 403) {
        acc.status = 'auth_expired';
        acc.lastError = `鉴权失败 (HTTP ${res.status})`;
        acc.errors = (acc.errors || 0) + 1;
        scheduleSave();
        lastRes = res;
        continue;
      }

      // 5xx -> brief cooldown & failover if another account exists
      if (res.status >= 500) {
        markAccountCooldown(acc, `上游服务异常 (HTTP ${res.status})`, Math.min(30, pool.cooldownSeconds));
        lastRes = res;
        continue;
      }

      // 400 / 404 etc. are client request errors — return directly without blaming account
      return { response: res, account: acc };
    } catch (err) {
      if (signal?.aborted) throw err;
      markAccountCooldown(acc, err.message, Math.min(30, pool.cooldownSeconds));
      lastErr = err;
    }
  }

  if (lastRes) {
    return { response: lastRes, account: lastAcc };
  }
  throw lastErr || new Error('账号池所有账号均调用失败');
}

async function testAccount(id) {
  const acc = pool.accounts.find((a) => a.id === id);
  if (!acc) return null;
  const t0 = Date.now();
  try {
    const res = await sendDirectChatWithAccount(acc, {
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'Reply OK' }],
      max_tokens: 16,
      stream: false,
    });
    const latencyMs = Date.now() - t0;
    const realModel = res.headers.get('x-dumate-gw-realmodel') || '';
    const txt = await res.text();
    if (res.ok) {
      recordAccountSuccess(acc, 0);
      await fetchCreditsForAccount(acc).catch(() => {});
    }
    return {
      ok: res.ok,
      status: res.status,
      latencyMs,
      realModel,
      preview: txt.slice(0, 180),
      account: sanitizeAccount(acc),
    };
  } catch (err) {
    return {
      ok: false,
      status: err.statusCode || 502,
      latencyMs: Date.now() - t0,
      realModel: '',
      preview: err.message,
      account: sanitizeAccount(acc),
    };
  }
}

let bgRefreshTimer = null;
function startBackgroundQuotaMonitor() {
  if (bgRefreshTimer) return;
  // Auto-sync local NeuMate on startup if pool is empty, else refresh credits
  (async () => {
    if (pool.accounts.length === 0) {
      await syncFromLocalNeuMate().catch(() => {});
    } else {
      await refreshAllCredits().catch(() => {});
    }
  })();

  bgRefreshTimer = setInterval(() => {
    refreshAllCredits().catch(() => {});
  }, 60 * 1000);
}

module.exports = {
  ACCOUNTS_PATH,
  syncFromLocalNeuMate,
  addManualAccount,
  updateAccount,
  deleteAccount,
  updatePoolSettings,
  getPoolSettings,
  getPoolSummary,
  refreshAllCredits,
  refreshSingleAccountCredits,
  executeWithPool,
  recordAccountSuccess,
  testAccount,
  startBackgroundQuotaMonitor,
};
