import http from "node:http";
import https from "node:https";
import { PROVIDER_DEFS, PROVIDER_IDS, getConfig, getProviderConfig } from "./config.mjs";

const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
const modelCache = new Map();

const FRIENDLY_MODEL_NAMES = {
  "gpt-4o": "GPT-4o",
  "gpt-4o-mini": "GPT-4o mini",
  "gpt-4.1": "GPT-4.1",
  "gpt-4.1-mini": "GPT-4.1 mini",
  "gpt-4.1-nano": "GPT-4.1 nano",
  "gpt-5": "GPT-5",
  "gpt-5-mini": "GPT-5 mini",
  "gpt-5-nano": "GPT-5 nano",
  "o1": "o1",
  "o3": "o3",
  "o3-mini": "o3-mini",
  "o4-mini": "o4-mini",
  "deepseek-chat": "DeepSeek Chat",
  "deepseek-reasoner": "DeepSeek Reasoner"
};

const OPENAI_EXCLUDE_PATTERN =
  /(embedding|tts|whisper|dall-e|moderation|realtime|audio|transcribe|image|sora|instruct|search|davinci|babbage|curie|ada|codex-mini|computer-use|deep-research|guard|translation|diarize)/i;

export function friendlyModelName(id) {
  return FRIENDLY_MODEL_NAMES[id] || id;
}

export function resolveProviderId(providerId, model) {
  if (PROVIDER_IDS.includes(providerId)) {
    return providerId;
  }
  const modelId = String(model || "").toLowerCase();
  if (modelId.startsWith("deepseek")) {
    return "deepseek";
  }
  if (/^(gpt-|o\d|chatgpt-)/.test(modelId)) {
    return "openai";
  }
  const active = getConfig().llm.activeProvider;
  return PROVIDER_IDS.includes(active) ? active : "openai";
}

function errorText(payload, status) {
  if (!payload) {
    return `HTTP ${status}`;
  }
  const message = payload.error?.message || payload.message || payload.detail;
  if (typeof message === "string" && message.trim()) {
    return message.trim();
  }
  return `HTTP ${status}`;
}

function friendlyHttpError(status, message, providerLabel) {
  if (status === 401 || status === 403) {
    return `${providerLabel} 鉴权失败（HTTP ${status}）：${message}。请检查 API Key 是否正确、是否有权调用该模型。`;
  }
  if (status === 404) {
    return `${providerLabel} 返回 404：${message}。请检查 Base URL 与模型名称是否正确。`;
  }
  if (status === 429) {
    return `${providerLabel} 返回 429：${message}。请求过于频繁或账户额度不足。`;
  }
  return `${providerLabel} 返回错误（HTTP ${status}）：${message}`;
}

/**
 * Low-level JSON request against an OpenAI-compatible endpoint.
 * Uses node:http(s) directly with IPv4 preference so it works on networks where fetch/undici fails.
 */
export function requestProviderJson({ baseUrl, apiKey, pathname, method = "GET", body = null, timeoutMs = 120000, providerLabel = "模型服务" }) {
  const target = new URL(`${baseUrl}${pathname}`);
  const requestModule = target.protocol === "http:" ? http : https;
  const payloadText = body ? JSON.stringify(body) : "";
  const headers = {
    Accept: "application/json",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    ...(payloadText ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payloadText) } : {})
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) {
        return;
      }
      settled = true;
      if (error) reject(error);
      else resolve(value);
    };

    const request = requestModule.request(
      target,
      {
        method,
        headers,
        family: 4,
        servername: target.hostname,
        timeout: timeoutMs
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let payload = null;
          try {
            payload = text ? JSON.parse(text) : {};
          } catch {
            payload = { raw: text.slice(0, 500) };
          }
          const status = response.statusCode || 0;
          if (status < 200 || status >= 300) {
            const detail = errorText(payload, status);
            const error = new Error(friendlyHttpError(status, detail, providerLabel));
            error.statusCode = status;
            error.upstreamStatus = status;
            finish(error);
            return;
          }
          finish(null, payload);
        });
      }
    );
    request.on("timeout", () => {
      request.destroy(new Error("ETIMEDOUT"));
    });
    request.on("error", (error) => {
      const code = error?.cause?.code || error?.code || error?.message || "unknown";
      finish(
        new Error(
          `无法连接 ${providerLabel} API（${baseUrl}）。网络错误：${code}。请检查网络、代理、防火墙，或确认该服务允许本机访问外网。`
        )
      );
    });
    if (payloadText) {
      request.write(payloadText);
    }
    request.end();
  });
}

