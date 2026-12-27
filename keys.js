'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEYS_PATH = path.join(__dirname, 'keys.json');

function generateKeyString(prefix = 'sk-nm-') {
  return prefix + crypto.randomBytes(24).toString('hex');
}

function createDefaultStore() {
  const now = new Date().toISOString();
  return {
    // When false, requests without a matching key are still accepted (backward compatible),
    // while requests with a matching key are tracked & enforced.
    // When true, every request MUST carry a valid, enabled, non-expired, within-quota key.
    requireKey: false,
    keys: [
      {
        id: 'key_default',
        name: '默认本地令牌',
        key: generateKeyString('sk-nm-'),
        enabled: true,
        quotaLimit: 0, // 0 = unlimited tokens
        usedTokens: 0,
        usedRequests: 0,
        allowedModels: [], // empty = all models allowed
        expiresAt: null, // ISO string or null = never expires
        note: '系统初始化自动生成的默认令牌',
        createdAt: now,
        lastUsedAt: null,
      },
    ],
  };
}

let store = loadKeysStore();
let saveTimer = null;

function loadKeysStore() {
  try {
    if (fs.existsSync(KEYS_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(KEYS_PATH, 'utf8'));
      if (parsed && Array.isArray(parsed.keys)) {
        return {
          requireKey: Boolean(parsed.requireKey),
          keys: parsed.keys,
        };
      }
    }
  } catch {
    // fallback to default
  }
  const initial = createDefaultStore();
  try {
    fs.writeFileSync(KEYS_PATH, JSON.stringify(initial, null, 2), 'utf8');
  } catch {
    // ignore
  }
  return initial;
}

function saveImmediate() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    fs.writeFileSync(KEYS_PATH, JSON.stringify(store, null, 2), 'utf8');
  } catch {
    // ignore
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.writeFileSync(KEYS_PATH, JSON.stringify(store, null, 2), 'utf8');
    } catch {
      // ignore
    }
  }, 1000);
}

function getStore() {
  return store;
}

function setRequireKey(flag) {
  store.requireKey = Boolean(flag);
  saveImmediate();
  return store.requireKey;
}

function listKeys() {
  return store.keys;
}

function findByToken(token) {
  if (!token || typeof token !== 'string') return null;
  return store.keys.find((k) => k.key === token) || null;
}

function createKey(input = {}) {
  const name = String(input.name || '').trim() || `令牌-${store.keys.length + 1}`;
  let keyStr = String(input.key || '').trim();
  if (!keyStr) {
    keyStr = generateKeyString('sk-nm-');
  }
  if (store.keys.some((k) => k.key === keyStr)) {
    const err = new Error('该 API Key 字符串已存在，请更换或留空自动生成');
    err.statusCode = 409;
    throw err;
  }

  const quotaLimit = Math.max(0, parseInt(input.quotaLimit, 10) || 0);
  const allowedModels = Array.isArray(input.allowedModels)
    ? [...new Set(input.allowedModels.map((m) => String(m).trim()).filter(Boolean))]
    : [];
  let expiresAt = null;
  if (input.expiresAt) {
    const d = new Date(input.expiresAt);
    if (!Number.isNaN(d.getTime())) expiresAt = d.toISOString();
  }

  const record = {
    id: 'key_' + crypto.randomBytes(6).toString('hex'),
    name,
    key: keyStr,
    enabled: input.enabled !== false,
    quotaLimit,
    usedTokens: 0,
    usedRequests: 0,
    allowedModels,
    expiresAt,
    note: String(input.note || '').trim().slice(0, 200),
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
  };

  store.keys.unshift(record);
  saveImmediate();
  return record;
}

