'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { URL } = require('url');
const {
  loadConfig,
  saveConfig,
  loadStats,
  scheduleSaveStats,
} = require('./config');
const {
  discoverUpstream,
  buildModelCatalog,
  resolveModelName,
} = require('./discovery');
const {
  anthropicToOpenAIRequest,
  openAIToAnthropicResponse,
  pipeOpenAIStreamToAnthropic,
} = require('./anthropic');
const keyStore = require('./keys');
const accountPool = require('./accounts');

let runtimeConfig = loadConfig();
const LISTEN_HOST = runtimeConfig.host;
const LISTEN_PORT = runtimeConfig.port;

const startedAt = Date.now();
let cachedUpstream = null;
let lastDiscoveryAt = 0;
let activeRequests = 0;
let stats = loadStats();
const recentLogs = []; // ring buffer, newest first
const MAX_LOGS = 150;
const modelTestCache = {}; // modelId -> { ok, status, latencyMs, realModel, displayName, preview, testedAt }

function getUpstream(forceRefresh = false) {
  const now = Date.now();
  // Refresh automatically if never discovered, forced, or stale > 30s while offline
  if (!cachedUpstream || forceRefresh || (!cachedUpstream.processAlive && now - lastDiscoveryAt > 10000)) {
    cachedUpstream = discoverUpstream();
    lastDiscoveryAt = now;
  }
  return cachedUpstream;
}

function getLocalLanIPs() {
  const ips = [];
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal) {
        ips.push(info.address);
      }
    }
  }
  return ips;
}

function recordRequest(entry) {
  recentLogs.unshift(entry);
  if (recentLogs.length > MAX_LOGS) recentLogs.length = MAX_LOGS;

  stats.totalRequests += 1;
  if (entry.status >= 200 && entry.status < 300) {
    stats.successRequests += 1;
  } else {
    stats.errorRequests += 1;
  }

  const promptT = entry.promptTokens || 0;
  const compT = entry.completionTokens || 0;
  const reasT = entry.reasoningTokens || 0;
  const totalT = entry.totalTokens || promptT + compT;

  stats.promptTokens += promptT;
  stats.completionTokens += compT;
  stats.reasoningTokens += reasT;
  stats.totalTokens += totalT;

  const modelKey = entry.resolvedModel || entry.requestedModel || 'unknown';
  if (!stats.byModel[modelKey]) {
    stats.byModel[modelKey] = {
      requests: 0,
      errors: 0,
      tokens: 0,
      totalLatencyMs: 0,
    };
  }
  const m = stats.byModel[modelKey];
  m.requests += 1;
  if (entry.status < 200 || entry.status >= 300) m.errors += 1;
  m.tokens += totalT;
  m.totalLatencyMs += entry.latencyMs || 0;

  scheduleSaveStats(stats);
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, x-api-key, anthropic-version, anthropic-beta'
  );
}