function filterAndSortModels(providerId, ids) {
  const unique = [...new Set(ids.filter((id) => typeof id === "string" && id.trim()))];
  const filtered =
    providerId === "openai"
      ? unique.filter((id) => /^(gpt-|o\d|chatgpt-)/i.test(id) && !OPENAI_EXCLUDE_PATTERN.test(id))
      : unique.filter((id) => /^deepseek-/i.test(id) || providerId !== "deepseek");

  const score = (id) => {
    const order = [
      /^gpt-5(?!-)/i,
      /^gpt-5-mini/i,
      /^gpt-4\.1(?!-)/i,
      /^gpt-4\.1-mini/i,
      /^gpt-4o(?!-)/i,
      /^gpt-4o-mini/i,
      /^o3(?!-)/i,
      /^o4-mini/i,
      /^o3-mini/i,
      /^o1(?!-)/i
    ];
    const index = order.findIndex((pattern) => pattern.test(id));
    return index === -1 ? order.length : index;
  };
  return filtered
    .sort((a, b) => score(a) - score(b) || a.localeCompare(b))
    .slice(0, 60)
    .map((id) => ({
      id,
      name: friendlyModelName(id),
      description: FRIENDLY_MODEL_NAMES[id] ? "" : "来自服务商的可用模型"
    }));
}

export async function listModelsForProvider(providerId, override = {}) {
  const def = PROVIDER_DEFS[providerId];
  const config = getProviderConfig(providerId);
  const apiKey = override.apiKey !== undefined && override.apiKey !== "" ? String(override.apiKey).trim() : config.apiKey;
  const baseUrl = String(override.baseUrl || config.baseUrl || def.defaultBaseUrl).replace(/\/+$/, "");
  const fallback = def.fallbackModels.map((model) => ({ ...model }));

  if (!apiKey) {
    return { configured: false, source: "fallback", baseUrl, models: fallback, error: "" };
  }

  const cacheKey = `${providerId}|${baseUrl}|${apiKey.slice(-6)}`;
  const cached = modelCache.get(cacheKey);
  if (cached && Date.now() - cached.at < MODEL_CACHE_TTL_MS) {
    return cached.value;
  }

  let value;
  try {
    const payload = await requestProviderJson({
      baseUrl,
      apiKey,
      pathname: "/models",
      timeoutMs: 15000,
      providerLabel: def.label
    });
    const ids = Array.isArray(payload?.data)
      ? payload.data.map((item) => item?.id)
      : Array.isArray(payload?.models)
        ? payload.models.map((item) => item?.id || item?.name)
        : [];
    const models = filterAndSortModels(providerId, ids);
    value = {
      configured: true,
      source: models.length ? "remote" : "fallback",
      baseUrl,
      models: models.length ? models : fallback,
      error: ""
    };
  } catch (error) {
    value = {
      configured: true,
      source: "fallback",
      baseUrl,
      models: fallback,
      error: error.message
    };
  }
  modelCache.set(cacheKey, { at: Date.now(), value });
  return value;
}

export function invalidateModelCache() {
  modelCache.clear();
}

export async function getAllModels() {
  const config = getConfig();
  const providers = [];
  for (const id of PROVIDER_IDS) {
    const def = PROVIDER_DEFS[id];
    const info = await listModelsForProvider(id);
    providers.push({
      id,
      label: def.label,
      shortLabel: def.shortLabel,
      description: def.description,
      configured: info.configured,
      source: info.source,
      baseUrl: info.baseUrl,
      error: info.error,
      models: info.models
    });
  }
  const models = providers.flatMap((provider) =>
    provider.models.map((model) => ({
      ...model,
      provider: provider.id,
      providerLabel: provider.label,
      providerConfigured: provider.configured,
      value: `${provider.id}:${model.id}`
    }))
  );
  return {
    configured: providers.some((provider) => provider.configured),
    activeProvider: config.llm.activeProvider,
    providers,
    models
  };
}

