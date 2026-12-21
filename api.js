// All browser-to-backend calls live here. Replace API_BASE_URL or the route
// implementations below when the production FundiGraph service is available.
const API_BASE_URL = globalThis.FUNDIGRAPH_API_BASE_URL || "/api";

async function request(path, options = {}) {
  const response = await fetch(`${API_BASE_URL}${path}`, {
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {})
    },
    ...options
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.message || `Request failed: ${response.status}`);
  }
  return payload;
}

export const fundiGraphApi = {
  health() {
    return request("/health");
  },
  me() {
    return request("/auth/me");
  },
  login(username, password) {
    return request("/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password })
    });
  },
  register({ username, password, displayName, email }) {
    return request("/auth/register", {
      method: "POST",
      body: JSON.stringify({ username, password, displayName, email })
    });
  },
  logout() {
    return request("/auth/logout", { method: "POST" });
  },

  // ---- LLM ----
  llmModels() {
    return request("/llm/models");
  },
  llmChat({ provider, model, sessionId, selectedEvidence, useGraph, messages }) {
    return request("/llm/chat", {
      method: "POST",
      body: JSON.stringify({ provider, model, sessionId, selectedEvidence, useGraph, messages })
    });
  },

  // ---- Knowledge graph ----
  graphStatus(force = false) {
    return request(`/graph/status${force ? "?force=1" : ""}`);
  },
  graphSchema() {
    return request("/graph/schema");
  },
  graphSearch(query) {
    return request(`/graph/search?q=${encodeURIComponent(query)}`);
  },
  graphRetrieve(terms) {
    return request("/graph/retrieve", {
      method: "POST",
      body: JSON.stringify({ terms })
    });
  },
  graphExpand({ name = "", id = "", limit = 36 } = {}) {
    return request("/graph/expand", {
      method: "POST",
      body: JSON.stringify({ name, id, limit })
    });
  },

  // ---- Settings (admin only) ----
  settings() {
    return request("/settings");
  },
  saveLlmSettings({ provider, apiKey, baseUrl, model, clearKey, makeActive }) {
    return request("/settings/llm", {
      method: "PUT",
      body: JSON.stringify({ provider, apiKey, baseUrl, model, clearKey, makeActive })
    });
  },
  setActiveProvider(provider) {
    return request("/settings/llm/active", {
      method: "PUT",
      body: JSON.stringify({ provider })
    });
  },
  testLlmSettings({ provider, apiKey, baseUrl }) {
    return request("/settings/llm/test", {
      method: "POST",
      body: JSON.stringify({ provider, apiKey, baseUrl })
    });
  },
  saveNeo4jSettings({ uri, username, password, database, clearPassword }) {
    return request("/settings/neo4j", {
      method: "PUT",
      body: JSON.stringify({ uri, username, password, database, clearPassword })
    });
  },
  testNeo4jSettings({ uri, username, password, database }) {
    return request("/settings/neo4j/test", {
      method: "POST",
      body: JSON.stringify({ uri, username, password, database })
    });
  },

  // ---- FundiGraph analysis ----
  graph() {
    return request("/fundigraph/graph");
  },
  analyze({ query, selectedEvidence, sessionId }) {
    return request("/fundigraph/analyze", {
      method: "POST",
      body: JSON.stringify({ query, selectedEvidence, sessionId })
    });
  },

  // ---- Conversations & QA records ----
  conversationHistory() {
    return request("/conversations");
  },
  saveConversation(session) {
    return request("/conversations", {
      method: "POST",
      body: JSON.stringify({ session })
    });
  },
  deleteConversation(sessionId) {
    return request(`/conversations/${encodeURIComponent(sessionId)}`, {
      method: "DELETE"
    });
  },
  qaRecords(limit = 50) {
    return request(`/qa-records?limit=${limit}`);
  },
  adminSummary() {
    return request("/admin/summary");
  },
  adminQaRecords({ userId = "", limit = 100 } = {}) {
    const params = new URLSearchParams();
    if (userId) params.set("userId", userId);
    params.set("limit", String(limit));
    return request(`/admin/qa-records?${params.toString()}`);
  },
  deleteQaRecord(recordId) {
    return request(`/admin/qa-records/${encodeURIComponent(recordId)}`, {
      method: "DELETE"
    });
  }
};