function sendJson(res, status, obj) {
  const payload = JSON.stringify(obj);
  setCorsHeaders(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function checkAdminAccess(req) {
  if (isLocalAdminRequest(req)) return true;
  const auth = keyStore.authenticateRequest(req, runtimeConfig.apiKey);
  return auth.ok && Boolean(auth.keyRecord);
}

function isLocalAdminRequest(req) {
  const addr = req.socket?.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function normalizeOpenAIRequest(body) {
  const out = { ...body };
  out.model = resolveModelName(body.model, runtimeConfig);

  if (Array.isArray(out.messages)) {
    out.messages = out.messages.map((m) => {
      if (!m || typeof m !== 'object') return m;
      const copy = { ...m };
      if (copy.role === 'developer') {
        copy.role = 'system';
      }
      if (copy.role === 'system' && Array.isArray(copy.content)) {
        copy.content = copy.content
          .map((p) => (typeof p === 'string' ? p : p?.text || ''))
          .join('\n');
      }
      return copy;
    });
  }

  return out;
}

/**
 * Routes chat completions through the multi-account pool first (direct with automatic failover &
 * token auto-refresh, works even with NeuMate desktop closed). Falls back to local dumate-main-server
 * only when the account pool is empty.
 * Returns { response, account }.
 */
async function fetchUpstreamChat(openaiBody, signal) {
  const poolResult = await accountPool.executeWithPool(openaiBody, signal);
  if (poolResult) {
    return poolResult;
  }

  let upstream = getUpstream(false);
  if (!upstream) upstream = getUpstream(true);
  if (!upstream) {
    const err = new Error(
      '账号池为空且本机 NeuMate (DuMate) 未运行。请前往「账号池与额度」导入账号，或先打开 NeuMate 客户端。'
    );
    err.statusCode = 503;
    throw err;
  }

  const doFetch = async (u) =>
    fetch(`${u.baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${u.apiKey || 'nokey'}`,
      },
      body: JSON.stringify(openaiBody),
      signal,
    });

  try {
    return { response: await doFetch(upstream), account: null };
  } catch (firstErr) {
    if (signal?.aborted) throw firstErr;
    const refreshed = getUpstream(true);
    if (refreshed && refreshed.baseURL !== upstream.baseURL) {
      console.log(`[discovery] Upstream port changed: ${upstream.baseURL} -> ${refreshed.baseURL}`);
      return { response: await doFetch(refreshed), account: null };
    }
    throw firstErr;
  }
}

async function handleChatCompletions(req, res, keyRecord) {
  let parsed;
  try {
    const raw = await readBody(req);
    parsed = JSON.parse(raw || '{}');
  } catch {
    return sendJson(res, 400, {
      error: { message: 'Invalid JSON request body', type: 'invalid_request_error' },
    });
  }

  const normalized = normalizeOpenAIRequest(parsed);
  const access = keyStore.checkModelAccess(keyRecord, parsed.model, normalized.model);
  if (!access.ok) {
    return sendJson(res, access.status, {
      error: { message: access.errorMessage, type: access.errorType },
    });
  }

  const keyName = keyRecord ? keyRecord.name : '匿名';
  const startTime = Date.now();
  const isStream = Boolean(normalized.stream);
  const ac = new AbortController();
  req.on('close', () => {
    if (!res.writableEnded) ac.abort();
  });

  activeRequests += 1;
  let upstreamRes;
  let usedAccount = null;
  try {
    const exec = await fetchUpstreamChat(normalized, ac.signal);
    upstreamRes = exec.response;
    usedAccount = exec.account;
  } catch (err) {
    activeRequests = Math.max(0, activeRequests - 1);
    if (ac.signal.aborted) return;
    recordRequest({
      id: `req_${Date.now().toString(36)}`,
      time: new Date().toISOString(),
      protocol: 'OpenAI',
      keyName,
      accountName: '-',
      requestedModel: parsed.model || runtimeConfig.defaultModel,
      resolvedModel: normalized.model,
      realModel: '',
      stream: isStream,
      status: err.statusCode || 502,
      latencyMs: Date.now() - startTime,
      error: err.message,
    });
    return sendJson(res, err.statusCode || 502, {
      error: { message: err.message, type: 'upstream_error' },
    });
  }

  const accountName = usedAccount ? usedAccount.displayName : '本机客户端';
  const realModel = upstreamRes.headers.get('x-dumate-gw-realmodel') || normalized.model;
  setCorsHeaders(res);
  const contentType = upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8';
  res.writeHead(upstreamRes.status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-cache, no-transform',
    'X-NeuMate-Real-Model': realModel,
    'X-NeuMate-Account': encodeURIComponent(accountName),
  });
  res.flushHeaders?.();

  let promptTokens = 0;
  let completionTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let errorSnippet = '';

  if (!upstreamRes.body) {
    activeRequests = Math.max(0, activeRequests - 1);
    res.end();
    return;
  }

  const reader = upstreamRes.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let sseTail = '';
  let nonStreamChunks = [];

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      if (!res.writableEnded) res.write(buf);

      const text = decoder.decode(buf, { stream: true });
      if (isStream) {
        sseTail = (sseTail + text).slice(-4096);
      } else if (nonStreamChunks.length < 32) {
        nonStreamChunks.push(text);
      }
    }
  } catch (err) {
    if (!ac.signal.aborted) {
      errorSnippet = err.message;
    }
  } finally {
    activeRequests = Math.max(0, activeRequests - 1);
    if (!res.writableEnded) res.end();

    try {
      if (isStream && upstreamRes.ok) {
        const matches = sseTail.match(/"usage"\s*:\s*\{[^}]*(?:\{[^}]*\}[^}]*)*\}/g);
        if (matches && matches.length > 0) {
          const uObj = JSON.parse(`{${matches[matches.length - 1]}}`).usage;
          promptTokens = uObj?.prompt_tokens || 0;
          completionTokens = uObj?.completion_tokens || 0;
          reasoningTokens = uObj?.completion_tokens_details?.reasoning_tokens || 0;
          totalTokens = uObj?.total_tokens || promptTokens + completionTokens;
        }
      } else {
        const full = nonStreamChunks.join('');
        const json = JSON.parse(full);
        if (json.usage) {
          promptTokens = json.usage.prompt_tokens || 0;
          completionTokens = json.usage.completion_tokens || 0;
          reasoningTokens = json.usage.completion_tokens_details?.reasoning_tokens || 0;
          totalTokens = json.usage.total_tokens || promptTokens + completionTokens;
        }
        if (!upstreamRes.ok) {
          errorSnippet = json?.error?.message || json?.error_message || full.slice(0, 180);
        }
      }
    } catch {
      // ignore usage parse failures
    }

    const latencyMs = Date.now() - startTime;
    keyStore.recordKeyUsage(keyRecord, totalTokens);
    if (upstreamRes.ok && usedAccount) {
      accountPool.recordAccountSuccess(usedAccount, totalTokens);
    }
    recordRequest({
      id: `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      time: new Date().toISOString(),
      protocol: 'OpenAI',
      keyName,
      accountName,
      requestedModel: parsed.model || runtimeConfig.defaultModel,
      resolvedModel: normalized.model,
      realModel,
      stream: isStream,
      status: upstreamRes.status,
      latencyMs,
      promptTokens,
      completionTokens,
      reasoningTokens,
      totalTokens,
      error: errorSnippet || undefined,
    });
  }
}

async function handleAnthropicMessages(req, res, keyRecord) {
  let parsed;
  try {
    const raw = await readBody(req);
    parsed = JSON.parse(raw || '{}');
  } catch {
    return sendJson(res, 400, {
      type: 'error',
      error: { type: 'invalid_request_error', message: 'Invalid JSON request body' },
    });
  }

  const resolvedModel = resolveModelName(parsed.model, runtimeConfig);
  const access = keyStore.checkModelAccess(keyRecord, parsed.model, resolvedModel);
  if (!access.ok) {
    return sendJson(res, access.status, {
      type: 'error',
      error: { type: access.errorType, message: access.errorMessage },
    });
  }

  const keyName = keyRecord ? keyRecord.name : '匿名';
  const openaiBody = anthropicToOpenAIRequest(parsed, resolvedModel);
  const startTime = Date.now();
  const isStream = Boolean(openaiBody.stream);
  const ac = new AbortController();
  req.on('close', () => {
    if (!res.writableEnded) ac.abort();
  });

  activeRequests += 1;
  let upstreamRes;
  let usedAccount = null;
  try {
    const exec = await fetchUpstreamChat(openaiBody, ac.signal);
    upstreamRes = exec.response;
    usedAccount = exec.account;
  } catch (err) {
    activeRequests = Math.max(0, activeRequests - 1);
    if (ac.signal.aborted) return;
    recordRequest({
      id: `req_${Date.now().toString(36)}`,
      time: new Date().toISOString(),
      protocol: 'Anthropic',
      keyName,
      accountName: '-',
      requestedModel: parsed.model || runtimeConfig.defaultModel,
      resolvedModel,
      realModel: '',
      stream: isStream,
      status: err.statusCode || 502,
      latencyMs: Date.now() - startTime,
      error: err.message,
    });
    return sendJson(res, err.statusCode || 502, {
      type: 'error',
      error: { type: 'api_error', message: err.message },
    });
  }

  const accountName = usedAccount ? usedAccount.displayName : '本机客户端';
  const realModel = upstreamRes.headers.get('x-dumate-gw-realmodel') || resolvedModel;

  if (!upstreamRes.ok) {
    const errText = await upstreamRes.text();
    activeRequests = Math.max(0, activeRequests - 1);
    recordRequest({
      id: `req_${Date.now().toString(36)}`,
      time: new Date().toISOString(),
      protocol: 'Anthropic',
      keyName,
      accountName,
      requestedModel: parsed.model || runtimeConfig.defaultModel,
      resolvedModel,
      realModel,
      stream: isStream,
      status: upstreamRes.status,
      latencyMs: Date.now() - startTime,
      error: errText.slice(0, 180),
    });
    return sendJson(res, upstreamRes.status, {
      type: 'error',
      error: { type: 'api_error', message: errText },
    });
  }

  if (isStream) {
    try {
      await pipeOpenAIStreamToAnthropic(upstreamRes, res, parsed.model || resolvedModel);
      keyStore.recordKeyUsage(keyRecord, 0);
      if (usedAccount) accountPool.recordAccountSuccess(usedAccount, 0);
      recordRequest({
        id: `req_${Date.now().toString(36)}`,
        time: new Date().toISOString(),
        protocol: 'Anthropic',
        keyName,
        accountName,
        requestedModel: parsed.model || runtimeConfig.defaultModel,
        resolvedModel,
        realModel,
        stream: true,
        status: 200,
        latencyMs: Date.now() - startTime,
      });
    } catch (err) {
      if (!ac.signal.aborted) {
        recordRequest({
          id: `req_${Date.now().toString(36)}`,
          time: new Date().toISOString(),
          protocol: 'Anthropic',
          keyName,
          accountName,
          requestedModel: parsed.model || runtimeConfig.defaultModel,
          resolvedModel,
          realModel,
          stream: true,
          status: 500,
          latencyMs: Date.now() - startTime,
          error: err.message,
        });
      }
    } finally {
      activeRequests = Math.max(0, activeRequests - 1);
    }
    return;
  }

  try {
    const data = await upstreamRes.json();
    const anthropicResp = openAIToAnthropicResponse(data, parsed.model || resolvedModel);
    const u = data?.usage || {};
    const totalTokens = u.total_tokens || (u.prompt_tokens || 0) + (u.completion_tokens || 0);
    keyStore.recordKeyUsage(keyRecord, totalTokens);
    if (usedAccount) accountPool.recordAccountSuccess(usedAccount, totalTokens);
    recordRequest({
      id: `req_${Date.now().toString(36)}`,
      time: new Date().toISOString(),
      protocol: 'Anthropic',
      keyName,
      accountName,
      requestedModel: parsed.model || runtimeConfig.defaultModel,
      resolvedModel,
      realModel,
      stream: false,
      status: 200,
      latencyMs: Date.now() - startTime,
      promptTokens: u.prompt_tokens || 0,
      completionTokens: u.completion_tokens || 0,
      reasoningTokens: u.completion_tokens_details?.reasoning_tokens || 0,
      totalTokens,
    });
    return sendJson(res, 200, anthropicResp);
  } finally {
    activeRequests = Math.max(0, activeRequests - 1);
  }
}

function handlePublicModels(req, res, urlObj, keyRecord) {
  const includeAll = urlObj.searchParams.get('all') === 'true' || urlObj.searchParams.get('all') === '1';
  const upstream = getUpstream(false);
  let models = buildModelCatalog(upstream?.rawModels, {
    includeAll,
    disabledModels: runtimeConfig.disabledModels,
  }).filter((m) => m.enabled);

  if (keyRecord && Array.isArray(keyRecord.allowedModels) && keyRecord.allowedModels.length > 0) {
    const allowSet = new Set(keyRecord.allowedModels.map((x) => x.toLowerCase()));
    models = models.filter((m) => allowSet.has(m.id.toLowerCase()));
  }

  return sendJson(res, 200, { object: 'list', data: models });
}

function handleSingleModel(res, modelId) {
  const upstream = getUpstream(false);
  const all = buildModelCatalog(upstream?.rawModels, {
    includeAll: true,
    disabledModels: runtimeConfig.disabledModels,
  });
  const resolved = resolveModelName(modelId, runtimeConfig);
  const found = all.find((m) => m.id === modelId || m.id === resolved);
  if (!found) {
    return sendJson(res, 404, {
      error: { message: `Model '${modelId}' not found`, type: 'invalid_request_error' },
    });
  }
  return sendJson(res, 200, found);
}

function handleHealth(res) {
  const upstream = getUpstream(false);
  const poolInfo = accountPool.getPoolSummary();
  const models = buildModelCatalog(upstream?.rawModels, {
    includeAll: false,
    disabledModels: runtimeConfig.disabledModels,
  }).filter((m) => m.enabled);
  const online = poolInfo.summary.healthyAccounts > 0 || Boolean(upstream && upstream.processAlive);
  return sendJson(res, online ? 200 : 503, {
    status: online ? 'ok' : 'no_available_upstream',
    proxy: `http://${LISTEN_HOST}:${LISTEN_PORT}`,
    openai_base_url: `http://127.0.0.1:${LISTEN_PORT}/v1`,
    anthropic_base_url: `http://127.0.0.1:${LISTEN_PORT}`,
    uptime_seconds: Math.floor((Date.now() - startedAt) / 1000),
    pool: poolInfo.summary,
    upstream: upstream
      ? {
          baseURL: upstream.baseURL,
          port: upstream.port,
          processAlive: upstream.processAlive,
          source: upstream.source,
          account: upstream.account,
        }
      : null,
    verified_models: models.map((m) => m.id),
  });
}