export async function chatCompletion({ providerId, model, messages, timeoutMs = 150000 }) {
  const resolvedId = resolveProviderId(providerId, model);
  const provider = getProviderConfig(resolvedId);
  if (!provider.apiKey) {
    throw new Error(
      `${provider.label} 尚未配置 API Key。请管理员在页面右上角“设置”中填写，或设置环境变量 ${provider.apiKeyEnv}。`
    );
  }
  const modelId = String(model || provider.model || "").trim();
  if (!modelId) {
    throw new Error("未指定模型名称。");
  }
  const payload = await requestProviderJson({
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    pathname: "/chat/completions",
    method: "POST",
    timeoutMs,
    providerLabel: provider.label,
    body: {
      model: modelId,
      messages,
      stream: false
    }
  });
  return {
    provider: resolvedId,
    providerLabel: provider.label,
    model: modelId,
    responseId: payload.id || null,
    usage: payload.usage || null,
    answer: readCompletionText(payload)
  };
}

export function readCompletionText(payload) {
  const choice = payload?.choices?.[0];
  const content = choice?.message?.content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : String(part?.text || "")))
      .join("");
  }
  if (typeof content === "string" && content.trim()) {
    return content;
  }
  if (typeof choice?.text === "string") {
    return choice.text;
  }
  return "";
}

export async function testProvider(providerId, override = {}) {
  const def = PROVIDER_DEFS[providerId];
  if (!def) {
    throw new Error(`未知的模型提供方：${providerId}`);
  }
  const started = Date.now();
  const config = getProviderConfig(providerId);
  const apiKey = override.apiKey ? String(override.apiKey).trim() : config.apiKey;
  const baseUrl = String(override.baseUrl || config.baseUrl || def.defaultBaseUrl).replace(/\/+$/, "");
  if (!apiKey) {
    throw new Error(`${def.label} 尚未填写 API Key。`);
  }
  const payload = await requestProviderJson({
    baseUrl,
    apiKey,
    pathname: "/models",
    timeoutMs: 15000,
    providerLabel: def.label
  });
  const ids = Array.isArray(payload?.data) ? payload.data.map((item) => item?.id).filter(Boolean) : [];
  const chatModels = filterAndSortModels(providerId, ids);
  return {
    ok: true,
    provider: providerId,
    baseUrl,
    latencyMs: Date.now() - started,
    modelCount: chatModels.length,
    sampleModels: chatModels.slice(0, 5).map((item) => item.id)
  };
}

/**
 * Ask the chat model to translate / extract English medical terms for knowledge-graph lookup.
 * Returns [] on any failure so retrieval can continue with raw tokens.
 */
export async function extractEntities(question, providerId, model) {
  const prompt = [
    "你是医学知识图谱检索助手。请从下面的用户问题中提取适合在英文眼科知识图谱中检索的实体与关键词。",
    "要求：",
    "1. 把中文医学术语翻译成规范的英文术语（疾病、体征、症状、OCT 征象、基因、检查、治疗等），并补充常见同义写法。",
    "2. 保留问题中已有的英文术语。",
    "3. 只输出一个 JSON 字符串数组，不要输出解释或 Markdown，例如：[\"Ectopia lentis\",\"Wagner Syndrome\"]。",
    "4. 最多 8 个关键词，每个 2~6 个英文单词。",
    "",
    `用户问题：${String(question).slice(0, 1200)}`
  ].join("\n");

  try {
    const result = await chatCompletion({
      providerId,
      model,
      timeoutMs: 30000,
      messages: [
        { role: "system", content: "你只输出 JSON 数组，不输出其他任何内容。" },
        { role: "user", content: prompt }
      ]
    });
    const text = result.answer || "";
    const match = text.match(/\[[\s\S]*?\]/);
    if (!match) {
      return [];
    }
    const parsed = JSON.parse(match[0]);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const seen = new Set();
    const terms = [];
    for (const item of parsed) {
      const term = String(item || "").trim();
      if (term.length >= 2 && term.length <= 80 && !seen.has(term.toLowerCase())) {
        seen.add(term.toLowerCase());
        terms.push(term);
      }
    }
    return terms.slice(0, 8);
  } catch (error) {
    console.warn("[llm] 实体抽取失败，改用原文关键词检索：", error.message);
    return [];
  }
}
