'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');

// Verified working models and metadata/aliases
// category: 'ui' (shown in NeuMate UI) | 'hidden' (unlocked hidden models) | 'auto' (smart router)
const VERIFIED_MODELS = [
  { id: 'qwen4-max', name: 'Qwen4-Max', owned_by: 'alibaba', category: 'ui', aliases: ['qwen-4-max', 'qwen4'] },
  { id: 'glm-54', name: 'GLM-5.4', owned_by: 'zhipu', category: 'ui', aliases: ['glm-5.4'] },
  { id: 'kimi-k3.2-flash', name: 'Kimi K3.2 Flash', owned_by: 'moonshot', category: 'ui', aliases: ['kimi-k32-flash'] },
  { id: 'minimax-m4', name: 'MiniMax-M4', owned_by: 'minimax', category: 'ui', aliases: ['minimax'] },
  { id: 'ernie-v55-flash-preview', name: 'ERNIE-5.5 Flash Preview', owned_by: 'baidu', category: 'ui', aliases: ['ernie-5.5-flash-preview', 'ernie-5.5'] },
  { id: 'deepseek-v4-pro', name: 'DeepSeek-V4 Pro', owned_by: 'deepseek', category: 'hidden', aliases: ['deepseek-v4'] },
  { id: 'deepseek-v41-flash', name: 'DeepSeek-V4.1 Flash', owned_by: 'deepseek', category: 'hidden', aliases: ['deepseek-v4.1-flash'] },
  { id: 'model-text', name: 'DeepSeek-V4.1 Flash (Latest)', owned_by: 'deepseek', category: 'hidden', aliases: ['deepseek-v4.1-latest'] },
  { id: 'kimi-k31', name: 'Kimi-K3.1 Pro', owned_by: 'moonshot', category: 'hidden', aliases: ['kimi-k3.1', 'kimi-k3.1-pro'] },
  { id: 'glm-53', name: 'GLM-5.3', owned_by: 'zhipu', category: 'hidden', aliases: ['glm-5.3'] },
  { id: 'glm-53-flash', name: 'GLM-5.3 Flash', owned_by: 'zhipu', category: 'hidden', aliases: ['glm-5.3-flash'] },
  { id: 'qwen3.8-max', name: 'Qwen-3.8 Max', owned_by: 'alibaba', category: 'hidden', aliases: ['qwen38-max'] },
  { id: 'qwen38-flash', name: 'Qwen-3.8 Flash', owned_by: 'alibaba', category: 'hidden', aliases: ['qwen3.8-flash'] },
  { id: 'doubao-seed-2-0-pro', name: 'Doubao Seed 2.0 Pro', owned_by: 'bytedance', category: 'hidden', aliases: ['doubao-seed-2.0-pro'] },
  { id: 'dm-auto-model/text.L2', name: 'Auto (L2 -> Qwen4-Max)', owned_by: 'neumate', category: 'auto', aliases: ['auto', 'auto-l2'] },
  { id: 'dm-auto-model/text.L1', name: 'Auto (L1 -> Kimi-K3.1 Pro)', owned_by: 'neumate', category: 'auto', aliases: ['auto-l1'] },
];

const MODEL_ALIASES = new Map();
for (const m of VERIFIED_MODELS) {
  for (const alias of m.aliases || []) {
    MODEL_ALIASES.set(alias.toLowerCase(), m.id);
  }
}

function getAppDataRoot() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'qianfan-desktop-app');
}

function getXdgRoot() {
  if (process.env.NEUMATE_XDG_DIR) {
    return process.env.NEUMATE_XDG_DIR;
  }
  return path.join(getAppDataRoot(), 'qianfan_desk_xdg');
}

/**
 * Reads safe, non-secret account profile display metadata from NeuMate's auth.json
 * (never touches cookies or tokens).
 */
function readAccountProfile() {
  try {
    const authPath = path.join(getAppDataRoot(), 'auth.json');
    if (!fs.existsSync(authPath)) return null;
    const json = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    const profiles = Array.isArray(json.accountProfiles) ? json.accountProfiles : [];
    const active =
      profiles.find((p) => p.profileId === json.activeProfileId) || profiles[0] || null;
    if (!active) return null;
    return {
      displayName: active.displayName || null,
      tenantName: active.tenantName || null,
      loginType: active.loginType || json.activeProviderType || 'enterprise',
      enterpriseApiBaseUrl: active.enterpriseApiBaseUrl || json.enterpriseApiBaseUrl || null,
      bceUserId: active.bceUserId || null,
      lastLogin: active.lastSuccessfulLoginAt || active.lastLogin || null,
    };
  } catch {
    return null;
  }
}