// ==================== Admin API for WebUI ====================

function handleAdminOverview(res) {
  const upstream = getUpstream(false);
  const poolInfo = accountPool.getPoolSummary();
  const catalog = buildModelCatalog(upstream?.rawModels, {
    includeAll: false,
    disabledModels: runtimeConfig.disabledModels,
  });
  const enabledCount = catalog.filter((m) => m.enabled).length;
  const totalRawCount = Object.keys(upstream?.rawModels || {}).length;
  const ks = keyStore.getStore();
  const firstActiveKey = ks.keys.find((k) => k.enabled) || ks.keys[0] || null;
  const effectiveOnline = poolInfo.summary.healthyAccounts > 0 || Boolean(upstream && upstream.processAlive);

  return sendJson(res, 200, {
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    listen: {
      host: LISTEN_HOST,
      port: LISTEN_PORT,
      lanIPs: getLocalLanIPs(),
      openaiBaseUrl: `http://127.0.0.1:${LISTEN_PORT}/v1`,
      anthropicBaseUrl: `http://127.0.0.1:${LISTEN_PORT}`,
    },
    authEnabled: Boolean(ks.requireKey || runtimeConfig.apiKey),
    requireKey: Boolean(ks.requireKey),
    apiKey: firstActiveKey?.key || runtimeConfig.apiKey || '',
    keysSummary: {
      total: ks.keys.length,
      enabled: ks.keys.filter((k) => k.enabled).length,
      requireKey: Boolean(ks.requireKey),
    },
    pool: poolInfo,
    upstream: upstream
      ? {
          online: effectiveOnline,
          localClientAlive: Boolean(upstream.processAlive),
          baseURL: upstream.baseURL,
          port: upstream.port,
          source: upstream.source,
          account: upstream.account,
        }
      : {
          online: effectiveOnline,
          localClientAlive: false,
          baseURL: null,
          port: null,
          source: null,
          account: null,
        },
    models: {
      verified: catalog.length,
      enabled: enabledCount,
      hidden: catalog.filter((m) => m.category === 'hidden').length,
      totalRaw: totalRawCount,
    },
    activeRequests,
    stats,
    config: runtimeConfig,
  });
}