function updateKey(id, patch = {}) {
  const item = store.keys.find((k) => k.id === id);
  if (!item) return null;

  if (patch.name !== undefined) {
    const n = String(patch.name).trim();
    if (n) item.name = n;
  }
  if (patch.key !== undefined) {
    const k = String(patch.key).trim();
    if (k && k !== item.key) {
      if (store.keys.some((x) => x.id !== id && x.key === k)) {
        const err = new Error('该 API Key 字符串已存在');
        err.statusCode = 409;
        throw err;
      }
      item.key = k;
    }
  }
  if (patch.enabled !== undefined) item.enabled = Boolean(patch.enabled);
  if (patch.quotaLimit !== undefined) {
    item.quotaLimit = Math.max(0, parseInt(patch.quotaLimit, 10) || 0);
  }
  if (patch.resetUsage === true) {
    item.usedTokens = 0;
    item.usedRequests = 0;
  }
  if (patch.allowedModels !== undefined) {
    item.allowedModels = Array.isArray(patch.allowedModels)
      ? [...new Set(patch.allowedModels.map((m) => String(m).trim()).filter(Boolean))]
      : [];
  }
  if (patch.expiresAt !== undefined) {
    if (!patch.expiresAt) {
      item.expiresAt = null;
    } else {
      const d = new Date(patch.expiresAt);
      item.expiresAt = Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
  }
  if (patch.note !== undefined) {
    item.note = String(patch.note || '').trim().slice(0, 200);
  }

  saveImmediate();
  return item;
}

function deleteKey(id) {
  const idx = store.keys.findIndex((k) => k.id === id);
  if (idx === -1) return false;
  store.keys.splice(idx, 1);
  saveImmediate();
  return true;
}

function extractTokenFromRequest(req) {
  const auth = req.headers['authorization'] || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const xKey = req.headers['x-api-key'];
  if (typeof xKey === 'string' && xKey.trim()) {
    return xKey.trim();
  }
  return '';
}

/**
 * Authenticates an incoming API request against the multi-key store (plus legacy config.apiKey).
 * Returns { ok, status?, errorType?, errorMessage?, keyRecord? }
 */
function authenticateRequest(req, legacyApiKey = '') {
  const token = extractTokenFromRequest(req);
  const matched = findByToken(token);

  if (matched) {
    if (!matched.enabled) {
      return {
        ok: false,
        status: 403,
        errorType: 'authentication_error',
        errorMessage: `令牌「${matched.name}」已被禁用`,
      };
    }
    if (matched.expiresAt && Date.now() > new Date(matched.expiresAt).getTime()) {
      return {
        ok: false,
        status: 403,
        errorType: 'authentication_error',
        errorMessage: `令牌「${matched.name}」已过期`,
      };
    }
    if (matched.quotaLimit > 0 && matched.usedTokens >= matched.quotaLimit) {
      return {
        ok: false,
        status: 429,
        errorType: 'insufficient_quota',
        errorMessage: `令牌「${matched.name}」额度已耗尽 (${matched.usedTokens}/${matched.quotaLimit} tokens)`,
      };
    }
    return { ok: true, keyRecord: matched };
  }

  // Legacy single key in config.json (if user set one)
  if (legacyApiKey && token === legacyApiKey) {
    return { ok: true, keyRecord: { id: 'legacy', name: '全局主密钥', allowedModels: [] } };
  }

  // Strict key mode or legacy apiKey configured
  if (store.requireKey || legacyApiKey) {
    return {
      ok: false,
      status: 401,
      errorType: 'authentication_error',
      errorMessage: token
        ? '无效的 API Key，请在 WebUI「API 令牌」页面检查或创建令牌'
        : '缺少 API Key，请在 Authorization Bearer 或 x-api-key 请求头中提供令牌',
    };
  }

  // Open mode (no strict auth): allow request anonymously
  return { ok: true, keyRecord: null };
}

function checkModelAccess(keyRecord, requestedModel, resolvedModel) {
  if (!keyRecord || !Array.isArray(keyRecord.allowedModels) || keyRecord.allowedModels.length === 0) {
    return { ok: true };
  }
  const allowed = new Set(keyRecord.allowedModels.map((m) => m.toLowerCase()));
  if (
    allowed.has(String(requestedModel || '').toLowerCase()) ||
    allowed.has(String(resolvedModel || '').toLowerCase())
  ) {
    return { ok: true };
  }
  return {
    ok: false,
    status: 403,
    errorType: 'permission_error',
    errorMessage: `令牌「${keyRecord.name}」无权访问模型 ${resolvedModel}（允许列表：${keyRecord.allowedModels.join(', ')}）`,
  };
}

function recordKeyUsage(keyRecord, tokens = 0) {
  if (!keyRecord || !keyRecord.id || keyRecord.id === 'legacy') return;
  const target = store.keys.find((k) => k.id === keyRecord.id);
  if (!target) return;
  target.usedRequests = (target.usedRequests || 0) + 1;
  target.usedTokens = (target.usedTokens || 0) + Math.max(0, Number(tokens) || 0);
  target.lastUsedAt = new Date().toISOString();
  scheduleSave();
}

module.exports = {
  KEYS_PATH,
  generateKeyString,
  getStore,
  setRequireKey,
  listKeys,
  createKey,
  updateKey,
  deleteKey,
  authenticateRequest,
  checkModelAccess,
  recordKeyUsage,
};
