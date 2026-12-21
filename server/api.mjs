import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  PROVIDER_DEFS,
  PROVIDER_IDS,
  getNeo4jConfig,
  getProviderConfig,
  publicConfig,
  rootDir,
  setActiveProvider,
  updateNeo4jConfig,
  updateProviderConfig
} from "./config.mjs";
import * as store from "./store.mjs";
import * as llm from "./llm.mjs";
import * as graph from "./neo4j.mjs";

const fundiGraphApiUrl = (process.env.FUNDIGRAPH_API_URL || "").replace(/\/+$/, "");
const loginFailures = new Map();

const SYSTEM_PROMPT_BASE = [
  "你是 FundiGraph Studio 的医学知识分析助手。请用中文回答，必须分点，不要输出大段散文。回答固定使用以下四个部分，每个部分单独起一行，直接以“结论：”“依据：”“不确定性/下一步：”“外部来源：”开头（不要加 # 或列表符号）：",
  "结论：用 1~3 条短句直接回答问题，关键结论用 **加粗** 标注，界面会高亮显示。",
  "依据：先用“知识图谱：A -[关系]-> B”的格式列出图谱中支持结论的实体关系；如果图谱证据不足或只覆盖一部分，不要只指出图谱缺漏，必须用通用医学知识把回答补充完整，并标注“（通用医学知识补充）”。",
  "不确定性/下一步：说明需要进一步确认的点，或建议补充的检查、体征。",
  "外部来源：至少列出 1 条真实可追溯的公开文献或权威网页，使用 Markdown 链接格式 [标题](https://...)；不要编造来源，不确定时明确说无法确认。",
  "不要在回答里罗列检索词、检索式或“我检索了哪些关键词”，界面会自动展示简要检索过程。清晰区分已知事实、推测和不确定性，不把回答当作诊断或医疗建议。"
].join("\n");

const GRAPH_PROMPT_RULES = [
  "【知识图谱使用规则】",
  "1. 下方“Neo4j 知识图谱检索结果”来自本地 Neo4j 图谱数据库，是回答的首选依据；请在“依据”中用“知识图谱：A -[关系]-> B”的格式引用图谱里的实体名称和关系（例如：知识图谱：Wagner Syndrome -[Has physical sign]-> Ectopia lentis）。",
  "2. 只能使用检索结果中真实出现的实体和关系，不要编造图谱中不存在的关系。",
  "3. 如果检索结果与问题无关或信息不足：先用一句话说明图谱覆盖到哪里，然后必须用通用医学知识把回答补充完整（标注“通用医学知识补充”并给出来源），不要只强调图谱有缺漏。",
  "4. 图谱中的英文实体名请保留原文，可在括号中附中文解释。"
].join("\n");

const ENGLISH_STOPWORDS = new Set(
  "the and with for what which how are was were does can from that this have has had patient patients about into show list give explain please there their them then than when where why who will would should could may might must not but all any also more most some such only other over under between among after before during without within against because while these those its his her our your you they she he it is of in on to or by as at be an if do no so up we us me my tell describe compare between both each more than".split(
    /\s+/
  )
);

function parseCookies(request) {
  return Object.fromEntries(
    (request.headers.cookie || "")
      .split(";")
      .map((part) => part.trim().split("="))
      .filter(([key, value]) => key && value)
      .map(([key, ...value]) => [key, decodeURIComponent(value.join("="))])
  );
}

function sendJson(response, statusCode, payload, headers = {}) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers
  });
  response.end(JSON.stringify(payload));
}

function sessionCookie(token, maxAge = store.sessionCookieMaxAgeSeconds()) {
  return `fg_session=${encodeURIComponent(token)}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax`;
}

async function readRequestBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) {
      const error = new Error("请求体过大。");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  const rawBody = Buffer.concat(chunks).toString("utf8");
  if (!rawBody) {
    return {};
  }
  try {
    const parsed = JSON.parse(rawBody);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    const error = new Error("请求体不是合法的 JSON。");
    error.statusCode = 400;
    throw error;
  }
}