function handleAdminModels(res, urlObj) {
  const includeAll = urlObj.searchParams.get('all') !== 'false';
  const upstream = getUpstream(false);
  const catalog = buildModelCatalog(upstream?.rawModels, {
    includeAll,
    disabledModels: runtimeConfig.disabledModels,
  }).map((m) => ({
    ...m,
    lastTest: modelTestCache[m.id] || null,
  }));
  return sendJson(res, 200, { data: catalog });
}

async function handleAdminTestModel(req, res) {
  let parsed;
  try {
    parsed = JSON.parse((await readBody(req)) || '{}');
  } catch {
    return sendJson(res, 400, { error: 'Invalid JSON' });
  }
  const modelId = parsed.model;
  if (!modelId) return sendJson(res, 400, { error: 'model is required' });

  const t0 = Date.now();
  try {
    const exec = await fetchUpstreamChat({
      model: modelId,
      messages: [{ role: 'user', content: 'Reply with OK' }],
      max_tokens: 24,
      stream: false,
    });
    const upstreamRes = exec.response;
    const latencyMs = Date.now() - t0;
    const realModel = upstreamRes.headers.get('x-dumate-gw-realmodel') || modelId;
    const displayName = upstreamRes.headers.get('x-dumate-gw-realmodel-displayname') || '';
    const txt = await upstreamRes.text();
    let preview = '';
    try {
      const j = JSON.parse(txt);
      preview =
        j?.choices?.[0]?.message?.content ||
        j?.choices?.[0]?.message?.reasoning_content ||
        j?.error?.message ||
        txt.slice(0, 120);
    } catch {
      preview = txt.slice(0, 120);
    }

    const result = {
      model: modelId,
      ok: upstreamRes.ok,
      status: upstreamRes.status,
      latencyMs,
      realModel,
      displayName,
      preview: String(preview).slice(0, 160),
      testedAt: new Date().toISOString(),
    };
    modelTestCache[modelId] = result;
    return sendJson(res, 200, result);
  } catch (err) {
    const result = {
      model: modelId,
      ok: false,
      status: err.statusCode || 502,
      latencyMs: Date.now() - t0,
      realModel: '',
      displayName: '',
      preview: err.message,
      testedAt: new Date().toISOString(),
    };
    modelTestCache[modelId] = result;
    return sendJson(res, 200, result);
  }
}

