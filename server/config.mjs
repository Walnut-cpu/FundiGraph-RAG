import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

export const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function resolveConfigDir() {
  if (process.env.FUNDIGRAPH_CONFIG_DIR) {
    return process.env.FUNDIGRAPH_CONFIG_DIR;
  }
  return path.join(
    process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"),
    "FundiGraph"
  );
}

const configDir = resolveConfigDir();
const configFile = path.join(configDir, "config.json");
const legacyLlmFile = path.join(configDir, "llm-config.json");

export const PROVIDER_DEFS = {
  openai: {
    id: "openai",
    label: "OpenAI GPT",
    shortLabel: "GPT",
    description: "OpenAI 官方 GPT 模型（gpt-4o / gpt-4.1 / gpt-5 等）",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o",
    apiKeyEnv: "OPENAI_API_KEY",
    baseUrlEnv: "OPENAI_BASE_URL",
    modelEnv: "OPENAI_MODEL",
    fallbackModels: [
      { id: "gpt-4o", name: "GPT-4o", description: "旗舰多模态对话模型" },
      { id: "gpt-4o-mini", name: "GPT-4o mini", description: "轻量快速、成本低" },
      { id: "gpt-4.1", name: "GPT-4.1", description: "长上下文与指令遵循更强" },
      { id: "gpt-4.1-mini", name: "GPT-4.1 mini", description: "均衡速度与质量" },
      { id: "gpt-5", name: "GPT-5", description: "新一代推理对话模型" },
      { id: "gpt-5-mini", name: "GPT-5 mini", description: "新一代轻量模型" },
      { id: "o4-mini", name: "o4-mini", description: "轻量推理模型" }
    ]
  },
  deepseek: {
    id: "deepseek",
    label: "DeepSeek",
    shortLabel: "DeepSeek",
    description: "DeepSeek 开放平台（OpenAI 兼容接口）",
    defaultBaseUrl: "https://api.deepseek.com",
    defaultModel: "deepseek-chat",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    baseUrlEnv: "DEEPSEEK_BASE_URL",
    modelEnv: "DEEPSEEK_MODEL",
    fallbackModels: [
      { id: "deepseek-chat", name: "DeepSeek Chat", description: "通用对话模型" },
      { id: "deepseek-reasoner", name: "DeepSeek Reasoner", description: "复杂推理分析" }
    ]
  }
};

export const PROVIDER_IDS = Object.keys(PROVIDER_DEFS);

export const DEFAULT_NEO4J = {
  uri: "neo4j://localhost:7687",
  username: "neo4j",
  password: "",
  database: "neo4j"
};

function defaultConfig() {
  return {
    llm: {
      activeProvider: "openai",
      providers: Object.fromEntries(
        PROVIDER_IDS.map((id) => [
          id,
          {
            apiKey: "",
            baseUrl: PROVIDER_DEFS[id].defaultBaseUrl,
            model: PROVIDER_DEFS[id].defaultModel
          }
        ])
      )
    },
    neo4j: { ...DEFAULT_NEO4J }
  };
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function readStoredConfig() {
  const stored = readJsonFile(configFile);
  return stored && typeof stored === "object" ? stored : {};
}

function readLegacyLlmConfig() {
  const legacy = readJsonFile(legacyLlmFile);
  return legacy && typeof legacy === "object" ? legacy : null;
}

export function normalizeBaseUrl(value, fallback) {
  let url = String(value || "").trim();
  if (!url) {
    url = fallback;
  }
  url = url.replace(/\/+$/, "");
  url = url.replace(/\/chat\/completions$/i, "");
  return url;
}

/**
 * Effective configuration: defaults <- stored config.json <- legacy llm-config.json <- env vars.
 * API keys and the Neo4j password never leave the server except through masked helpers.
 */
export function getConfig() {
  const config = defaultConfig();
  const stored = readStoredConfig();
  const legacy = readLegacyLlmConfig();

  for (const id of PROVIDER_IDS) {
    const storedProvider = stored.llm?.providers?.[id];
    if (storedProvider && typeof storedProvider === "object") {
      config.llm.providers[id] = {
        apiKey: String(storedProvider.apiKey || ""),
        baseUrl: normalizeBaseUrl(storedProvider.baseUrl, PROVIDER_DEFS[id].defaultBaseUrl),
        model: String(storedProvider.model || PROVIDER_DEFS[id].defaultModel)
      };
    }
    if (stored.llm?.activeProvider && PROVIDER_IDS.includes(stored.llm.activeProvider)) {
      config.llm.activeProvider = stored.llm.activeProvider;
    }
  }

  // Legacy single-provider DeepSeek config written by "配置 DeepSeek.bat".
  if (legacy && legacy.apiKey) {
    const legacyProvider = PROVIDER_IDS.includes(legacy.provider) ? legacy.provider : "deepseek";
    if (!config.llm.providers[legacyProvider].apiKey) {
      config.llm.providers[legacyProvider].apiKey = String(legacy.apiKey);
    }
    if (legacy.baseUrl && !stored.llm?.providers?.[legacyProvider]?.baseUrl) {
      config.llm.providers[legacyProvider].baseUrl = normalizeBaseUrl(
        legacy.baseUrl,
        PROVIDER_DEFS[legacyProvider].defaultBaseUrl
      );
    }
  }

  for (const id of PROVIDER_IDS) {
    const def = PROVIDER_DEFS[id];
    const provider = config.llm.providers[id];
    if (process.env[def.apiKeyEnv]) {
      provider.apiKey = String(process.env[def.apiKeyEnv]).trim();
    }
    if (process.env[def.baseUrlEnv]) {
      provider.baseUrl = normalizeBaseUrl(process.env[def.baseUrlEnv], def.defaultBaseUrl);
    }
    if (process.env[def.modelEnv]) {
      provider.model = String(process.env[def.modelEnv]).trim();
    }
  }

  const storedNeo4j = stored.neo4j && typeof stored.neo4j === "object" ? stored.neo4j : {};
  config.neo4j = {
    uri: String(process.env.NEO4J_URI || storedNeo4j.uri || DEFAULT_NEO4J.uri).trim(),
    username: String(process.env.NEO4J_USERNAME || storedNeo4j.username || DEFAULT_NEO4J.username).trim(),
    password: String(process.env.NEO4J_PASSWORD ?? storedNeo4j.password ?? ""),
    database: String(process.env.NEO4J_DATABASE || storedNeo4j.database || DEFAULT_NEO4J.database).trim()
  };

  return config;
}

export function getProviderConfig(providerId) {
  const id = PROVIDER_IDS.includes(providerId) ? providerId : "openai";
  const config = getConfig();
  return {
    ...PROVIDER_DEFS[id],
    ...config.llm.providers[id],
    id,
    configured: Boolean(config.llm.providers[id].apiKey)
  };
}

export function getNeo4jConfig() {
  const config = getConfig().neo4j;
  return {
    ...config,
    configured: Boolean(config.uri && config.username && config.password)
  };
}

export function maskSecret(secret) {
  const value = String(secret || "");
  if (!value) {
    return "";
  }
  if (value.length <= 8) {
    return `${value.slice(0, 2)}****`;
  }
  return `${value.slice(0, 4)}****${value.slice(-4)}`;
}

export function publicConfig() {
  const config = getConfig();
  const providers = {};
  for (const id of PROVIDER_IDS) {
    const def = PROVIDER_DEFS[id];
    const provider = config.llm.providers[id];
    providers[id] = {
      id,
      label: def.label,
      shortLabel: def.shortLabel,
      description: def.description,
      baseUrl: provider.baseUrl,
      model: provider.model,
      configured: Boolean(provider.apiKey),
      apiKeyPreview: maskSecret(provider.apiKey),
      apiKeyEnv: def.apiKeyEnv
    };
  }
  return {
    llm: {
      activeProvider: config.llm.activeProvider,
      providers
    },
    neo4j: {
      uri: config.neo4j.uri,
      username: config.neo4j.username,
      database: config.neo4j.database,
      configured: Boolean(config.neo4j.uri && config.neo4j.username && config.neo4j.password),
      hasPassword: Boolean(config.neo4j.password),
      passwordPreview: maskSecret(config.neo4j.password)
    }
  };
}

function writeStoredConfig(stored) {
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify(stored, null, 2), { encoding: "utf8", mode: 0o600 });
}