function findOpencodeConfigFiles() {
  const root = getXdgRoot();
  if (!fs.existsSync(root)) return [];
  const results = [];
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const cfgPath = path.join(root, entry.name, 'config', 'opencode', 'opencode.json');
    try {
      const stat = fs.statSync(cfgPath);
      results.push({ path: cfgPath, mtimeMs: stat.mtimeMs, userId: entry.name });
    } catch {
      // ignore missing config
    }
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

function readUpstreamFromOpencodeConfig() {
  const files = findOpencodeConfigFiles();
  for (const f of files) {
    try {
      const raw = fs.readFileSync(f.path, 'utf8');
      const json = JSON.parse(raw);
      const qf = json?.provider?.QianfanPersonalQuota;
      const baseURL = qf?.options?.baseURL;
      const apiKey = qf?.options?.apiKey || 'nokey';
      if (baseURL && typeof baseURL === 'string') {
        return {
          baseURL: baseURL.replace(/\/+$/, ''),
          apiKey,
          source: f.path,
          userId: f.userId,
          rawModels: qf.models || {},
        };
      }
    } catch {
      // ignore parse errors
    }
  }
  return null;
}

function readUpstreamFromProcess() {
  if (process.platform !== 'win32') return null;
  try {
    const cmd =
      'powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name=\'dumate-main-server.exe\'\\" | Select-Object -ExpandProperty CommandLine"';
    const out = execSync(cmd, { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!out) return null;
    const portMatch = out.match(/--port=(\d+)/);
    const hostMatch = out.match(/--hostname=([^\s]+)/);
    if (portMatch) {
      const host = hostMatch ? hostMatch[1] : '127.0.0.1';
      return {
        baseURL: `http://${host}:${portMatch[1]}/api/qianfanproxy/v1`,
        port: parseInt(portMatch[1], 10),
        apiKey: 'nokey',
        source: 'process:dumate-main-server.exe',
        userId: null,
        rawModels: {},
        processAlive: true,
      };
    }
  } catch {
    // ignore process inspection errors
  }
  return null;
}

function discoverUpstream() {
  const account = readAccountProfile();

  if (process.env.NEUMATE_UPSTREAM_URL) {
    const cfg = readUpstreamFromOpencodeConfig();
    return {
      baseURL: process.env.NEUMATE_UPSTREAM_URL.replace(/\/+$/, ''),
      apiKey: process.env.NEUMATE_UPSTREAM_KEY || 'nokey',
      source: 'env:NEUMATE_UPSTREAM_URL',
      userId: cfg?.userId || account?.bceUserId || null,
      rawModels: cfg?.rawModels || {},
      processAlive: true,
      account,
    };
  }

  const cfg = readUpstreamFromOpencodeConfig();
  const proc = readUpstreamFromProcess();

  if (proc && cfg) {
    return {
      ...cfg,
      baseURL: proc.baseURL,
      port: proc.port,
      source: 'dumate-main-server.exe',
      processAlive: true,
      account,
    };
  }
  if (proc) {
    return { ...proc, account };
  }
  if (cfg) {
    const m = cfg.baseURL.match(/:(\d+)/);
    return {
      ...cfg,
      port: m ? parseInt(m[1], 10) : null,
      processAlive: false,
      account,
    };
  }
  return null;
}

function buildModelCatalog(rawModels = {}, options = {}) {
  const { includeAll = false, disabledModels = [] } = options;
  const disabledSet = new Set(disabledModels);
  const created = Math.floor(Date.now() / 1000);
  const seen = new Set();
  const list = [];

  for (const vm of VERIFIED_MODELS) {
    seen.add(vm.id);
    const raw = rawModels[vm.id] || {};
    list.push({
      id: vm.id,
      object: 'model',
      created,
      owned_by: vm.owned_by,
      display_name: vm.name,
      category: vm.category,
      aliases: vm.aliases || [],
      verified: true,
      enabled: !disabledSet.has(vm.id),
      context_length: raw?.limit?.input || undefined,
      max_output_tokens: raw?.limit?.output || undefined,
      modalities: raw?.modalities || undefined,
      thinking: raw?.thinking || undefined,
    });
  }

  if (includeAll && rawModels && typeof rawModels === 'object') {
    for (const [id, raw] of Object.entries(rawModels)) {
      if (seen.has(id)) continue;
      seen.add(id);
      list.push({
        id,
        object: 'model',
        created,
        owned_by: 'neumate',
        display_name: id,
        category: 'raw',
        aliases: [],
        verified: false,
        enabled: !disabledSet.has(id),
        context_length: raw?.limit?.input || undefined,
        max_output_tokens: raw?.limit?.output || undefined,
        modalities: raw?.modalities || undefined,
        thinking: raw?.thinking || undefined,
      });
    }
  }

  return list;
}

function resolveModelName(model, cfg = {}) {
  const defaultModel = cfg.defaultModel || 'qwen4-max';
  if (!model || typeof model !== 'string') {
    return defaultModel;
  }
  const trimmed = model.trim();
  const lower = trimmed.toLowerCase();

  // 1. User custom aliases (highest priority)
  if (cfg.customAliases && typeof cfg.customAliases === 'object') {
    for (const [alias, target] of Object.entries(cfg.customAliases)) {
      if (alias.toLowerCase() === lower && target) {
        return target;
      }
    }
  }

  // 2. Built-in aliases
  if (MODEL_ALIASES.has(lower)) {
    return MODEL_ALIASES.get(lower);
  }

  // 3. Claude Code / Anthropic model mapping
  if (lower.startsWith('claude-')) {
    const map = cfg.claudeModelMap || {};
    if (lower.includes('haiku')) return process.env.NEUMATE_CLAUDE_FAST_MODEL || map.haiku || 'kimi-k3.2-flash';
    if (lower.includes('opus')) return process.env.NEUMATE_CLAUDE_OPUS_MODEL || map.opus || 'deepseek-v4-pro';
    return process.env.NEUMATE_CLAUDE_DEFAULT_MODEL || map.sonnet || 'qwen4-max';
  }

  return trimmed;
}

module.exports = {
  VERIFIED_MODELS,
  discoverUpstream,
  readAccountProfile,
  buildModelCatalog,
  resolveModelName,
};