async function handleAdminSaveConfig(req, res) {
  let parsed;
  try {
    parsed = JSON.parse((await readBody(req)) || '{}');
  } catch {
    return sendJson(res, 400, { error: 'Invalid JSON' });
  }
  const prevHost = runtimeConfig.host;
  const prevPort = runtimeConfig.port;
  runtimeConfig = saveConfig({ ...runtimeConfig, ...parsed });
  const restartRequired = runtimeConfig.host !== prevHost || runtimeConfig.port !== prevPort;
  return sendJson(res, 200, {
    ok: true,
    restartRequired,
    config: runtimeConfig,
  });
}

function serveWebUI(res) {
  const indexPath = path.join(__dirname, 'public', 'index.html');
  try {
    const html = fs.readFileSync(indexPath, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
    res.end(html);
  } catch (err) {
    sendJson(res, 500, { error: `WebUI not found: ${err.message}` });
  }
}

const server = http.createServer(async (req, res) => {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const urlObj = new URL(req.url, `http://${req.headers.host || `${LISTEN_HOST}:${LISTEN_PORT}`}`);
  const pathname = urlObj.pathname.replace(/\/+$/, '') || '/';

  // WebUI Dashboard
  if (req.method === 'GET' && (pathname === '/' || pathname === '/ui' || pathname === '/dashboard')) {
    return serveWebUI(res);
  }

  // Health endpoint
  if (req.method === 'GET' && pathname === '/health') {
    return handleHealth(res);
  }

  // Admin APIs (local-only for security when LAN mode is enabled)
  if (pathname.startsWith('/admin/api/')) {
    if (!checkAdminAccess(req)) {
      return sendJson(res, 403, { error: 'Admin API requires local access or valid API key' });
    }

    if (req.method === 'GET' && pathname === '/admin/api/overview') {
      return handleAdminOverview(res);
    }
    if (req.method === 'POST' && pathname === '/admin/api/rediscover') {
      const u = getUpstream(true);
      return sendJson(res, 200, {
        online: Boolean(u && u.processAlive),
        baseURL: u?.baseURL || null,
        port: u?.port || null,
        account: u?.account || null,
      });
    }
    if (req.method === 'GET' && pathname === '/admin/api/models') {
      return handleAdminModels(res, urlObj);
    }
    if (req.method === 'POST' && pathname === '/admin/api/models/test') {
      return handleAdminTestModel(req, res);
    }
    if (req.method === 'GET' && pathname === '/admin/api/keys') {
      const ks = keyStore.getStore();
      return sendJson(res, 200, { requireKey: ks.requireKey, data: ks.keys });
    }
    if (req.method === 'POST' && pathname === '/admin/api/keys/policy') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const val = keyStore.setRequireKey(Boolean(body.requireKey));
        return sendJson(res, 200, { ok: true, requireKey: val });
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON' });
      }
    }
    if (req.method === 'POST' && pathname === '/admin/api/keys') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const created = keyStore.createKey(body);
        return sendJson(res, 201, { ok: true, data: created });
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
    }
    if ((req.method === 'PATCH' || req.method === 'PUT') && pathname.startsWith('/admin/api/keys/')) {
      const id = decodeURIComponent(pathname.slice('/admin/api/keys/'.length));
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const updated = keyStore.updateKey(id, body);
        if (!updated) return sendJson(res, 404, { error: 'Key not found' });
        return sendJson(res, 200, { ok: true, data: updated });
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
    }
    if (req.method === 'DELETE' && pathname.startsWith('/admin/api/keys/')) {
      const id = decodeURIComponent(pathname.slice('/admin/api/keys/'.length));
      const ok = keyStore.deleteKey(id);
      if (!ok) return sendJson(res, 404, { error: 'Key not found' });
      return sendJson(res, 200, { ok: true });
    }
    // ===== Account Pool & Real Credits Monitoring APIs =====
    if (req.method === 'GET' && pathname === '/admin/api/accounts') {
      return sendJson(res, 200, accountPool.getPoolSummary());
    }
    if (req.method === 'POST' && pathname === '/admin/api/accounts/sync-local') {
      try {
        const result = await accountPool.syncFromLocalNeuMate();
        return sendJson(res, 200, { ok: true, ...result, pool: accountPool.getPoolSummary() });
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }
    if (req.method === 'POST' && pathname === '/admin/api/accounts/refresh-all') {
      const result = await accountPool.refreshAllCredits();
      return sendJson(res, 200, { ok: true, ...result, pool: accountPool.getPoolSummary() });
    }
    if (req.method === 'POST' && pathname === '/admin/api/accounts/settings') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const settings = accountPool.updatePoolSettings(body);
        return sendJson(res, 200, { ok: true, settings });
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON' });
      }
    }
    if (req.method === 'POST' && pathname === '/admin/api/accounts') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const result = await accountPool.addManualAccount(body);
        return sendJson(res, 201, { ok: true, ...result });
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
    }
    if (req.method === 'POST' && /^\/admin\/api\/accounts\/[^/]+\/refresh$/.test(pathname)) {
      const id = decodeURIComponent(pathname.split('/')[4]);
      const acc = await accountPool.refreshSingleAccountCredits(id);
      if (!acc) return sendJson(res, 404, { error: 'Account not found' });
      return sendJson(res, 200, { ok: true, data: acc });
    }
    if (req.method === 'POST' && /^\/admin\/api\/accounts\/[^/]+\/test$/.test(pathname)) {
      const id = decodeURIComponent(pathname.split('/')[4]);
      const result = await accountPool.testAccount(id);
      if (!result) return sendJson(res, 404, { error: 'Account not found' });
      return sendJson(res, 200, result);
    }
    if ((req.method === 'PATCH' || req.method === 'PUT') && pathname.startsWith('/admin/api/accounts/')) {
      const id = decodeURIComponent(pathname.slice('/admin/api/accounts/'.length));
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const updated = accountPool.updateAccount(id, body);
        if (!updated) return sendJson(res, 404, { error: 'Account not found' });
        return sendJson(res, 200, { ok: true, data: updated });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }
    if (req.method === 'DELETE' && pathname.startsWith('/admin/api/accounts/')) {
      const id = decodeURIComponent(pathname.slice('/admin/api/accounts/'.length));
      const ok = accountPool.deleteAccount(id);
      if (!ok) return sendJson(res, 404, { error: 'Account not found' });
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && pathname === '/admin/api/logs') {
      return sendJson(res, 200, { data: recentLogs });
    }
    if (req.method === 'DELETE' && pathname === '/admin/api/logs') {
      recentLogs.length = 0;
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'DELETE' && pathname === '/admin/api/stats') {
      stats = {
        totalRequests: 0,
        successRequests: 0,
        errorRequests: 0,
        promptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        byModel: {},
      };
      scheduleSaveStats(stats);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && pathname === '/admin/api/config') {
      return sendJson(res, 200, runtimeConfig);
    }
    if (req.method === 'POST' && pathname === '/admin/api/config') {
      return handleAdminSaveConfig(req, res);
    }
    if (req.method === 'POST' && pathname === '/admin/api/shutdown') {
      sendJson(res, 200, { ok: true });
      setTimeout(() => process.exit(0), 200);
      return;
    }
    return sendJson(res, 404, { error: 'Unknown admin endpoint' });
  }

  // Public LLM proxy APIs (multi-key auth + quota + expiry)
  const auth = keyStore.authenticateRequest(req, runtimeConfig.apiKey);
  if (!auth.ok) {
    const isAnthropic = pathname === '/v1/messages' || pathname === '/messages';
    if (isAnthropic) {
      return sendJson(res, auth.status, {
        type: 'error',
        error: { type: auth.errorType, message: auth.errorMessage },
      });
    }
    return sendJson(res, auth.status, {
      error: { message: auth.errorMessage, type: auth.errorType },
    });
  }

  if (req.method === 'GET' && (pathname === '/v1/models' || pathname === '/models')) {
    return handlePublicModels(req, res, urlObj, auth.keyRecord);
  }

  if (req.method === 'GET' && (pathname.startsWith('/v1/models/') || pathname.startsWith('/models/'))) {
    const modelId = decodeURIComponent(pathname.replace(/^\/(v1\/)?models\//, ''));
    return handleSingleModel(res, modelId);
  }

  if (
    req.method === 'POST' &&
    (pathname === '/v1/chat/completions' || pathname === '/chat/completions')
  ) {
    return handleChatCompletions(req, res, auth.keyRecord);
  }

  if (req.method === 'POST' && (pathname === '/v1/messages' || pathname === '/messages')) {
    return handleAnthropicMessages(req, res, auth.keyRecord);
  }

  return sendJson(res, 404, {
    error: {
      message: `Route ${req.method} ${pathname} not found.`,
      type: 'invalid_request_error',
    },
  });
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  const upstream = getUpstream(true);
  accountPool.startBackgroundQuotaMonitor();
  console.log('============================================================');
  console.log('  NeuMate Local Reverse Proxy + WebUI');
  console.log('============================================================');
  console.log(`  WebUI Dashboard    : http://127.0.0.1:${LISTEN_PORT}`);
  console.log(`  OpenAI Base URL    : http://127.0.0.1:${LISTEN_PORT}/v1`);
  console.log(`  Anthropic Base URL : http://127.0.0.1:${LISTEN_PORT}`);
  console.log(`  API Key            : ${runtimeConfig.apiKey ? '(enabled)' : 'any (e.g. sk-neumate)'}`);
  if (upstream && upstream.processAlive) {
    console.log(`  Upstream Detected  : ${upstream.baseURL}`);
  } else {
    console.log('  Upstream Detected  : WAITING (please start NeuMate app)');
  }
  console.log('============================================================');
});