async function getActor(request, users) {
  const token = parseCookies(request).fg_session;
  if (!token) {
    return { user: null, token: "" };
  }
  const session = await store.findSession(token);
  if (!session) {
    return { user: null, token };
  }
  const user = users.find((item) => item.id === session.userId) || null;
  return { user, token };
}

function requireUser(actor) {
  if (!actor.user) {
    const error = new Error("请先登录。");
    error.statusCode = 401;
    throw error;
  }
  return actor.user;
}

function requireAdmin(actor) {
  const user = requireUser(actor);
  if (user.role !== "admin") {
    const error = new Error("只有管理员可以执行此操作。");
    error.statusCode = 403;
    throw error;
  }
  return user;
}

function containsCJK(text) {
  return /[\u3400-\u9fff\uf900-\ufaff]/.test(text);
}

function extractEnglishTerms(text) {
  const words = String(text || "").match(/[A-Za-z][A-Za-z0-9()'\-]{2,}/g) || [];
  const terms = [];
  const seen = new Set();
  for (const word of words) {
    const lower = word.toLowerCase();
    if (lower.length < 3 || ENGLISH_STOPWORDS.has(lower) || seen.has(lower)) {
      continue;
    }
    seen.add(lower);
    terms.push(lower);
  }
  return terms.slice(0, 8);
}

function normalizeLlmMessages(messages) {
  return (Array.isArray(messages) ? messages : [])
    .slice(-20)
    .map((message) => ({
      role: message?.role === "assistant" ? "assistant" : "user",
      content: String(message?.content || "").trim()
    }))
    .filter((message) => message.content);
}

function graphStatusSummary(status) {
  return {
    configured: Boolean(status.configured),
    connected: Boolean(status.connected),
    uri: status.uri || "",
    database: status.database || "",
    version: status.version || "",
    error: status.error || "",
    stats: status.stats
      ? {
          nodes: status.stats.nodes,
          relationships: status.stats.relationships,
          labels: (status.stats.labels || []).slice(0, 10)
        }
      : null
  };
}

/**
 * Retrieve knowledge-graph context for a question.
 * Chinese questions are first translated into English medical terms by the active chat model.
 */
async function buildGraphContext({ question, selectedEvidence = [], providerId, model }) {
  const status = await graph.getNeo4jStatus();
  const base = {
    status: status.connected ? "no-match" : "disconnected",
    configured: Boolean(status.configured),
    connected: Boolean(status.connected),
    error: status.connected ? "" : status.error || "",
    terms: [],
    termSources: { evidence: [], direct: [], extracted: [] },
    seeds: [],
    nodes: [],
    links: [],
    stats: { nodeCount: 0, linkCount: 0, seedCount: 0 }
  };
  if (!status.connected) {
    return base;
  }

  const evidenceTerms = (Array.isArray(selectedEvidence) ? selectedEvidence : [])
    .map((item) => String(item || "").trim())
    .filter((item) => item.length >= 2)
    .slice(0, 6);
  const directTerms = extractEnglishTerms(question);
  let extractedTerms = [];
  let terms = [...evidenceTerms, ...directTerms];
  let subgraph = await graph.retrieveSubgraph({ terms });

  if (!subgraph.nodes.length && (containsCJK(question) || !directTerms.length)) {
    const extracted = await llm.extractEntities(question, providerId, model);
    if (extracted.length) {
      extractedTerms = extracted;
      terms = [...extracted, ...evidenceTerms];
      subgraph = await graph.retrieveSubgraph({ terms });
    }
  } else if (containsCJK(question)) {
    // Mixed Chinese/English questions: add translated medical terms for better recall.
    const extracted = await llm.extractEntities(question, providerId, model);
    if (extracted.length) {
      extractedTerms = extracted;
      terms = [...extracted, ...evidenceTerms, ...directTerms];
      subgraph = await graph.retrieveSubgraph({ terms });
    }
  }

  return {
    ...base,
    status: subgraph.nodes.length ? "matched" : "no-match",
    terms: subgraph.terms,
    termSources: {
      evidence: evidenceTerms,
      direct: directTerms,
      extracted: extractedTerms
    },
    seeds: subgraph.seeds,
    nodes: subgraph.nodes,
    links: subgraph.links,
    stats: subgraph.stats,
    promptText: graph.buildGraphContextPrompt(subgraph, status),
    graphStats: status.stats
      ? { nodes: status.stats.nodes, relationships: status.stats.relationships }
      : null
  };
}

async function proxyFundiGraph(pathname, options = {}) {
  if (!fundiGraphApiUrl) {
    return null;
  }
  const response = await fetch(`${fundiGraphApiUrl}${pathname}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.message || `FundiGraph API returned ${response.status}`);
  }
  return payload;
}

/* ------------------------------- routes ------------------------------- */

export async function handleApi(request, pathname, response, url) {
  const method = request.method || "GET";

  if (pathname === "/api/ping" && method === "GET") {
    sendJson(response, 200, { ok: true, time: new Date().toISOString() });
    return;
  }

  if (pathname === "/api/health" && method === "GET") {
    const [status, models] = await Promise.all([graph.getNeo4jStatus(), llm.getAllModels()]);
    sendJson(response, 200, {
      ok: true,
      service: "FundiGraph Studio",
      version: "1.0.0",
      mode: fundiGraphApiUrl ? "proxy" : "local",
      externalBackendConfigured: Boolean(fundiGraphApiUrl),
      neo4j: { configured: status.configured, connected: status.connected },
      llm: {
        configured: models.configured,
        providers: Object.fromEntries(models.providers.map((item) => [item.id, item.configured]))
      }
    });
    return;
  }

  const users = await store.readUsers();
  const actor = await getActor(request, users);

  /* ------------------------------ auth ------------------------------ */

  if (pathname === "/api/auth/me" && method === "GET") {
    sendJson(response, 200, { authenticated: Boolean(actor.user), user: actor.user ? store.safeUser(actor.user) : null });
    return;
  }

  if (pathname === "/api/auth/register" && method === "POST") {
    const body = await readRequestBody(request);
    const username = String(body.username || "").trim().toLowerCase();
    const email = String(body.email || "").trim().toLowerCase();
    const displayName = String(body.displayName || "").trim().slice(0, 40);
    const password = String(body.password || "");

    if (!/^[a-z0-9_.-]{3,32}$/.test(username)) {
      sendJson(response, 400, { message: "用户名需为 3-32 位字母、数字、下划线、点或短横线。" });
      return;
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      sendJson(response, 400, { message: "邮箱格式不正确。" });
      return;
    }
    if (password.length < 6 || password.length > 128) {
      sendJson(response, 400, { message: "密码长度需为 6-128 个字符。" });
      return;
    }

    let user;
    try {
      user = await store.createUser({ username, email, displayName, password });
    } catch (error) {
      sendJson(response, error.statusCode || 400, { message: error.message });
      return;
    }

    const token = await store.createSession(user.id);
    await store.appendEvent({
      type: "register",
      userId: user.id,
      username: user.username,
      detail: `${user.role === "admin" ? "管理员" : "普通用户"}注册`
    });
    sendJson(response, 201, { user: store.safeUser(user) }, { "Set-Cookie": sessionCookie(token) });
    return;
  }

  if (pathname === "/api/auth/login" && method === "POST") {
    const body = await readRequestBody(request);
    const account = String(body.username || body.email || "").trim().toLowerCase();
    const password = String(body.password || "");
    const failure = loginFailures.get(account);
    if (failure && failure.count >= 10 && Date.now() - failure.firstAt < 5 * 60 * 1000) {
      sendJson(response, 429, { message: "登录失败次数过多，请 5 分钟后再试。" });
      return;
    }
    const user = users.find((item) => item.username === account || (item.email && item.email === account));
    const valid = user ? await store.verifyPassword(password, user) : false;
    if (!user || !valid) {
      if (!failure || Date.now() - failure.firstAt > 5 * 60 * 1000) {
        loginFailures.set(account, { count: 1, firstAt: Date.now() });
      } else {
        failure.count += 1;
      }
      sendJson(response, 401, { message: "账号或密码不正确。" });
      return;
    }
    loginFailures.delete(account);
    const token = await store.createSession(user.id);
    await store.appendEvent({
      type: "login",
      userId: user.id,
      username: user.username,
      detail: "登录成功"
    });
    sendJson(response, 200, { user: store.safeUser(user) }, { "Set-Cookie": sessionCookie(token) });
    return;
  }

  if (pathname === "/api/auth/logout" && method === "POST") {
    if (actor.token) {
      await store.deleteSession(actor.token);
    }
    if (actor.user) {
      await store.appendEvent({
        type: "logout",
        userId: actor.user.id,
        username: actor.user.username,
        detail: "退出登录"
      });
    }
    sendJson(response, 200, { ok: true }, { "Set-Cookie": sessionCookie("", 0) });
    return;
  }

  /* ------------------------------- LLM ------------------------------- */

  if (pathname === "/api/llm/models" && method === "GET") {
    sendJson(response, 200, await llm.getAllModels());
    return;
  }

  if (pathname === "/api/llm/chat" && method === "POST") {
    const user = requireUser(actor);
    const body = await readRequestBody(request);
    const messages = normalizeLlmMessages(body.messages);
    const requestedModel = String(body.model || "").trim();
    if (!messages.length) {
      sendJson(response, 400, { message: "messages 不能为空。" });
      return;
    }
    const providerId = llm.resolveProviderId(body.provider, requestedModel);
    const providerConfig = getProviderConfig(providerId);
    const model = requestedModel || providerConfig.model;

    // Optional per-user quota (rolling 24h) to protect the shared API key on public deployments.
    const dailyLimit = Number(process.env.FUNDIGRAPH_DAILY_LIMIT || 0);
    if (Number.isFinite(dailyLimit) && dailyLimit > 0) {
      const used = await store.countUserQaSince(user.id, Date.now() - 24 * 60 * 60 * 1000);
      if (used >= dailyLimit) {
        sendJson(response, 429, {
          message: `你在过去 24 小时内已提问 ${used} 次，达到上限（${dailyLimit} 次）。请稍后再试。`
        });
        return;
      }
    }

    const question = [...messages].reverse().find((message) => message.role === "user")?.content || "";
    const sessionId = String(body.sessionId || "").slice(0, 120);
    const selectedEvidence = Array.isArray(body.selectedEvidence) ? body.selectedEvidence : [];
    const startedAt = Date.now();

    let graphContext = null;
    if (body.useGraph !== false) {
      try {
        graphContext = await buildGraphContext({ question, selectedEvidence, providerId, model });
      } catch (error) {
        graphContext = {
          status: "error",
          error: error.friendlyMessage || error.message,
          terms: [],
          termSources: { evidence: [], direct: [], extracted: [] },
          seeds: [],
          nodes: [],
          links: [],
          stats: { nodeCount: 0, linkCount: 0, seedCount: 0 },
          promptText: ""
        };
      }
    }

    const systemParts = [SYSTEM_PROMPT_BASE];
    if (graphContext?.promptText) {
      systemParts.push(GRAPH_PROMPT_RULES, graphContext.promptText);
    } else if (graphContext?.status === "disconnected") {
      systemParts.push(
        "【知识图谱状态】本次未连接 Neo4j 知识图谱，请基于通用医学知识回答，并明确标注不确定性，不要虚构“图谱中显示”之类的内容。"
      );
    } else if (graphContext?.status === "no-match") {
      systemParts.push(
        "【知识图谱状态】已在 Neo4j 知识图谱中检索，但未找到与问题直接匹配的实体。请简短说明图谱未命中直接证据，然后用通用医学知识把问题完整回答清楚（标注“通用医学知识补充”并给出外部来源），不要只强调图谱缺漏。"
      );
    } else if (graphContext?.status === "error") {
      systemParts.push(`【知识图谱状态】Neo4j 检索出错（${graphContext.error}），请基于通用医学知识回答并说明图谱暂不可用。`);
    }
    if (selectedEvidence.length) {
      systemParts.push(`【当前界面已选体征】${selectedEvidence.join("、")}`);
    }

    try {
      const result = await llm.chatCompletion({
        providerId,
        model,
        messages: [{ role: "system", content: systemParts.join("\n\n") }, ...messages]
      });
      const latencyMs = Date.now() - startedAt;
      const graphSummary =
        graphContext && graphContext.nodes?.length
          ? `引用知识图谱 ${graphContext.stats.nodeCount} 个节点 / ${graphContext.stats.linkCount} 条关系`
          : graphContext?.status === "no-match"
            ? "已检索知识图谱但未命中"
            : graphContext?.status === "disconnected"
              ? "未连接知识图谱"
              : "";
      const record = await store.appendQaRecord({
        userId: user.id,
        username: user.username,
        sessionId,
        provider: result.provider,
        providerLabel: result.providerLabel,
        model: result.model,
        question: question.slice(0, 4000),
        answer: result.answer.slice(0, 12000),
        status: "ok",
        latencyMs,
        usage: result.usage || null,
        graphStatus: graphContext?.status || "disabled",
        graphTerms: graphContext?.terms || [],
        graphNodeCount: graphContext?.stats?.nodeCount || 0,
        graphLinkCount: graphContext?.stats?.linkCount || 0,
        graphSummary
      });
      await store.appendEvent({
        type: "llm",
        userId: user.id,
        username: user.username,
        detail: `${result.providerLabel} 对话 · ${result.model}${graphContext?.nodes?.length ? " · 引用图谱" : ""}`,
        model: result.model,
        provider: result.provider,
        query: question.slice(0, 1000)
      });
      sendJson(response, 200, {
        provider: result.provider,
        providerLabel: result.providerLabel,
        model: result.model,
        answer: result.answer,
        responseId: result.responseId,
        usage: result.usage,
        latencyMs,
        recordId: record.id,
        graphContext: graphContext
          ? {
              status: graphContext.status,
              error: graphContext.error || "",
              terms: graphContext.terms,
              termSources: graphContext.termSources || { evidence: [], direct: [], extracted: [] },
              seeds: graphContext.seeds,
              nodes: graphContext.nodes,
              links: graphContext.links,
              stats: graphContext.stats,
              graphStats: graphContext.graphStats || null
            }
          : {
              status: "disabled",
              terms: [],
              termSources: { evidence: [], direct: [], extracted: [] },
              seeds: [],
              nodes: [],
              links: [],
              stats: { nodeCount: 0, linkCount: 0, seedCount: 0 }
            }
      });
    } catch (error) {
      await store.appendQaRecord({
        userId: user.id,
        username: user.username,
        sessionId,
        provider: providerId,
        providerLabel: providerConfig.label,
        model,
        question: question.slice(0, 4000),
        answer: "",
        status: "error",
        error: String(error.message || "调用失败").slice(0, 500),
        latencyMs: Date.now() - startedAt,
        usage: null,
        graphStatus: graphContext?.status || "disabled",
        graphTerms: graphContext?.terms || [],
        graphNodeCount: graphContext?.stats?.nodeCount || 0,
        graphLinkCount: graphContext?.stats?.linkCount || 0,
        graphSummary: ""
      });
      await store.appendEvent({
        type: "llm-error",
        userId: user.id,
        username: user.username,
        detail: `${providerConfig.label} 调用失败 · ${model}`,
        model,
        provider: providerId,
        query: question.slice(0, 500)
      });
      throw error;
    }
  }

  /* ---------------------------- knowledge graph ---------------------------- */

  if (pathname === "/api/graph/status" && method === "GET") {
    const status = await graph.getNeo4jStatus({ force: url?.searchParams.get("force") === "1" });
    sendJson(response, 200, {
      driverAvailable: graph.neo4jDriverAvailable(),
      neo4j: graphStatusSummary(status),
      source: status.connected ? "neo4j" : "local"
    });
    return;
  }

  if (pathname === "/api/graph/schema" && method === "GET") {
    const status = await graph.getNeo4jStatus();
    if (!status.connected) {
      sendJson(response, 503, { message: status.error || "Neo4j 尚未连接。" });
      return;
    }
    sendJson(response, 200, { status: graphStatusSummary(status), schema: await graph.getSchema() });
    return;
  }

  if (pathname === "/api/graph/search" && method === "GET") {
    const query = String(url?.searchParams.get("q") || "").trim();
    if (!query) {
      sendJson(response, 400, { message: "缺少查询关键词 q。" });
      return;
    }
    const status = await graph.getNeo4jStatus();
    if (!status.connected) {
      sendJson(response, 503, { message: status.error || "Neo4j 尚未连接。" });
      return;
    }
    const terms = [query, ...extractEnglishTerms(query)];
    const results = await graph.searchGraphNodes(terms, { perTerm: 5, maxSeeds: 20 });
    sendJson(response, 200, { query, results });
    return;
  }

  if (pathname === "/api/graph/retrieve" && method === "POST") {
    const body = await readRequestBody(request);
    const status = await graph.getNeo4jStatus();
    if (!status.connected) {
      sendJson(response, 503, { message: status.error || "Neo4j 尚未连接。" });
      return;
    }
    const terms = Array.isArray(body.terms) ? body.terms : [String(body.query || "")];
    const subgraph = await graph.retrieveSubgraph({ terms });
    sendJson(response, 200, { ...subgraph, graphStats: status.stats ? { nodes: status.stats.nodes, relationships: status.stats.relationships } : null });
    return;
  }

  if (pathname === "/api/graph/expand" && method === "POST") {
    const body = await readRequestBody(request);
    const status = await graph.getNeo4jStatus();
    if (!status.connected) {
      sendJson(response, 503, { message: status.error || "Neo4j 尚未连接，无法展开下级节点。" });
      return;
    }
    try {
      const result = await graph.expandNodeNeighbors({
        name: String(body.name || ""),
        id: String(body.id || ""),
        limit: Number(body.limit) || 36
      });
      sendJson(response, 200, result);
    } catch (error) {
      sendJson(response, 502, { message: error.friendlyMessage || error.message || "展开节点失败。" });
    }
    return;
  }

  /* ----------------------------- settings ----------------------------- */

  if (pathname === "/api/settings" && method === "GET") {
    requireAdmin(actor);
    const status = await graph.getNeo4jStatus();
    sendJson(response, 200, { config: publicConfig(), neo4jStatus: graphStatusSummary(status) });
    return;
  }

  if (pathname === "/api/settings/llm" && method === "PUT") {
    const admin = requireAdmin(actor);
    const body = await readRequestBody(request);
    const providerId = String(body.provider || "").trim();
    if (!PROVIDER_IDS.includes(providerId)) {
      sendJson(response, 400, { message: `未知的模型提供方：${providerId || "(空)"}` });
      return;
    }
    updateProviderConfig(providerId, {
      apiKey: body.apiKey,
      baseUrl: body.baseUrl,
      model: body.model,
      clearKey: Boolean(body.clearKey),
      makeActive: body.makeActive !== false
    });
    llm.invalidateModelCache();
    await store.appendEvent({
      type: "settings",
      userId: admin.id,
      username: admin.username,
      detail: `更新 ${PROVIDER_DEFS[providerId].label} 配置`
    });
    sendJson(response, 200, { config: publicConfig(), models: await llm.getAllModels() });
    return;
  }

  if (pathname === "/api/settings/llm/active" && method === "PUT") {
    requireAdmin(actor);
    const body = await readRequestBody(request);
    setActiveProvider(String(body.provider || ""));
    sendJson(response, 200, { config: publicConfig() });
    return;
  }

  if (pathname === "/api/settings/llm/test" && method === "POST") {
    requireAdmin(actor);
    const body = await readRequestBody(request);
    const providerId = String(body.provider || "openai");
    const result = await llm.testProvider(providerId, {
      apiKey: body.apiKey,
      baseUrl: body.baseUrl
    });
    sendJson(response, 200, result);
    return;
  }

  if (pathname === "/api/settings/neo4j" && method === "PUT") {
    const admin = requireAdmin(actor);
    const body = await readRequestBody(request);
    updateNeo4jConfig({
      uri: body.uri,
      username: body.username,
      password: body.password,
      database: body.database,
      clearPassword: Boolean(body.clearPassword)
    });
    graph.resetNeo4j();
    const status = await graph.getNeo4jStatus({ force: true });
    await store.appendEvent({
      type: "settings",
      userId: admin.id,
      username: admin.username,
      detail: `更新 Neo4j 连接配置（${status.connected ? "连接成功" : "连接失败"}）`
    });
    sendJson(response, 200, { config: publicConfig(), neo4jStatus: graphStatusSummary(status) });
    return;
  }

  if (pathname === "/api/settings/neo4j/test" && method === "POST") {
    requireAdmin(actor);
    const body = await readRequestBody(request);
    const result = await graph.testNeo4jConnection({
      uri: body.uri,
      username: body.username,
      password: body.password,
      database: body.database
    });
    sendJson(response, 200, result);
    return;
  }

  /* --------------------------- conversations --------------------------- */

  if (pathname === "/api/conversations" && method === "GET") {
    const user = requireUser(actor);
    const conversations = await store.readConversations();
    sendJson(response, 200, {
      sessions: conversations
        .filter((item) => item.userId === user.id)
        .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0))
        .map((item) => item.session)
    });
    return;
  }

  if (pathname === "/api/conversations" && method === "POST") {
    const user = requireUser(actor);
    const body = await readRequestBody(request);
    const session = body.session;
    if (!session?.id || !Array.isArray(session.messages)) {
      sendJson(response, 400, { message: "会话数据格式不正确。" });
      return;
    }
    await store.upsertConversation(user.id, session);
    sendJson(response, 200, { ok: true });
    return;
  }

  const conversationMatch = pathname.match(/^\/api\/conversations\/([^/]+)$/);
  if (conversationMatch && method === "DELETE") {
    const user = requireUser(actor);
    const sessionId = decodeURIComponent(conversationMatch[1]);
    const deleted = await store.deleteConversation(user.id, sessionId);
    if (!deleted) {
      sendJson(response, 404, { message: "没有找到这条问答记录。" });
      return;
    }
    sendJson(response, 200, { ok: true });
    return;
  }

  /* ------------------------------ QA records ------------------------------ */

  if (pathname === "/api/qa-records" && method === "GET") {
    const user = requireUser(actor);
    const limit = Number(url?.searchParams.get("limit") || 50);
    const result = await store.readQaRecords({ userId: user.id, limit });
    sendJson(response, 200, result);
    return;
  }

  /* -------------------------------- admin -------------------------------- */

  if (pathname === "/api/admin/summary" && method === "GET") {
    requireAdmin(actor);
    const [events, online, qaStats] = await Promise.all([
      store.readEvents(),
      store.countOnlineUsers(),
      store.getQaStats()
    ]);
    sendJson(response, 200, {
      stats: {
        users: users.length,
        admins: users.filter((item) => item.role === "admin").length,
        online,
        analyses: events.filter((event) => event.type === "analysis").length,
        llmCalls: events.filter((event) => event.type === "llm").length,
        qaRecords: qaStats.total,
        qaOk: qaStats.ok,
        qaErrors: qaStats.error,
        gptCalls: qaStats.byProvider.openai || 0,
        deepseekCalls: qaStats.byProvider.deepseek || 0
      },
      users: users.map(store.safeUser),
      events: events.slice(0, 80)
    });
    return;
  }

  if (pathname === "/api/admin/qa-records" && method === "GET") {
    requireAdmin(actor);
    const userId = String(url?.searchParams.get("userId") || "").trim();
    const limit = Number(url?.searchParams.get("limit") || 100);
    const result = await store.readQaRecords({ userId, limit });
    sendJson(response, 200, result);
    return;
  }

  const qaRecordMatch = pathname.match(/^\/api\/admin\/qa-records\/([^/]+)$/);
  if (qaRecordMatch && method === "DELETE") {
    requireAdmin(actor);
    const deleted = await store.deleteQaRecord(decodeURIComponent(qaRecordMatch[1]));
    if (!deleted) {
      sendJson(response, 404, { message: "没有找到这条问答记录。" });
      return;
    }
    sendJson(response, 200, { ok: true });
    return;
  }

  /* ----------------------------- FundiGraph ----------------------------- */

  if (pathname === "/api/fundigraph/graph" && method === "GET") {
    let status = null;
    try {
      status = await graph.getNeo4jStatus();
      if (status.connected) {
        const rows = await graph.getGraphRows();
        if (rows) {
          sendJson(response, 200, {
            source: "neo4j",
            mode: "neo4j",
            database: status.database,
            uri: status.uri,
            version: status.version || "",
            values: rows.values,
            stats: {
              ...rows.stats,
              nodes: status.stats.nodes,
              relationships: status.stats.relationships,
              labels: (status.stats.labels || []).slice(0, 8)
            }
          });
          return;
        }
      }
    } catch (error) {
      console.warn("[graph] 读取 Neo4j 图谱失败，回退到本地数据：", error.friendlyMessage || error.message);
      status = { ...(status || {}), connected: false, error: error.friendlyMessage || error.message };
    }

    const graphFile = JSON.parse(await fs.promises.readFile(path.join(rootDir, "hpo_with_id_rows.json"), "utf8"));
    const values = graphFile.values || [];
    const rows = values.slice(1);
    sendJson(response, 200, {
      source: "local",
      mode: "local-demo",
      values,
      stats: {
        rows: rows.length,
        diseases: new Set(rows.map((row) => row[4]).filter(Boolean)).size,
        phenotypes: new Set(rows.map((row) => row[3]).filter(Boolean)).size
      },
      neo4j: status
        ? { configured: Boolean(status.configured), connected: false, error: status.error || "" }
        : { configured: false, connected: false, error: "" }
    });
    return;
  }

  if (pathname === "/api/fundigraph/analyze" && method === "POST") {
    const body = await readRequestBody(request);
    await store.appendEvent({
      type: "analysis",
      userId: actor.user?.id || null,
      username: actor.user?.username || "anonymous",
      detail: "提交 FundiGraph 分析",
      query: String(body.query || "").slice(0, 1000),
      selectedEvidence: Array.isArray(body.selectedEvidence) ? body.selectedEvidence.slice(0, 30) : []
    });
    const proxied = await proxyFundiGraph("/analyze", {
      method: "POST",
      body: JSON.stringify(body)
    });
    if (proxied) {
      sendJson(response, 200, proxied);
      return;
    }
    sendJson(response, 200, {
      source: "FundiGraph",
      mode: "local-demo",
      requestId: crypto.randomUUID(),
      answer: null,
      query: body.query || "",
      selectedEvidence: body.selectedEvidence || []
    });
    return;
  }

  sendJson(response, 404, { message: "API route not found" });
}