/**
 * Update one LLM provider. Empty apiKey keeps the existing key unless clearKey is true.
 */
export function updateProviderConfig(providerId, patch = {}) {
  if (!PROVIDER_IDS.includes(providerId)) {
    throw new Error(`未知的模型提供方：${providerId}`);
  }
  const def = PROVIDER_DEFS[providerId];
  const stored = readStoredConfig();
  stored.llm = stored.llm && typeof stored.llm === "object" ? stored.llm : {};
  stored.llm.providers = stored.llm.providers && typeof stored.llm.providers === "object" ? stored.llm.providers : {};

  const effective = getConfig();
  const current = effective.llm.providers[providerId];
  const next = {
    apiKey: current.apiKey,
    baseUrl: current.baseUrl,
    model: current.model
  };

  if (patch.clearKey) {
    next.apiKey = "";
  } else if (typeof patch.apiKey === "string" && patch.apiKey.trim()) {
    next.apiKey = patch.apiKey.trim();
  }
  if (typeof patch.baseUrl === "string" && patch.baseUrl.trim()) {
    next.baseUrl = normalizeBaseUrl(patch.baseUrl, def.defaultBaseUrl);
  }
  if (typeof patch.model === "string" && patch.model.trim()) {
    next.model = patch.model.trim();
  }

  // Persist resolved values for this provider so env overrides do not get lost on save.
  stored.llm.providers[providerId] = next;
  if (patch.makeActive !== false) {
    stored.llm.activeProvider = providerId;
  }
  writeStoredConfig(stored);
  return getProviderConfig(providerId);
}

export function setActiveProvider(providerId) {
  if (!PROVIDER_IDS.includes(providerId)) {
    throw new Error(`未知的模型提供方：${providerId}`);
  }
  const stored = readStoredConfig();
  stored.llm = stored.llm && typeof stored.llm === "object" ? stored.llm : {};
  stored.llm.activeProvider = providerId;
  writeStoredConfig(stored);
}

/**
 * Update Neo4j connection settings. Empty password keeps the existing password unless clearPassword is true.
 */
export function updateNeo4jConfig(patch = {}) {
  const stored = readStoredConfig();
  stored.neo4j = stored.neo4j && typeof stored.neo4j === "object" ? stored.neo4j : {};
  const current = getConfig().neo4j;
  const next = {
    uri: current.uri,
    username: current.username,
    password: current.password,
    database: current.database
  };
  if (typeof patch.uri === "string" && patch.uri.trim()) {
    next.uri = patch.uri.trim();
  }
  if (typeof patch.username === "string") {
    next.username = patch.username.trim();
  }
  if (patch.clearPassword) {
    next.password = "";
  } else if (typeof patch.password === "string" && patch.password) {
    next.password = patch.password;
  }
  if (typeof patch.database === "string" && patch.database.trim()) {
    next.database = patch.database.trim();
  }
  stored.neo4j = next;
  writeStoredConfig(stored);
  return getNeo4jConfig();
}

export function configSignature() {
  const config = getConfig();
  return JSON.stringify({ llm: config.llm, neo4j: config.neo4j });
}
