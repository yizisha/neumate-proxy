'use strict';

const fs = require('fs');
const path = require('path');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const STATS_PATH = path.join(__dirname, 'stats.json');

const DEFAULT_CONFIG = {
  host: '127.0.0.1',
  port: 18765,
  apiKey: '',
  defaultModel: 'qwen4-max',
  autoOpenWebUI: true,
  claudeModelMap: {
    opus: 'deepseek-v4-pro',
    sonnet: 'qwen4-max',
    haiku: 'kimi-k3.2-flash',
  },
  customAliases: {
    'gpt-4o': 'qwen4-max',
    'gpt-4o-mini': 'kimi-k3.2-flash',
    'o3': 'deepseek-v4-pro',
  },
  disabledModels: [],
};

function loadConfig() {
  let fileCfg = {};
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    }
  } catch {
    fileCfg = {};
  }

  const merged = {
    ...DEFAULT_CONFIG,
    ...fileCfg,
    claudeModelMap: {
      ...DEFAULT_CONFIG.claudeModelMap,
      ...(fileCfg.claudeModelMap || {}),
    },
    customAliases: {
      ...DEFAULT_CONFIG.customAliases,
      ...(fileCfg.customAliases || {}),
    },
    disabledModels: Array.isArray(fileCfg.disabledModels)
      ? fileCfg.disabledModels
      : [...DEFAULT_CONFIG.disabledModels],
  };

  // Environment overrides
  if (process.env.HOST) merged.host = process.env.HOST;
  if (process.env.PORT) merged.port = parseInt(process.env.PORT, 10) || merged.port;
  if (process.env.PROXY_API_KEY) merged.apiKey = process.env.PROXY_API_KEY;
  if (process.env.DEFAULT_MODEL) merged.defaultModel = process.env.DEFAULT_MODEL;

  return merged;
}

function saveConfig(next) {
  const sanitized = {
    host: next.host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1',
    port: Math.min(65535, Math.max(1024, parseInt(next.port, 10) || 18765)),
    apiKey: typeof next.apiKey === 'string' ? next.apiKey.trim() : '',
    defaultModel: typeof next.defaultModel === 'string' && next.defaultModel.trim()
      ? next.defaultModel.trim()
      : 'qwen4-max',
    autoOpenWebUI: next.autoOpenWebUI !== false,
    claudeModelMap: {
      opus: next.claudeModelMap?.opus || 'deepseek-v4-pro',
      sonnet: next.claudeModelMap?.sonnet || 'qwen4-max',
      haiku: next.claudeModelMap?.haiku || 'kimi-k3.2-flash',
    },
    customAliases:
      next.customAliases && typeof next.customAliases === 'object' && !Array.isArray(next.customAliases)
        ? Object.fromEntries(
            Object.entries(next.customAliases)
              .map(([k, v]) => [String(k).trim(), String(v).trim()])
              .filter(([k, v]) => k && v)
          )
        : {},
    disabledModels: Array.isArray(next.disabledModels)
      ? [...new Set(next.disabledModels.map(String))]
      : [],
  };

  fs.writeFileSync(CONFIG_PATH, JSON.stringify(sanitized, null, 2), 'utf8');
  return sanitized;
}

function loadStats() {
  const empty = {
    totalRequests: 0,
    successRequests: 0,
    errorRequests: 0,
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    byModel: {},
  };
  try {
    if (fs.existsSync(STATS_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
      return { ...empty, ...parsed, byModel: parsed.byModel || {} };
    }
  } catch {
    // ignore corrupt stats
  }
  return empty;
}

let saveStatsTimer = null;
function scheduleSaveStats(stats) {
  if (saveStatsTimer) return;
  saveStatsTimer = setTimeout(() => {
    saveStatsTimer = null;
    try {
      fs.writeFileSync(STATS_PATH, JSON.stringify(stats, null, 2), 'utf8');
    } catch {
      // ignore write errors
    }
  }, 1500);
}

module.exports = {
  CONFIG_PATH,
  STATS_PATH,
  DEFAULT_CONFIG,
  loadConfig,
  saveConfig,
  loadStats,
  scheduleSaveStats,
};
