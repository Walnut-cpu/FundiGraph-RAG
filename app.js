import { fundiGraphApi } from "./api.js";

const DEFAULT_EVIDENCE = ["Ectopia lentis", "Vitreous syneresis", "Vascular Sheathing", "Vitreous veils"];

const GRAPH_WIDTH = 420;
const GRAPH_HEIGHT = 400;

const LABEL_CN = {
  Forth: "疾病",
  Third: "疾病",
  Second: "疾病",
  First: "疾病",
  Staging_typing: "分型",
  Physical_sign: "体征",
  Symptom: "症状",
  OCT_sign: "OCT 征象",
  Gene: "基因",
  Examination: "检查",
  Complication: "并发症",
  Etiology: "病因",
  Treatment_general: "治疗",
  Treatment_drug: "药物",
  Treatment_surgery: "手术",
  Differential_diagnosis: "鉴别诊断",
  Related_disease: "相关疾病",
  Synonym_3: "同义词",
  Synonym_4: "同义词",
  Age_of_onset: "发病年龄",
  High_risk_population: "高危人群",
  Medical_history: "病史",
  Anatomical_location: "解剖部位"
};

const KIND_LABEL = {
  disease: "疾病",
  staging: "分型",
  phenotype: "体征 / 症状",
  gene: "基因",
  other: "其他实体"
};

const SECTION_META = [
  { test: /^(结论|核心结论|结论与建议|总结)/, className: "conclusion" },
  { test: /^(依据|图谱依据|证据|依据与解释|详细依据)/, className: "evidence" },
  { test: /^(不确定性|下一步|局限|注意事项|风险提示|补充说明)/, className: "caveat" },
  { test: /^(外部来源|参考来源|参考文献|资料来源|来源)/, className: "sources" }
];

const state = {
  user: null,
  activeSession: "retinal-triage",
  activeTab: "graph",
  selectedProvider: "",
  selectedModel: "",
  llmConfigured: false,
  llmProviders: [],
  llmModels: [],
  useGraph: true,
  neo4j: null,
  dataRows: [],
  diseases: new Map(),
  graphSource: "local",
  selectedEvidence: new Set(DEFAULT_EVIDENCE),
  selectedMessageIndex: null,
  showRankingGraph: false,
  rankingDiseases: [],
  graphPhenotypes: new Map(),
  appliedContextKey: "",
  expandingNodeId: "",
  expandAnchorId: "",
  focusNodeId: "",
  graphNodeLimit: 10,
  sessions: [
    {
      id: "retinal-triage",
      title: "视网膜表型推理",
      preview: "晶状体脱位、玻璃体异常...",
      time: "刚刚",
      description: "从体征提取到候选疾病排序，实时查看每一步依据。",
      messages: [
        {
          role: "assistant",
          text: "我已经从病例描述中提取出 4 个初始体征，并将它们和 FundiGraph 知识图谱进行匹配。你可以在右侧直接选择或取消体征，评分会同步更新。"
        },
        {
          role: "user",
          text: "患者有晶状体脱位、玻璃体混浊和周边视网膜血管异常，希望先看遗传性玻璃体视网膜疾病的候选排序。"
        },
        {
          role: "assistant",
          text: "当前最值得优先核对的是 Wagner Syndrome 与 Stickler Syndrome。前者和玻璃体液化、晶状体异常的关系更直接；后者则需要结合玻璃体形态和全身结缔组织表型进一步区分。",
          candidates: true
        }
      ]
    },
    {
      id: "macular-review",
      title: "黄斑表型复核",
      preview: "黄斑劈裂、星芒样结构...",
      time: "昨天",
      description: "整理黄斑相关体征的证据链和鉴别方向。",
      messages: [
        {
          role: "assistant",
          text: "这是一个待复核的黄斑表型分析草稿。可以继续补充体征，或从右侧选取已有证据。"
        },
        {
          role: "user",
          text: "先整理黄斑劈裂和黄斑牵拉的关联疾病。"
        }
      ]
    },
    {
      id: "optic-nerve",
      title: "视神经体征聚类",
      preview: "视盘苍白、视盘水肿...",
      time: "9 月 18 日",
      description: "对视神经相关体征做初步聚类。",
      messages: [
        {
          role: "assistant",
          text: "已准备好视神经体征的候选关系图。"
        }
      ]
    }
  ]
};
let conversationSave = Promise.resolve();
let graphView = { tx: 0, ty: 0, k: 1, key: "", selectedId: null, lastClickedId: null, apply: null, positions: new Map() };

const focusDiseases = [
  "Wagner Syndrome",
  "Stickler Syndrome",
  "Marfan Syndrome",
  "X-linked Juvenile Retinoschisis"
];

const el = (selector) => document.querySelector(selector);
const els = (selector) => [...document.querySelectorAll(selector)];

// Safely update an optional element (some header chips may be removed from the DOM).
function setText(selector, value) {
  const node = el(selector);
  if (node) {
    node.textContent = value;
  }
}

const GRAPH_NODE_LIMIT_KEY = "fundigraph-graph-node-limit";
const GRAPH_NODE_LIMIT_MIN = 3;
const GRAPH_NODE_LIMIT_MAX = 60;

function clampGraphNodeLimit(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return 10;
  return Math.min(GRAPH_NODE_LIMIT_MAX, Math.max(GRAPH_NODE_LIMIT_MIN, parsed));
}

function loadGraphNodeLimit() {
  const saved = clampGraphNodeLimit(localStorage.getItem(GRAPH_NODE_LIMIT_KEY));
  state.graphNodeLimit = saved;
  const input = el("#graph-node-limit");
  if (input) input.value = String(saved);
  return saved;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function formatTime(value) {
  return value ? new Date(value).toLocaleString("zh-CN") : "—";
}

function currentSession() {
  return state.sessions.find((session) => session.id === state.activeSession) || state.sessions[0];
}

// Stable 3-digit case code derived from the session id, so each chat keeps its
// own number and the eyebrow changes when switching conversations.
function caseCodeFor(session) {
  const id = String(session?.id || "case");
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) {
    hash = (hash * 31 + id.charCodeAt(i)) % 900;
  }
  return String(hash + 100).padStart(3, "0");
}

function showToast(message) {
  const toast = el("#toast");
  toast.textContent = message;
  toast.classList.add("show");
  window.clearTimeout(showToast.timeout);
  showToast.timeout = window.setTimeout(() => toast.classList.remove("show"), 2400);
}

/* ---------------------------- connection status ---------------------------- */

function updateConnectionPill() {
  const pill = el("#connection-pill");
  const text = el("#connection-text");
  const neo4j = state.neo4j;
  const provider = state.llmProviders.find((item) => item.id === state.selectedProvider);
  const parts = [];
  if (neo4j) {
    parts.push(neo4j.connected ? "Neo4j 已连接" : "Neo4j 未连接");
  } else {
    parts.push("Neo4j 检查中");
  }
  if (provider) {
    parts.push(provider.configured ? `${provider.shortLabel || provider.label} 已连接` : "模型未配置");
  }
  text.textContent = parts.join(" · ");
  const ok = Boolean(neo4j?.connected) && Boolean(provider?.configured);
  pill.classList.toggle("is-warn", !ok);
  pill.title = neo4j?.connected ? `${neo4j.uri} · ${neo4j.database}` : neo4j?.error || "Neo4j 尚未连接";
}

function updateDatasetStatus() {
  const neo4j = state.neo4j;
  const dot = el("#dataset-status-dot");
  const text = el("#dataset-status-text");
  if (!neo4j) {
    text.textContent = "正在检查 Neo4j 图谱…";
    return;
  }
  if (neo4j.connected) {
    const nodes = neo4j.stats?.nodes ?? 0;
    const rels = neo4j.stats?.relationships ?? 0;
    text.textContent = `Neo4j 已连接 · ${Number(nodes).toLocaleString()} 节点 / ${Number(rels).toLocaleString()} 关系`;
    dot.classList.remove("is-off");
  } else {
    text.textContent = neo4j.configured ? "Neo4j 未连接，使用本地数据" : "Neo4j 未配置";
    dot.classList.add("is-off");
  }
}

async function refreshSystemStatus(force = false) {
  try {
    const payload = await fundiGraphApi.graphStatus(force);
    state.neo4j = payload.neo4j;
  } catch (error) {
    state.neo4j = { configured: false, connected: false, error: error.message };
  }
  updateConnectionPill();
  updateDatasetStatus();
}

/* ------------------------------ auth / shell ------------------------------ */

async function showAuthenticatedApp(user) {
  state.user = user;
  el("#auth-screen").classList.add("is-hidden");
  el("#app-shell").classList.remove("is-hidden");
  const displayName = user.displayName || user.username;
  el("#profile-name").textContent = displayName;
  el("#profile-role").textContent = user.role === "admin" ? "管理员" : user.email || user.username;
  el("#user-avatar").textContent = displayName.slice(0, 2).toUpperCase();
  el("#admin-link").classList.toggle("is-hidden", user.role !== "admin");
  el("#settings-button").classList.toggle("is-hidden", user.role !== "admin");
  await Promise.all([refreshSystemStatus(true), loadLanguageModels(), loadQaRecordCount()]);
  await loadConversationHistory();
}

function showAuthScreen() {
  state.user = null;
  el("#app-shell").classList.add("is-hidden");
  el("#auth-screen").classList.remove("is-hidden");
  el("#admin-link").classList.add("is-hidden");
  el("#settings-button").classList.add("is-hidden");
}

/* ------------------------------ resizable panels ------------------------------ */

function setupResizablePanels() {
  const appShell = el("#app-shell");
  const handles = els("[data-resize]");
  const defaults = { left: 250, right: 410 };
  const limits = {
    left: { min: 190, max: 380 },
    right: { min: 300, max: 560 }
  };

  const savedLeft = Number.parseInt(localStorage.getItem("fundigraph-sidebar-width"), 10);
  const savedRight = Number.parseInt(localStorage.getItem("fundigraph-inspector-width"), 10);
  if (Number.isFinite(savedLeft)) {
    appShell.style.setProperty("--sidebar-width", `${savedLeft}px`);
  }
  if (Number.isFinite(savedRight)) {
    appShell.style.setProperty("--inspector-width", `${savedRight}px`);
  }

  handles.forEach((handle) => {
    const side = handle.dataset.resize;
    let dragging = false;
    let startX = 0;
    let startWidth = 0;

    const getWidth = () => {
      const property = side === "left" ? "--sidebar-width" : "--inspector-width";
      const fallback = defaults[side];
      const value = Number.parseInt(getComputedStyle(appShell).getPropertyValue(property), 10);
      return Number.isFinite(value) ? value : fallback;
    };

    const stopDragging = () => {
      if (!dragging) {
        return;
      }
      dragging = false;
      handle.classList.remove("is-dragging");
      document.body.classList.remove("is-resizing-panels");
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", stopDragging);
      window.removeEventListener("pointercancel", stopDragging);
    };

    const onPointerMove = (event) => {
      if (!dragging) {
        return;
      }
      const delta = event.clientX - startX;
      const rawWidth = side === "left" ? startWidth + delta : startWidth - delta;
      const nextWidth = Math.max(limits[side].min, Math.min(limits[side].max, rawWidth));
      const property = side === "left" ? "--sidebar-width" : "--inspector-width";
      appShell.style.setProperty(property, `${nextWidth}px`);
    };

    handle.addEventListener("pointerdown", (event) => {
      if (window.matchMedia("(max-width: 1040px)").matches) {
        return;
      }
      dragging = true;
      startX = event.clientX;
      startWidth = getWidth();
      handle.classList.add("is-dragging");
      document.body.classList.add("is-resizing-panels");
      handle.setPointerCapture?.(event.pointerId);
      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", stopDragging);
      window.addEventListener("pointercancel", stopDragging);
      event.preventDefault();
    });

    handle.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home"].includes(event.key)) {
        return;
      }
      event.preventDefault();
      const property = side === "left" ? "--sidebar-width" : "--inspector-width";
      const current = getWidth();
      const direction = side === "left" ? 1 : -1;
      const step = event.key === "Home" ? defaults[side] - current : (event.key === "ArrowRight" ? 1 : -1) * 20 * direction;
      const nextWidth = event.key === "Home"
        ? defaults[side]
        : Math.max(limits[side].min, Math.min(limits[side].max, current + step));
      appShell.style.setProperty(property, `${nextWidth}px`);
      localStorage.setItem(side === "left" ? "fundigraph-sidebar-width" : "fundigraph-inspector-width", `${nextWidth}`);
    });

    handle.addEventListener("pointerup", () => {
      const property = side === "left" ? "--sidebar-width" : "--inspector-width";
      const value = getWidth();
      localStorage.setItem(side === "left" ? "fundigraph-sidebar-width" : "fundigraph-inspector-width", `${value}`);
      appShell.style.setProperty(property, `${value}px`);
    });
  });
}

/* -------------------------------- history -------------------------------- */

function resetMessageSelection() {
  state.selectedMessageIndex = null;
  state.showRankingGraph = false;
  state.focusNodeId = "";
  state.expandAnchorId = "";
}

function renderHistory() {
  const list = el("#history-list");
  list.innerHTML = state.sessions
    .map((session) => renderHistoryItem(session))
    .join("");

  els("[data-session]").forEach((button) => {
    button.addEventListener("click", () => {
      state.activeSession = button.dataset.session;
      resetMessageSelection();
      renderSession({ scroll: true });
      renderHistory();
      renderGraph();
    });
  });
  els("[data-delete-session]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      await deleteConversation(button.dataset.deleteSession);
    });
  });
  el("#record-count").textContent = String(state.sessions.length);
}

function renderHistoryItem(session) {
  return `
        <div class="history-item-wrap">
          <button class="history-item ${session.id === state.activeSession ? "active" : ""}" data-session="${escapeHtml(session.id)}" type="button">
          <div class="history-title">${escapeHtml(session.title)}</div>
          <div class="history-preview">${escapeHtml(session.preview)}</div>
          <div class="history-time">${escapeHtml(session.time)}</div>
          </button>
          <button class="history-delete" data-delete-session="${escapeHtml(session.id)}" type="button" aria-label="删除${escapeHtml(session.title)}" title="删除对话">×</button>
        </div>
      `;
}

async function deleteConversation(sessionId) {
  const session = state.sessions.find((item) => item.id === sessionId);
  if (!session || !window.confirm(`确定删除“${session.title}”及其全部问答记录吗？此操作无法撤销。`)) {
    return;
  }
  const previousSessions = state.sessions;
  const previousActiveSession = state.activeSession;
  state.sessions = state.sessions.filter((item) => item.id !== sessionId);
  if (!state.sessions.length) {
    const id = `session-${Date.now()}`;
    state.sessions.push({
      id,
      title: "未命名分析",
      preview: "开始输入病例信息...",
      time: "刚刚",
      description: "新的 FundiGraph 分析会话，可以从病例描述或体征选取开始。",
      messages: [{ role: "assistant", text: "新的分析已创建。请描述病例，或者从右侧“选取”面板勾选体征。" }]
    });
  }
  if (state.activeSession === sessionId) {
    state.activeSession = state.sessions[0].id;
    resetMessageSelection();
    renderSession({ scroll: true });
  }
  renderHistory();
  renderGraph();
  try {
    await fundiGraphApi.deleteConversation(sessionId);
    await saveCurrentSession();
    showToast("对话已删除");
  } catch (error) {
    state.sessions = previousSessions;
    state.activeSession = previousActiveSession;
    renderHistory();
    renderSession();
    renderGraph();
    showToast(`删除失败：${error.message}`);
  }
}

/* ------------------------------ answer formatting ------------------------------ */

const DEFAULT_HIGHLIGHT_TERMS = ["Wagner Syndrome", "Stickler Syndrome", "玻璃体混浊"];

function highlightTerms(html, entities = []) {
  const terms = [...new Set([...(entities || []), ...DEFAULT_HIGHLIGHT_TERMS])]
    .map((item) => escapeHtml(String(item || "").trim()))
    .filter((item) => item.length >= 4)
    .sort((a, b) => b.length - a.length);
  if (!terms.length) {
    return html;
  }
  const pattern = new RegExp(terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  return html
    .split(/(<[^>]+>)/g)
    .map((part) => (part.startsWith("<") ? part : part.replace(pattern, (match) => `<span class="inline-evidence">${match}</span>`)))
    .join("");
}

function inlineMarkup(text, entities = []) {
  let html = escapeHtml(text);
  html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  return highlightTerms(html, entities);
}

function formatInline(text, entities = []) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let listItems = [];
  const flushList = () => {
    if (listItems.length) {
      out.push(`<ul class="answer-list">${listItems.join("")}</ul>`);
      listItems = [];
    }
  };
  const listItem = (content) => {
    const isCite = /^知识图谱[：:]/.test(content);
    return `<li${isCite ? ' class="kg-cite-item"' : ""}>${inlineMarkup(content, entities)}</li>`;
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      flushList();
      continue;
    }
    const bullet = line.match(/^[-*•]\s+(.*)$/);
    if (bullet) {
      listItems.push(listItem(bullet[1]));
      continue;
    }
    const numbered = line.match(/^\d+[.、)]\s+(.*)$/);
    if (numbered) {
      listItems.push(listItem(numbered[1]));
      continue;
    }
    flushList();
    if (/^知识图谱[：:]/.test(line)) {
      out.push(`<div class="kg-cite">${inlineMarkup(line, entities)}</div>`);
    } else if (/^#{1,4}\s+/.test(line)) {
      out.push(`<div class="msg-heading">${inlineMarkup(line.replace(/^#{1,4}\s+/, ""), entities)}</div>`);
    } else {
      out.push(`<div class="answer-line">${inlineMarkup(line, entities)}</div>`);
    }
  }
  flushList();
  return out.join("");
}

function parseAnswerSections(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  const sections = [];
  let current = { title: "", className: "general", lines: [] };
  const headingRe = /^(?:#{1,4}\s*)?(?:[-*•]\s*|\d+[.、)]\s*)?(?:\*\*)?([^：:*#\n]{1,18}?)(?:\*\*)?\s*[：:]\s*(.*)$/;
  for (const raw of lines) {
    const line = raw.trim();
    const match = line.match(headingRe);
    if (match) {
      const label = match[1].trim();
      const meta = SECTION_META.find((item) => item.test.test(label));
      if (meta) {
        if (current.title || current.lines.some((item) => item.trim())) {
          sections.push(current);
        }
        current = { title: label, className: meta.className, lines: [] };
        if (match[2] && match[2].trim()) {
          current.lines.push(match[2].trim());
        }
        continue;
      }
    }
    current.lines.push(raw);
  }
  if (current.title || current.lines.some((item) => item.trim())) {
    sections.push(current);
  }
  return sections;
}

function renderAnswerBody(text, entities = []) {
  const sections = parseAnswerSections(text);
  const structured = sections.some((section) => section.title);
  if (!structured) {
    return `<div class="answer-section general">${formatInline(text, entities)}</div>`;
  }
  return sections
    .map((section) => {
      const body = formatInline(section.lines.join("\n").trim(), entities);
      if (!section.title) {
        return `<div class="answer-section general">${body}</div>`;
      }
      return `
        <div class="answer-section ${section.className}">
          <div class="answer-section-title"><span>${escapeHtml(section.title)}</span></div>
          <div class="answer-section-body">${body}</div>
        </div>
      `;
    })
    .join("");
}

/* ------------------------------ graph summaries ------------------------------ */

function summarizeSeedTypes(seeds) {
  const counts = new Map();
  for (const seed of seeds || []) {
    const key = LABEL_CN[seed.label] || "其他";
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([label, count]) => `${label} ${count}`)
    .join("、");
}

function termSourceOf(term, sources) {
  const needle = String(term || "").toLowerCase();
  if (!sources || !needle) {
    return "";
  }
  if ((sources.evidence || []).some((item) => String(item).toLowerCase() === needle)) {
    return "已选体征";
  }
  if ((sources.direct || []).some((item) => String(item).toLowerCase() === needle)) {
    return "问题术语";
  }
  if ((sources.extracted || []).some((item) => String(item).toLowerCase() === needle)) {
    return "问题提取";
  }
  return "";
}

function describeQueryScope(graph) {
  const sources = graph.termSources || {};
  const parts = [];
  const evidence = (sources.evidence || []).length;
  const direct = (sources.direct || []).length;
  const extracted = (sources.extracted || []).length;
  if (evidence) {
    parts.push(`已选体征 ${evidence} 项`);
  }
  if (direct) {
    parts.push(`问题中的英文术语 ${direct} 项`);
  }
  if (extracted) {
    parts.push(`中文问题提取 ${extracted} 项`);
  }
  if (!parts.length && (graph.terms || []).length) {
    parts.push(`医学关键词 ${graph.terms.length} 项`);
  }
  return parts.join(" + ");
}

function renderKeywordList(graph) {
  const terms = graph.terms || [];
  if (!terms.length) {
    return '<span class="retrieval-empty">本次没有使用检索关键词</span>';
  }
  return terms
    .map((term) => {
      const source = termSourceOf(term, graph.termSources);
      return `<span class="retrieval-term">${escapeHtml(term)}${source ? `<em>${escapeHtml(source)}</em>` : ""}</span>`;
    })
    .join("");
}

function buildRetrievalSteps(graph) {
  const steps = [];
  const scope = describeQueryScope(graph);
  if (scope) {
    steps.push(`检索依据：${scope}`);
  }
  const stats = graph.stats || {};
  if (graph.status === "matched") {
    const types = summarizeSeedTypes(graph.seeds || []);
    steps.push(`命中 ${graph.seeds?.length || stats.seedCount || 0} 个实体${types ? `（${types}）` : ""}`);
    steps.push(`召回 ${stats.nodeCount || 0} 节点 / ${stats.linkCount || 0} 关系`);
  } else if (graph.status === "no-match") {
    steps.push("未命中直接实体");
  } else if (graph.status === "disconnected") {
    steps.push("Neo4j 未连接");
  } else if (graph.status === "error") {
    steps.push("图谱检索出错");
  }
  return steps;
}

function renderRetrievalStrip(message) {
  const graph = message.meta?.graph;
  if (!graph) {
    return "";
  }
  const steps = buildRetrievalSteps(graph);
  if (message.meta?.model) {
    steps.push(`${message.meta.providerLabel || "模型"} 生成回答`);
  }
  if (!steps.length) {
    return "";
  }
  const hasTerms = Boolean((graph.terms || []).length);
  return `
    <div class="retrieval-strip">
      <span class="retrieval-strip-label">检索过程</span>
      ${steps
        .map((step, index) => `${index ? '<span class="strip-arrow">→</span>' : ""}<span class="strip-step">${escapeHtml(step)}</span>`)
        .join("")}
      ${
        hasTerms
          ? `<details class="retrieval-keywords"><summary>查看检索关键词</summary><div class="retrieval-keyword-list">${renderKeywordList(graph)}</div></details>`
          : ""
      }
    </div>`;
}

function graphStatusLabel(graph) {
  if (!graph) {
    return "";
  }
  switch (graph.status) {
    case "matched":
      return `引用图谱 ${graph.stats?.nodeCount ?? 0} 节点 / ${graph.stats?.linkCount ?? 0} 关系`;
    case "no-match":
      return "已检索图谱 · 未命中";
    case "disconnected":
      return "Neo4j 未连接";
    case "error":
      return "图谱检索出错";
    default:
      return "";
  }
}

function messageHasGraph(message) {
  const graph = message?.meta?.graph;
  return Boolean(graph && (graph.nodes?.length || graph.links?.length || graph.seeds?.length));
}

function ensureSelectedMessageIndex() {
  const session = currentSession();
  const current = session.messages[state.selectedMessageIndex];
  if (current && messageHasGraph(current)) {
    return;
  }
  let last = -1;
  session.messages.forEach((message, index) => {
    if (messageHasGraph(message)) {
      last = index;
    }
  });
  state.selectedMessageIndex = last >= 0 ? last : null;
}

function renderSession({ scroll = false } = {}) {
  const session = currentSession();
  ensureSelectedMessageIndex();
  el("#case-title").textContent = session.title;
  el("#breadcrumb-title").textContent = session.title;
  el("#case-eyebrow").textContent = `CASE ${caseCodeFor(session)} · FUNDIGRAPH REASONING`;
  el("#case-description").textContent = session.description;
  const conversation = el("#conversation");
  conversation.innerHTML = session.messages
    .map((message, index) => {
      const isUser = message.role === "user";
      if (message.pending) {
        return `
          <article class="message-row assistant">
            <div class="message-avatar">FG</div>
            <div class="message-body">
              <div class="message-meta">
                <strong>FundiGraph</strong>
                <span>正在思考</span>
              </div>
              <div class="message-bubble typing"><span class="typing-dot"></span><span class="typing-dot"></span><span class="typing-dot"></span>${escapeHtml(message.text || "正在生成回答…")}</div>
            </div>
          </article>
        `;
      }
      const meta = message.meta || null;
      const hasGraph = !isUser && messageHasGraph(message);
      const selected = hasGraph && index === state.selectedMessageIndex && !state.showRankingGraph;
      const metaParts = [];
      if (meta) {
        metaParts.push(`${meta.providerLabel || meta.provider || "模型"}${meta.model ? ` · ${meta.model}` : ""}`);
        if (meta.latencyMs) {
          metaParts.push(`${(meta.latencyMs / 1000).toFixed(1)}s`);
        }
      }
      const entities = isUser
        ? []
        : [
            ...new Set([
              ...(meta?.graph?.seeds || []).map((seed) => seed.name),
              ...(meta?.graph?.nodes || []).map((node) => node.n)
            ])
          ].filter(Boolean);
      const bubble = isUser ? formatInline(message.text) : renderAnswerBody(message.text, entities);
      return `
        <article class="message-row ${isUser ? "user" : "assistant"} ${hasGraph ? "selectable" : ""} ${selected ? "selected" : ""}" ${hasGraph ? `data-message-index="${index}"` : ""}>
          <div class="message-avatar">${isUser ? "你" : "FG"}</div>
          <div class="message-body">
            <div class="message-meta">
              <strong>${isUser ? "你" : "FundiGraph"}</strong>
              <span>${isUser ? "提问" : metaParts.length ? escapeHtml(metaParts.join(" · ")) : "分析助手"}</span>
            </div>
            ${!isUser ? renderRetrievalStrip(message) : ""}
            <div class="message-bubble">${bubble}</div>
            ${
              hasGraph
                ? `<button class="graph-hint ${selected ? "is-active" : ""}" type="button" data-graph-jump="${index}">
                    <span class="graph-hint-dot"></span>${selected ? "右侧正在展示本次知识图谱" : "点击查看本次知识图谱"} · ${meta.graph.stats?.nodeCount ?? 0} 节点 / ${meta.graph.stats?.linkCount ?? 0} 关系
                  </button>`
                : ""
            }
            ${message.candidates ? renderCandidateSummary() : ""}
          </div>
        </article>
      `;
    })
    .join("");

  els(".message-row[data-message-index]").forEach((row) => {
    row.addEventListener("click", (event) => {
      if (event.target.closest("a, details, summary, button")) {
        return;
      }
      selectMessage(Number(row.dataset.messageIndex));
    });
  });
  els("[data-graph-jump]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      selectMessage(Number(button.dataset.graphJump));
    });
  });

  if (scroll) {
    conversation.scrollTop = conversation.scrollHeight;
  }
}

function selectMessage(index) {
  const session = currentSession();
  const message = session.messages[index];
  if (!messageHasGraph(message)) {
    return;
  }
  const unchanged = state.selectedMessageIndex === index && !state.showRankingGraph;
  state.selectedMessageIndex = index;
  state.showRankingGraph = false;
  if (!unchanged) {
    state.focusNodeId = "";
    state.expandAnchorId = "";
    renderSession();
  }
  renderGraph();
}

/* ------------------------------ ranking / graph ------------------------------ */

function getDiseaseRows(disease) {
  return state.dataRows.filter((row) => row[4] === disease);
}

function getDiseasePhenotypes(disease) {
  const local = getDiseaseRows(disease).map((row) => row[3]).filter(Boolean);
  const fromGraph = state.graphPhenotypes.get(disease) || [];
  return [...new Set([...fromGraph, ...local])];
}

function getFocusedDiseases() {
  const fromMessage = (state.rankingDiseases || []).slice(0, 6);
  if (fromMessage.length) {
    return fromMessage;
  }
  const available = focusDiseases.filter((disease) => state.diseases.has(disease));
  return available.length >= 3 ? available : [...state.diseases.keys()].slice(0, 4);
}

function getRanking() {
  const selected = [...state.selectedEvidence];
  return getFocusedDiseases()
    .map((disease) => {
      const phenotypes = getDiseasePhenotypes(disease);
      const matches = selected.filter((evidence) => phenotypes.includes(evidence));
      const matchRatio = selected.length ? matches.length / selected.length : 0;
      const specificity = phenotypes.length ? matches.length / Math.min(phenotypes.length, 20) : 0;
      const coverage = phenotypes.length ? matches.length / Math.min(selected.length || 1, phenotypes.length) : 0;
      const score = Math.min(99, Math.round((matchRatio * 0.6 + specificity * 0.25 + coverage * 0.15) * 100));
      return {
        disease,
        phenotypes,
        matches,
        score: score || (matches.length ? 10 : 4)
      };
    })
    .sort((a, b) => b.score - a.score);
}

function renderCandidateSummary() {
  const ranking = getRanking().slice(0, 3);
  return `
    <div class="candidate-summary">
      <div class="candidate-summary-title">Top candidates · FundiGraph ranking</div>
      ${ranking
        .map(
          (item, index) => `
            <div class="candidate-row">
              <span class="candidate-rank">0${index + 1}</span>
              <span class="candidate-name">${escapeHtml(item.disease)}</span>
              <span class="candidate-match">${item.score}%</span>
            </div>
          `
        )
        .join("")}
    </div>
  `;
}

function renderRanking() {
  el("#ranking-list").innerHTML = getRanking()
    .map(
      (item, index) => `
        <div class="ranking-card">
          <div class="ranking-topline">
            <span class="ranking-name"><span style="color:#9aa7b8;margin-right:5px">0${index + 1}</span>${escapeHtml(item.disease)}</span>
            <span class="ranking-score">${item.score}%</span>
          </div>
          <div class="score-track"><div class="score-fill" style="width:${item.score}%"></div></div>
          <div class="ranking-meta">
            <span>${item.matches.length} / ${state.selectedEvidence.size} 个体征命中</span>
            <span>${item.phenotypes.length} 条关联</span>
          </div>
        </div>
      `
    )
    .join("");
}

function renderSelection() {
  const phenotypes = getAllAvailablePhenotypes();
  el("#selection-list").innerHTML = phenotypes
    .slice(0, 12)
    .map((phenotype) => {
      const row = state.dataRows.find((candidate) => candidate[3] === phenotype);
      return `
        <label class="selection-item">
          <input type="checkbox" data-evidence="${escapeHtml(phenotype)}" ${state.selectedEvidence.has(phenotype) ? "checked" : ""} />
          <span class="selection-item-label">${escapeHtml(phenotype)}</span>
          <span class="selection-item-id">${escapeHtml(row?.[5] || "FG")}</span>
        </label>
      `;
    })
    .join("");

  els("[data-evidence]").forEach((input) => {
    input.addEventListener("change", () => {
      if (input.checked) {
        state.selectedEvidence.add(input.dataset.evidence);
      } else {
        state.selectedEvidence.delete(input.dataset.evidence);
      }
      renderAnalysis();
    });
  });

  el("#selection-summary").textContent = `${state.selectedEvidence.size} 个证据正在参与评分`;
}

function getAllAvailablePhenotypes() {
  const focusPhenotypes = getFocusedDiseases().flatMap(getDiseasePhenotypes);
  return [...new Set([...state.selectedEvidence, ...focusPhenotypes])].filter(Boolean);
}

function renderAnalysis() {
  renderGraph();
  renderEvidenceSummary();
  renderRanking();
  renderSelection();
  renderSession();
}

/* ------------------------------ interactive graph ------------------------------ */

function nodeKind(label) {
  if (["Forth", "Third", "Second", "First"].includes(label)) {
    return "disease";
  }
  if (label === "Staging_typing") {
    return "staging";
  }
  if (["Physical_sign", "Symptom", "OCT_sign"].includes(label)) {
    return "phenotype";
  }
  if (label === "Gene") {
    return "gene";
  }
  return "other";
}

function shortenLabel(value, maxLength = 16) {
  const text = String(value || "");
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function shortRelType(type) {
  const text = String(type || "")
    .replace(/^Has /i, "")
    .replace(/^Classified as$/i, "分型");
  return shortenLabel(text, 14);
}

function splitNodeLabel(name, kind, radius) {
  const maxChars = kind === "disease" ? 10 : 9;
  const clean = String(name || "").trim();
  if (clean.length <= maxChars) {
    return [clean];
  }
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length > 1) {
    const lines = [];
    let current = "";
    words.forEach((word) => {
      if (!current) {
        current = word;
      } else if ((current + " " + word).length <= maxChars + 3) {
        current += " " + word;
      } else {
        lines.push(current);
        current = word;
      }
    });
    if (current) lines.push(current);
    if (lines.length <= 2 && lines.every((line) => line.length <= maxChars + 4)) {
      return lines.map((line) => shortenLabel(line, maxChars + 4));
    }
  }
  const half = Math.ceil(clean.length / 2);
  const breakAt = clean.lastIndexOf(" ", half) > 2 ? clean.lastIndexOf(" ", half) : half;
  return [shortenLabel(clean.slice(0, breakAt).trim(), maxChars + 2), shortenLabel(clean.slice(breakAt).trim(), maxChars + 2)];
}

function createRng(seedText) {
  let seed = 2166136261;
  for (let i = 0; i < seedText.length; i += 1) {
    seed ^= seedText.charCodeAt(i);
    seed = Math.imul(seed, 16777619);
  }
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function layoutForce(nodes, links, options = {}) {
  const rng = createRng(nodes.map((node) => `${node.id}|${node.name}`).join("|"));
  const centerX = GRAPH_WIDTH / 2;
  const centerY = GRAPH_HEIGHT / 2;
  const previous = options.positions || null;
  const anchorPos = options.anchorId && previous ? previous.get(options.anchorId) : null;
  const boundR = Math.min(GRAPH_WIDTH, GRAPH_HEIGHT) / 2 - 30;
  const nodeRadius = (node) => 16 + Math.min(18, String(node.name).length * 2.2);
  const clampCircle = (node) => {
    const dx = node.x - centerX;
    const dy = node.y - centerY;
    const dist = Math.hypot(dx, dy);
    if (dist > boundR) {
      node.x = centerX + (dx / dist) * boundR;
      node.y = centerY + (dy / dist) * boundR;
    }
  };
  let placedNew = 0;
  nodes.forEach((node) => {
    const prev = previous?.get(node.id);
    if (prev) {
      node.x = prev.x;
      node.y = prev.y;
      return;
    }
    const angle = rng() * Math.PI * 2;
    const radius = 40 + rng() * 80;
    if (anchorPos) {
      const ring = 74 + (placedNew % 4) * 26;
      node.x = anchorPos.x + Math.cos(angle) * ring;
      node.y = anchorPos.y + Math.sin(angle) * ring;
      clampCircle(node);
      placedNew += 1;
      return;
    }
    let cx = centerX;
    let cy = centerY;
    const kind = nodeKind(node.label);
    if (kind === "disease") {
      cx = 118;
    } else if (kind === "phenotype") {
      cx = 302;
    } else if (kind === "staging") {
      cy = 130;
    }
    node.x = cx + Math.cos(angle) * radius * 0.5;
    node.y = cy + Math.sin(angle) * radius * 0.8;
  });
  const indexById = new Map(nodes.map((node, index) => [node.id, index]));
  const pairs = links
    .map((link) => [indexById.get(link.source), indexById.get(link.target)])
    .filter(([a, b]) => a !== undefined && b !== undefined && a !== b);
  const minDistBase = 58;
  const rest = 84;
  const iterations = previous ? 160 : 380;
  const maxStepBase = previous ? 6 : 10;
  for (let iter = 0; iter < iterations; iter += 1) {
    const fx = new Array(nodes.length).fill(0);
    const fy = new Array(nodes.length).fill(0);
    const t = iter / iterations;
    const maxStep = maxStepBase * (1 - t * 0.55);
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        let dx = nodes[i].x - nodes[j].x;
        let dy = nodes[i].y - nodes[j].y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) {
          dx = (rng() - 0.5) * 2;
          dy = (rng() - 0.5) * 2;
          d2 = dx * dx + dy * dy + 0.01;
        }
        const d = Math.sqrt(d2);
        const minDist = minDistBase + (nodeRadius(nodes[i]) + nodeRadius(nodes[j])) * 0.35;
        if (d < minDist) {
          const push = (minDist - d) * 0.12;
          fx[i] += (dx / d) * push;
          fy[i] += (dy / d) * push;
          fx[j] -= (dx / d) * push;
          fy[j] -= (dy / d) * push;
        } else {
          const push = 180 / d2;
          fx[i] += (dx / d) * push;
          fy[i] += (dy / d) * push;
          fx[j] -= (dx / d) * push;
          fy[j] -= (dy / d) * push;
        }
      }
    }
    for (const [a, b] of pairs) {
      const dx = nodes[b].x - nodes[a].x;
      const dy = nodes[b].y - nodes[a].y;
      const d = Math.sqrt(dx * dx + dy * dy) || 0.01;
      const force = (d - rest) * 0.016;
      fx[a] += (dx / d) * force;
      fy[a] += (dy / d) * force;
      fx[b] -= (dx / d) * force;
      fy[b] -= (dy / d) * force;
    }
    for (let i = 0; i < nodes.length; i += 1) {
      fx[i] += (centerX - nodes[i].x) * 0.006;
      fy[i] += (centerY - nodes[i].y) * 0.006;
      const step = Math.max(-maxStep, Math.min(maxStep, fx[i]));
      const stepY = Math.max(-maxStep, Math.min(maxStep, fy[i]));
      nodes[i].x += step;
      nodes[i].y += stepY;
      clampCircle(nodes[i]);
    }
  }
}

function renderNodeInfo(node, graph, options = {}) {
  const info = el("#graph-node-info");
  if (!node) {
    info.classList.add("is-hidden");
    info.innerHTML = "";
    return;
  }
  const nameById = new Map(graph.nodes.map((item) => [item.id, item.name]));
  const relations = [];
  graph.links.forEach((link) => {
    if (link.source === node.id) {
      relations.push({ from: node.name, type: link.type, to: nameById.get(link.target) || "" });
    } else if (link.target === node.id) {
      relations.push({ from: nameById.get(link.source) || "", type: link.type, to: node.name });
    }
  });
  const kind = nodeKind(node.label);
  const expanding = Boolean(options.expanding);
  info.classList.remove("is-hidden");
  info.innerHTML = `
    <div class="node-info-head">
      <span class="node-type-chip kind-${kind}">${escapeHtml(KIND_LABEL[kind] || "实体")}</span>
      <strong>${escapeHtml(node.name)}</strong>
      ${node.sub ? `<em>${escapeHtml(node.sub)}</em>` : ""}
      ${
        options.expandable
          ? `<button class="soft-button node-expand-button" type="button" data-expand-node ${expanding ? "disabled" : ""}>${expanding ? "展开中…" : "展开下级节点"}</button>`
          : ""
      }
    </div>
    ${
      relations.length
        ? `<div class="node-info-rels">${relations
            .slice(0, 8)
            .map(
              (rel) =>
                `<div class="node-info-rel"><span>${escapeHtml(rel.from)}</span><i>${escapeHtml(rel.type)}</i><span>${escapeHtml(rel.to)}</span></div>`
            )
            .join("")}${relations.length > 8 ? `<div class="node-info-more">… 共 ${relations.length} 条关系</div>` : ""}</div>`
        : '<div class="node-info-empty">该节点在当前图中没有显示关系</div>'
    }
    ${options.expandable ? '<div class="node-info-tip">点击「展开下级节点」或双击节点，可从 Neo4j 查询它的更多关联实体</div>' : ""}
  `;
  if (options.expandable && typeof options.onExpand === "function") {
    info.querySelector("[data-expand-node]")?.addEventListener("click", (event) => {
      event.stopPropagation();
      options.onExpand(node);
    });
  }
}

let graphViewAnim = 0;

function animateGraphView(targetTx, targetTy, targetK, duration = 900) {
  const token = ++graphViewAnim;
  const startTx = graphView.tx;
  const startTy = graphView.ty;
  const startK = graphView.k;
  const startTime = performance.now();
  const easeOut = (t) => 1 - Math.pow(1 - t, 3);
  const step = (now) => {
    if (token !== graphViewAnim) {
      return;
    }
    const t = Math.min(1, (now - startTime) / duration);
    const e = easeOut(t);
    graphView.tx = startTx + (targetTx - startTx) * e;
    graphView.ty = startTy + (targetTy - startTy) * e;
    graphView.k = startK + (targetK - startK) * e;
    graphView.apply?.();
    if (t < 1) {
      requestAnimationFrame(step);
    }
  };
  requestAnimationFrame(step);
}

function centerOnGraphNode(nodeId, { scale = 1.5, duration = 900 } = {}) {
  const pos = graphView.positions?.get(nodeId);
  if (!pos || typeof graphView.apply !== "function") {
    return;
  }
  animateGraphView(GRAPH_WIDTH / 2 - scale * pos.x, GRAPH_HEIGHT / 2 - scale * pos.y, scale, duration);
  const svg = el("#knowledge-graph");
  if (!svg) {
    return;
  }
  const nodeEl = [...svg.querySelectorAll(".graph-node")].find((item) => item.dataset.nodeId === nodeId);
  if (nodeEl) {
    nodeEl.classList.remove("is-pulsing");
    void nodeEl.getBoundingClientRect();
    nodeEl.classList.add("is-pulsing");
  }
}

function mountInteractiveGraph(svg, graph, options = {}) {
  const { nodes, links } = graph;
  const nodeIndex = new Map(nodes.map((node, index) => [node.id, index]));
  const validLinks = links.filter(
    (link) => nodeIndex.has(link.source) && nodeIndex.has(link.target) && link.source !== link.target
  );

  const radiusOf = (node) => {
    const kind = nodeKind(node?.label);
    return kind === "disease" ? 23 : kind === "phenotype" ? 18 : 16;
  };
  const edgeEndpoints = (s, t, sNode, tNode) => {
    const dx = t.x - s.x;
    const dy = t.y - s.y;
    const dist = Math.hypot(dx, dy) || 1;
    const ux = dx / dist;
    const uy = dy / dist;
    const sr = radiusOf(sNode) + 2;
    const tr = radiusOf(tNode) + 7;
    return { x1: s.x + ux * sr, y1: s.y + uy * sr, x2: t.x - ux * tr, y2: t.y - uy * tr };
  };

  if (options.resetTransform || graphView.key !== options.key) {
    const keepSelected =
      options.keepSelection && graphView.selectedId && nodeIndex.has(graphView.selectedId) ? graphView.selectedId : null;
    graphView = { tx: 0, ty: 0, k: 1, key: options.key || "", selectedId: keepSelected, lastClickedId: null, apply: null, positions: new Map() };
  }
  if (graphView.selectedId && !nodeIndex.has(graphView.selectedId)) {
    graphView.selectedId = null;
  }

  const edgeMarkup = validLinks
    .map((link, index) => {
      const s = nodes[nodeIndex.get(link.source)];
      const t = nodes[nodeIndex.get(link.target)];
      const p = edgeEndpoints(s, t, s, t);
      return `<path class="graph-edge ${link.active ? "active" : ""}" data-edge-index="${index}" d="M ${p.x1.toFixed(1)} ${p.y1.toFixed(1)} L ${p.x2.toFixed(1)} ${p.y2.toFixed(1)}"><title>${escapeHtml(s.name)} -[${escapeHtml(link.type)}]-> ${escapeHtml(t.name)}</title></path>`;
    })
    .join("");

  const edgeLabelMarkup = validLinks
    .map((link, index) => {
      const s = nodes[nodeIndex.get(link.source)];
      const t = nodes[nodeIndex.get(link.target)];
      const text = shortRelType(link.type);
      const w = Math.max(30, text.length * 6 + 12);
      return `<g class="graph-edge-label" data-edge-label="${index}" transform="translate(${((s.x + t.x) / 2).toFixed(1)} ${((s.y + t.y) / 2).toFixed(1)})"><rect x="${(-w / 2).toFixed(1)}" y="-8" width="${w.toFixed(1)}" height="16" rx="8"></rect><text y="3">${escapeHtml(text)}</text></g>`;
    })
    .join("");

  const nodeMarkup = nodes
    .map((node, index) => {
      const kind = nodeKind(node.label);
      const radius = radiusOf(node);
      const name = String(node.name || "");
      const hasSub = Boolean(node.sub);
      const lines = splitNodeLabel(name, kind, radius);
      const fontSize = lines.length > 1 ? 8 : 9;
      const lineHeight = 9;
      const blockH = lines.length * lineHeight;
      const labelTop = hasSub ? -3 - (blockH - 9) / 2 : 3 - (blockH - 9) / 2;
      const labelMarkup = lines
        .map((line, li) => `<tspan x="0" y="${(labelTop + li * lineHeight).toFixed(1)}">${escapeHtml(line)}</tspan>`)
        .join("");
      const sub = node.sub
        ? `<text class="node-sub" y="${kind === "disease" ? 13 : 12}">${escapeHtml(node.sub)}</text>`
        : "";
      return `
        <g class="graph-node kind-${kind} ${node.seed ? "seed" : ""} ${node.expanded ? "is-expanded" : ""}" data-node-index="${index}" data-node-id="${escapeHtml(node.id)}" transform="translate(${node.x.toFixed(1)}, ${node.y.toFixed(1)})">
          <title>${escapeHtml(name)}</title>
          <circle class="node-glow" r="${radius + 8}" />
          ${node.seed ? `<circle class="seed-ring" r="${radius + 5}" />` : ""}
          <circle class="node-core" r="${radius}" />
          ${node.expanded ? `<circle class="node-expanded-mark" r="${radius - 4}" />` : ""}
          <text class="node-label" style="font-size:${fontSize}px">${labelMarkup}</text>
          ${sub}
        </g>
      `;
    })
    .join("");

  const defsMarkup = `<defs>
    <marker id="fg-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1 L 9 5 L 0 9 z" class="fg-arrow-head"></path>
    </marker>
    <marker id="fg-arrow-hot" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1 L 9 5 L 0 9 z" class="fg-arrow-head-hot"></path>
    </marker>
  </defs>`;

  svg.innerHTML = `${defsMarkup}<g class="graph-viewport"><g class="graph-edges">${edgeMarkup}</g><g class="graph-edge-labels">${edgeLabelMarkup}</g><g class="graph-nodes">${nodeMarkup}</g></g>`;
  svg.classList.add("is-interactive");

  const viewport = svg.querySelector(".graph-viewport");
  const nodeEls = [...svg.querySelectorAll(".graph-node")];
  const edgeEls = [...svg.querySelectorAll(".graph-edge")];
  const edgeLabelEls = [...svg.querySelectorAll(".graph-edge-label")];
  const positions = new Map(nodes.map((node) => [node.id, { x: node.x, y: node.y }]));
  graphView.positions = positions;

  const applyTransform = () => {
    viewport.setAttribute(
      "transform",
      `translate(${graphView.tx.toFixed(1)} ${graphView.ty.toFixed(1)}) scale(${graphView.k.toFixed(3)})`
    );
  };
  graphView.apply = applyTransform;
  applyTransform();

  let hoverId = null;
  const applyHighlight = () => {
    const focusId = hoverId || graphView.selectedId;
    const neighbors = new Set();
    if (focusId) {
      validLinks.forEach((link) => {
        if (link.source === focusId) neighbors.add(link.target);
        if (link.target === focusId) neighbors.add(link.source);
      });
    }
    nodeEls.forEach((nodeEl, index) => {
      const id = nodes[index].id;
      nodeEl.classList.toggle("selected", Boolean(graphView.selectedId) && id === graphView.selectedId);
      nodeEl.classList.toggle("hovered", Boolean(hoverId) && id === hoverId);
      nodeEl.classList.toggle("dimmed", Boolean(focusId) && id !== focusId && !neighbors.has(id));
    });
    edgeEls.forEach((line, index) => {
      const link = validLinks[index];
      const hot = Boolean(focusId) && (link.source === focusId || link.target === focusId);
      line.classList.toggle("hot", hot);
      line.classList.toggle("dimmed", Boolean(focusId) && !hot);
    });
    edgeLabelEls.forEach((label, index) => {
      const link = validLinks[index];
      const hot = Boolean(focusId) && (link.source === focusId || link.target === focusId);
      label.classList.toggle("hot", hot);
    });
  };
  const refreshHighlights = () => applyHighlight();
  nodeEls.forEach((nodeEl, index) => {
    nodeEl.addEventListener("pointerenter", () => {
      hoverId = nodes[index].id;
      applyHighlight();
    });
    nodeEl.addEventListener("pointerleave", () => {
      if (hoverId === nodes[index].id) {
        hoverId = null;
        applyHighlight();
      }
    });
  });

  const updatePositions = (movedId) => {
    const movedIndex = nodeIndex.get(movedId);
    const pos = positions.get(movedId);
    if (nodeEls[movedIndex] && pos) {
      nodeEls[movedIndex].setAttribute("transform", `translate(${pos.x.toFixed(1)}, ${pos.y.toFixed(1)})`);
    }
    validLinks.forEach((link, index) => {
      if (link.source !== movedId && link.target !== movedId) {
        return;
      }
      const sPos = positions.get(link.source);
      const tPos = positions.get(link.target);
      const line = edgeEls[index];
      if (line && sPos && tPos) {
        const sNode = nodes[nodeIndex.get(link.source)];
        const tNode = nodes[nodeIndex.get(link.target)];
        const p = edgeEndpoints(sPos, tPos, sNode, tNode);
        line.setAttribute("d", `M ${p.x1.toFixed(1)} ${p.y1.toFixed(1)} L ${p.x2.toFixed(1)} ${p.y2.toFixed(1)}`);
      }
      const label = edgeLabelEls[index];
      if (label && sPos && tPos) {
        label.setAttribute("transform", `translate(${((sPos.x + tPos.x) / 2).toFixed(1)} ${((sPos.y + tPos.y) / 2).toFixed(1)})`);
      }
    });
  };

  const snapBackNode = (id, fromX, fromY, toX, toY) => {
    const token = ++graphViewAnim;
    const startTime = performance.now();
    const duration = 420;
    const step = (now) => {
      if (token !== graphViewAnim) {
        return;
      }
      const t = Math.min(1, (now - startTime) / duration);
      const e = 1 - Math.pow(1 - t, 3);
      const pos = positions.get(id);
      if (!pos) {
        return;
      }
      pos.x = fromX + (toX - fromX) * e;
      pos.y = fromY + (toY - fromY) * e;
      updatePositions(id);
      if (t < 1) {
        requestAnimationFrame(step);
      }
    };
    requestAnimationFrame(step);
  };

  const toWorld = (event) => {
    const pt = svg.createSVGPoint();
    pt.x = event.clientX;
    pt.y = event.clientY;
    const ctm = svg.getScreenCTM();
    if (!ctm) {
      return { x: 0, y: 0 };
    }
    const p = pt.matrixTransform(ctm.inverse());
    return { x: (p.x - graphView.tx) / graphView.k, y: (p.y - graphView.ty) / graphView.k };
  };

  const context = { nodes, links: validLinks, getSelectedId: () => graphView.selectedId };
  if (graphView.selectedId) {
    const selectedNode = nodes[nodeIndex.get(graphView.selectedId)];
    if (selectedNode && options.onSelect) {
      options.onSelect(selectedNode, context);
    }
  } else if (options.onSelect) {
    options.onSelect(null, context);
  }
  refreshHighlights();

  let dragState = null;
  svg.onpointerdown = (event) => {
    if (event.button !== undefined && event.button !== 0) {
      return;
    }
    graphViewAnim += 1;
    const nodeEl = event.target.closest?.(".graph-node");
    const ctm = svg.getScreenCTM();
    if (nodeEl) {
      const index = Number(nodeEl.dataset.nodeIndex);
      const node = nodes[index];
      const pos = positions.get(node.id);
      dragState = {
        type: "node",
        id: node.id,
        node,
        startWorld: toWorld(event),
        startX: pos.x,
        startY: pos.y,
        moved: false,
        pointerId: event.pointerId
      };
    } else {
      dragState = {
        type: "pan",
        startClientX: event.clientX,
        startClientY: event.clientY,
        startTx: graphView.tx,
        startTy: graphView.ty,
        scaleX: ctm ? 1 / ctm.a : 1,
        scaleY: ctm ? 1 / ctm.d : 1,
        moved: false,
        pointerId: event.pointerId
      };
    }
    try {
      svg.setPointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
    event.preventDefault();
  };

  svg.onpointermove = (event) => {
    if (!dragState) {
      return;
    }
    if (dragState.type === "node") {
      const world = toWorld(event);
      const dx = world.x - dragState.startWorld.x;
      const dy = world.y - dragState.startWorld.y;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
        dragState.moved = true;
      }
      const pos = positions.get(dragState.id);
      let nx = dragState.startX + dx;
      let ny = dragState.startY + dy;
      const dist = Math.hypot(nx - GRAPH_WIDTH / 2, ny - GRAPH_HEIGHT / 2);
      const boundR = Math.min(GRAPH_WIDTH, GRAPH_HEIGHT) / 2 - 30;
      if (dist > boundR) {
        nx = GRAPH_WIDTH / 2 + ((nx - GRAPH_WIDTH / 2) / dist) * boundR;
        ny = GRAPH_HEIGHT / 2 + ((ny - GRAPH_HEIGHT / 2) / dist) * boundR;
      }
      pos.x = nx;
      pos.y = ny;
      updatePositions(dragState.id);
    } else {
      const dx = event.clientX - dragState.startClientX;
      const dy = event.clientY - dragState.startClientY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        dragState.moved = true;
      }
      graphView.tx = dragState.startTx + dx * dragState.scaleX;
      graphView.ty = dragState.startTy + dy * dragState.scaleY;
      applyTransform();
    }
  };

  const finishDrag = () => {
    if (!dragState) {
      return;
    }
    const finished = dragState;
    dragState = null;
    try {
      svg.releasePointerCapture(finished.pointerId);
    } catch {
      /* ignore */
    }
    if (finished.type === "node" && finished.moved) {
      const pos = positions.get(finished.id);
      if (pos) {
        snapBackNode(finished.id, pos.x, pos.y, finished.startX, finished.startY);
      }
    } else if (finished.type === "node" && !finished.moved) {
      graphView.lastClickedId = finished.id;
      graphView.selectedId = graphView.selectedId === finished.id ? null : finished.id;
      refreshHighlights();
      const node = graphView.selectedId ? finished.node : null;
      if (options.onSelect) {
        options.onSelect(node, context);
      }
      if (node && options.onNodeClick) {
        options.onNodeClick(node, context);
      }
    } else if (finished.type === "pan" && !finished.moved) {
      graphView.selectedId = null;
      refreshHighlights();
      if (options.onSelect) {
        options.onSelect(null, context);
      }
    }
  };
  svg.onpointerup = finishDrag;
  svg.onpointercancel = finishDrag;

  svg.ondblclick = (event) => {
    if (typeof options.onNodeExpand !== "function") {
      return;
    }
    const nodeEl = event.target.closest?.(".graph-node");
    const fallbackId = graphView.lastClickedId || graphView.selectedId;
    const node = nodeEl
      ? nodes[Number(nodeEl.dataset.nodeIndex)]
      : fallbackId
        ? nodes[nodeIndex.get(fallbackId)]
        : null;
    if (!node) {
      return;
    }
    event.preventDefault();
    if (graphView.selectedId !== node.id) {
      graphView.selectedId = node.id;
      refreshHighlights();
      if (options.onSelect) {
        options.onSelect(node, context);
      }
    }
    options.onNodeExpand(node, context);
  };

  svg.onwheel = (event) => {
    event.preventDefault();
    graphViewAnim += 1;
    const ctm = svg.getScreenCTM();
    if (!ctm) {
      return;
    }
    const pt = svg.createSVGPoint();
    pt.x = event.clientX;
    pt.y = event.clientY;
    const p = pt.matrixTransform(ctm.inverse());
    const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
    const nextK = Math.max(0.55, Math.min(2.6, graphView.k * factor));
    const worldX = (p.x - graphView.tx) / graphView.k;
    const worldY = (p.y - graphView.ty) / graphView.k;
    graphView.k = nextK;
    graphView.tx = p.x - worldX * nextK;
    graphView.ty = p.y - worldY * nextK;
    applyTransform();
  };
}

function buildRankingGraph() {
  const diseases = getRanking().slice(0, 4);
  const phenotypeSet = new Set();
  diseases.forEach((item) => item.phenotypes.slice(0, 7).forEach((phenotype) => phenotypeSet.add(phenotype)));
  state.selectedEvidence.forEach((evidence) => phenotypeSet.add(evidence));
  const phenotypes = [...phenotypeSet].slice(0, 12);

  const diseasePositions = [
    { x: 105, y: 82 },
    { x: 312, y: 82 },
    { x: 108, y: 282 },
    { x: 312, y: 282 }
  ];
  const phenotypePositions = phenotypes.map((_, index) => {
    const col = index % 4;
    const row = Math.floor(index / 4);
    return { x: 52 + col * 105, y: 168 + row * 44 };
  });
  const phenotypeIndex = new Map(phenotypes.map((name, index) => [name, index]));

  const nodes = [];
  const links = [];
  diseases.forEach((item, index) => {
    const point = diseasePositions[index];
    nodes.push({
      id: `d:${item.disease}`,
      name: item.disease,
      label: "Forth",
      x: point.x,
      y: point.y,
      sub: `${item.score}%`
    });
  });
  phenotypes.forEach((name, index) => {
    const point = phenotypePositions[index];
    nodes.push({
      id: `p:${name}`,
      name,
      label: "Physical_sign",
      x: point.x,
      y: point.y,
      sub: state.selectedEvidence.has(name) ? "已选" : ""
    });
  });
  diseases.forEach((item) => {
    item.phenotypes.slice(0, 7).forEach((phenotype) => {
      if (!phenotypeIndex.has(phenotype)) {
        return;
      }
      links.push({
        source: `d:${item.disease}`,
        target: `p:${phenotype}`,
        type: "Has physical sign",
        active: state.selectedEvidence.has(phenotype)
      });
    });
  });
  return { nodes, links };
}

function renderRankingGraphView(svg) {
  const graph = buildRankingGraph();
  const key = `ranking:${graph.nodes.map((node) => node.id).join("|")}`;
  mountInteractiveGraph(svg, graph, {
    key,
    resetTransform: graphView.key !== key,
    onSelect: (node, context) => renderNodeInfo(node, context),
    onNodeClick: (node) => {
      if (!node.id.startsWith("p:")) {
        return;
      }
      const phenotype = node.name;
      if (state.selectedEvidence.has(phenotype)) {
        state.selectedEvidence.delete(phenotype);
      } else {
        state.selectedEvidence.add(phenotype);
      }
      renderAnalysis();
      showToast(`${state.selectedEvidence.has(phenotype) ? "已加入" : "已移除"}：${phenotype}`);
    }
  });
}

function describeGraphLink(graph, link, nameById) {
  if (link.from !== undefined && link.to !== undefined) {
    return { from: link.from, to: link.to, type: link.type || link.y || "" };
  }
  return {
    from: nameById.get(link.s) || "",
    to: nameById.get(link.t) || "",
    type: link.y || link.type || ""
  };
}

function getMessageGraph(message) {
  const graph = message?.meta?.graph;
  if (!graph) {
    return null;
  }
  const nodes = new Map();
  const nameToId = new Map();
  const registerNode = (id, name, label) => {
    if (!name) {
      return null;
    }
    const key = id || `n:${name}`;
    const existing = nodes.get(key);
    if (!existing) {
      nodes.set(key, { i: key, n: name, l: label || "" });
    } else if (label && !existing.l) {
      existing.l = label;
    }
    if (!nameToId.has(name)) {
      nameToId.set(name, key);
    }
    return key;
  };
  const links = new Map();
  const registerLink = (s, t, y) => {
    if (!s || !t || s === t || !nodes.has(s) || !nodes.has(t)) {
      return;
    }
    links.set(`${s}|${y || ""}|${t}`, { s, t, y: y || "" });
  };
  const seedLabels = new Map((graph.seeds || []).map((seed) => [seed.name, seed.label]));
  const rawNodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  const rawLinks = Array.isArray(graph.links) ? graph.links : [];
  rawNodes.forEach((node) => registerNode(node.i || node.id, node.n || node.name, node.l || node.label || ""));
  rawLinks.forEach((link) => {
    if (link.s !== undefined && link.t !== undefined) {
      registerLink(link.s, link.t, link.y || link.type || "");
      return;
    }
    if (!link.from || !link.to) {
      return;
    }
    const s = registerNode(`n:${link.from}`, link.from, seedLabels.get(link.from) || "");
    const t = registerNode(`n:${link.to}`, link.to, seedLabels.get(link.to) || "");
    registerLink(s, t, link.type || link.y || "");
  });
  const expanded = message.expanded && typeof message.expanded === "object" ? message.expanded : null;
  const expandedIds = new Set();
  if (expanded) {
    (expanded.nodes || []).forEach((node) => {
      const id = node.i || node.id;
      if (!id || !(node.n || node.name)) {
        return;
      }
      const key = nodes.has(id) ? id : registerNode(id, node.n || node.name, node.l || node.label || "");
      if (key) {
        if (String(key).includes("/")) {
          expandedIds.add(key);
        }
        const existing = nodes.get(key);
        if (existing) {
          existing.p = node.p || (String(key).includes("/") ? String(key).split("/")[0] : "");
        }
      }
    });
    (expanded.links || []).forEach((link) => registerLink(link.s, link.t, link.y || ""));
  }
  const nodeList = [...nodes.values()];
  const linkList = [...links.values()];
  return {
    ...graph,
    nodes: nodeList,
    links: linkList,
    expandedIds,
    stats: {
      ...(graph.stats || {}),
      nodeCount: nodeList.length,
      linkCount: linkList.length
    }
  };
}

function mergeExpandedGraph(message, result, anchorId = "", anchorName = "") {
  const base = getMessageGraph(message);
  if (!base) {
    return { nodes: 0, links: 0 };
  }
  const knownIds = new Set(base.nodes.map((node) => node.i));
  const knownLinks = new Set(base.links.map((link) => `${link.s}|${link.y}|${link.t}`));
  const expanded = message.expanded && typeof message.expanded === "object" ? message.expanded : { nodes: [], links: [] };
  const expandedNodes = new Map((expanded.nodes || []).map((node) => [node.i, node]));
  const expandedLinks = new Map((expanded.links || []).map((link) => [`${link.s}|${link.y}|${link.t}`, link]));
  const prefix = `${anchorId || "x"}/`;
  const idMap = new Map();
  let anchorCloneId = null;
  let anchorAdded = false;
  let addedNodes = 0;

  (result.nodes || []).forEach((item) => {
    const name = String(item?.name || "").trim();
    const rawId = String(item?.id || "").trim();
    if (!name || !rawId) {
      return;
    }
    const isAnchor =
      rawId === anchorId || (anchorName && name.toLowerCase() === String(anchorName).toLowerCase() && !anchorCloneId);
    let finalId;
    if (isAnchor) {
      finalId = anchorId || `${prefix}${rawId}`;
    } else {
      finalId = `${prefix}${rawId}`;
    }
    if (anchorCloneId && rawId === anchorId && idMap.has(rawId)) {
      return;
    }
    idMap.set(rawId, finalId);
    if (knownIds.has(finalId) || expandedNodes.size >= 220) {
      return;
    }
    const record = { i: finalId, n: name, l: item.label || "" };
    knownIds.add(finalId);
    expandedNodes.set(finalId, record);
    addedNodes += 1;
    if (isAnchor) {
      anchorCloneId = finalId;
      anchorAdded = true;
    }
  });
  if (!anchorCloneId && anchorId && expandedNodes.has(anchorId)) {
    anchorCloneId = anchorId;
  }

  let addedLinks = 0;
  (result.links || []).forEach((link) => {
    let s = idMap.get(link.source);
    let t = idMap.get(link.target);
    // Fallback: a link whose endpoint was filtered out by the server still points at the anchor.
    if (!s && link.source === anchorId) s = anchorCloneId || anchorId;
    if (!t && link.target === anchorId) t = anchorCloneId || anchorId;
    if (!s || !t || s === t) {
      return;
    }
    const key = `${s}|${link.type || ""}|${t}`;
    if (knownLinks.has(key) || expandedLinks.has(key)) {
      return;
    }
    expandedLinks.set(key, { s, t, y: link.type || "" });
    knownLinks.add(key);
    addedLinks += 1;
  });

  message.expanded = { nodes: [...expandedNodes.values()], links: [...expandedLinks.values()] };
  return { nodes: addedNodes, links: addedLinks, anchorCloneId, anchorAdded };
}

async function expandGraphNode(node) {
  if (!node || state.expandingNodeId) {
    return;
  }
  const message = currentSession().messages[state.selectedMessageIndex];
  if (!messageHasGraph(message)) {
    return;
  }
  state.expandingNodeId = node.id;
  let focusId = null;
  const button = el("#graph-node-info [data-expand-node]");
  if (button) {
    button.disabled = true;
    button.textContent = "展开中…";
  }
  try {
    const result = await fundiGraphApi.graphExpand({
      name: node.name,
      // Infer the Neo4j element id from the node id: real element ids look like
      // "4:db-uuid:1234"; synthetic placeholder ids ("fake-11", "n:Name") have no colon.
      id: node.id.includes(":") ? node.id : "",
      limit: 36
    });
    const added = mergeExpandedGraph(message, result, node.id, node.name);
    if (!added.nodes && !added.links) {
      showToast(`「${node.name}」没有更多可展开的下级节点`);
    } else {
      focusId = added.anchorCloneId || node.id;
      state.expandAnchorId = focusId;
      // Enter focus mode: keep only this node and its direct neighbors visible so
      // unrelated nodes disappear while exploring a node's children.
      state.focusNodeId = focusId;
      // Replace the existing position map with one anchored on the new clone so the
      // layout seeds the fresh nodes around it (key changes because node ids changed).
      graphView.key = "";
      graphView.selectedId = focusId;
      showToast(`已展开「${node.name}」：新增 ${added.nodes} 个节点 / ${added.links} 条关系`);
      saveCurrentSession();
    }
  } catch (error) {
    showToast(`展开失败：${error.message}`);
  } finally {
    state.expandingNodeId = null;
    renderGraph();
    if (focusId) {
      requestAnimationFrame(() => centerOnGraphNode(focusId));
    }
    state.expandAnchorId = null;
  }
}

function buildRetrievalGraph(graph, options = {}) {
  const nodesMap = new Map();
  const rawNodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  const rawLinks = Array.isArray(graph.links) ? graph.links : [];
  if (rawNodes.length) {
    rawNodes.forEach((node) => {
      const id = node?.i || node?.id;
      const name = node?.n || node?.name;
      if (id && name) {
        nodesMap.set(id, { id, name, label: node.l || node.label || "" });
      }
    });
  } else {
    rawLinks.forEach((link) => {
      const described = describeGraphLink(graph, link, new Map());
      if (!described.from || !described.to) {
        return;
      }
      const fromId = `n:${described.from}`;
      const toId = `n:${described.to}`;
      if (!nodesMap.has(fromId)) nodesMap.set(fromId, { id: fromId, name: described.from, label: "" });
      if (!nodesMap.has(toId)) nodesMap.set(toId, { id: toId, name: described.to, label: "" });
    });
  }

  const seedNames = new Set((graph.seeds || []).map((seed) => seed.name));
  const seedLabels = new Map((graph.seeds || []).map((seed) => [seed.name, seed.label]));
  const expandedIds = graph.expandedIds instanceof Set ? graph.expandedIds : new Set();
  const allNodes = [...nodesMap.values()].map((node) => {
    const label = node.label || seedLabels.get(node.name) || "";
    return { ...node, label };
  });
  const nameById = new Map(allNodes.map((node) => [node.id, node.name]));

  const allLinkPairs = rawLinks
    .map((link) => {
      const described = describeGraphLink(graph, link, nameById);
      const fromNode = allNodes.find((node) => node.name === described.from && node.label);
      const toNode = allNodes.find((node) => node.name === described.to && node.label);
      return {
        fromId: link.s || fromNode?.id,
        toId: link.t || toNode?.id,
        type: described.type
      };
    })
    .filter((item) => item.fromId && item.toId && item.fromId !== item.toId && nodesMap.has(item.fromId) && nodesMap.has(item.toId));

  // Focus mode: when a node has been expanded, keep only that node and its direct neighbors.
  const focusId = options.focusId || "";
  let candidates = allNodes;
  if (focusId && nodesMap.has(focusId)) {
    const neighborIds = new Set([focusId]);
    allLinkPairs.forEach((link) => {
      if (link.fromId === focusId) neighborIds.add(link.toId);
      if (link.toId === focusId) neighborIds.add(link.fromId);
    });
    candidates = allNodes.filter((node) => neighborIds.has(node.id));
  }

  const priority = (node) => {
    const kind = nodeKind(node.label);
    if (node.id === focusId) return -1;
    if (seedNames.has(node.name) || expandedIds.has(node.id)) return 0;
    if (kind === "disease") return 1;
    if (kind === "staging") return 2;
    if (kind === "phenotype") return 3;
    return 4;
  };
  const maxNodes = options.maxNodes || 10;
  const sorted = [...candidates].sort((a, b) => priority(a) - priority(b) || a.name.length - b.name.length);
  const kept = sorted.slice(0, maxNodes);
  const keptIds = new Set(kept.map((node) => node.id));
  const links = allLinkPairs
    .filter((item) => keptIds.has(item.fromId) && keptIds.has(item.toId))
    .map((item) => ({ source: item.fromId, target: item.toId, type: item.type }));

  const nodes = kept.map((node) => ({
    id: node.id,
    name: node.name,
    label: node.label,
    seed: seedNames.has(node.name),
    expanded: expandedIds.has(node.id),
    sub: ""
  }));
  layoutForce(nodes, links, { positions: options.positions || null, anchorId: options.anchorId || focusId || null });
  return { nodes, links, truncated: Math.max(0, allNodes.length - nodes.length) };
}

function renderRetrievalGraph(svg, message, graph) {
  const prefix = `retrieval:${state.activeSession}:${state.selectedMessageIndex}:`;
  const previousPositions = graphView.key && graphView.key.startsWith(prefix) ? graphView.positions : null;
  const focusId =
    state.focusNodeId && (graph.nodes || []).some((node) => (node.i || node.id) === state.focusNodeId)
      ? state.focusNodeId
      : "";
  // In focus mode the candidate set is already limited to the node + its direct
  // neighbors, so allow a wider cap there; otherwise honor the user's chosen limit.
  const nodeLimit = clampGraphNodeLimit(state.graphNodeLimit);
  const built = buildRetrievalGraph(graph, {
    positions: previousPositions,
    anchorId: state.expandAnchorId || null,
    focusId,
    maxNodes: focusId ? Math.max(22, nodeLimit) : nodeLimit
  });
  const key = `${prefix}${built.nodes.map((node) => node.id).join("|")}`;
  const infoOptions = (node) => ({
    expandable: true,
    expanding: state.expandingNodeId === node.id,
    onExpand: (target) => expandGraphNode(target)
  });
  if (!built.nodes.length) {
    graphView = { tx: 0, ty: 0, k: 1, key, selectedId: null, lastClickedId: null, apply: null, positions: new Map() };
    svg.innerHTML = '<text class="graph-empty-text" x="210" y="200">本次回答没有命中可展示的图谱实体</text>';
    renderNodeInfo(null, { nodes: [], links: [] });
    return;
  }
  mountInteractiveGraph(svg, built, {
    key,
    resetTransform: graphView.key !== key,
    keepSelection: Boolean(previousPositions),
    onSelect: (node, context) => renderNodeInfo(node, context, node ? infoOptions(node) : {}),
    onNodeExpand: (node) => expandGraphNode(node),
    onNodeClick: (node) => {
      showToast(`${KIND_LABEL[nodeKind(node.label)] || "实体"}：${node.name}`);
    }
  });
}

function renderRetrievalPanel(graph) {
  const panel = el("#retrieval-panel");
  if (!graph) {
    panel.classList.add("is-hidden");
    return;
  }
  panel.classList.remove("is-hidden");
  const stats = graph.stats || { nodeCount: 0, linkCount: 0, seedCount: 0 };
  const statsText =
    graph.status === "matched"
      ? `${stats.seedCount ?? graph.seeds?.length ?? 0} 个命中实体 · ${stats.nodeCount ?? 0} 节点 / ${stats.linkCount ?? 0} 关系`
      : graph.status === "no-match"
        ? "未命中直接实体"
        : graph.status === "disconnected"
          ? "Neo4j 未连接"
          : graph.status === "error"
            ? "检索出错"
            : "";
  el("#retrieval-stats").textContent = statsText;
  const steps = buildRetrievalSteps(graph);
  el("#retrieval-steps").innerHTML = steps
    .map((step, index) => `${index ? '<span class="strip-arrow">→</span>' : ""}<span class="strip-step">${escapeHtml(step)}</span>`)
    .join("");
  el("#retrieval-seeds").innerHTML = (graph.seeds || [])
    .map(
      (seed) =>
        `<span class="evidence-chip">${escapeHtml(seed.name)}<em>${escapeHtml(LABEL_CN[seed.label] || seed.label || "")}</em></span>`
    )
    .join("");
  const nameById = new Map((graph.nodes || []).map((node) => [node.i, node.n]));
  el("#retrieval-links").innerHTML =
    (graph.links || [])
      .slice(0, 12)
      .map((link) => {
        const described = describeGraphLink(graph, link, nameById);
        return `<div class="retrieval-link"><span>${escapeHtml(described.from)}</span><i>${escapeHtml(described.type)}</i><span>${escapeHtml(described.to)}</span></div>`;
      })
      .join("") || '<div class="retrieval-empty">没有召回到实体关系</div>';
  el("#retrieval-terms").innerHTML = renderKeywordList(graph);
}

function getSelectedGraphMessage() {
  const session = currentSession();
  const message = session.messages[state.selectedMessageIndex];
  if (messageHasGraph(message)) {
    return { index: state.selectedMessageIndex, message, graph: getMessageGraph(message) };
  }
  return null;
}

function renderEvidenceSummary() {
  setText("#evidence-count", `${state.selectedEvidence.size} 个证据`);
  setText("#selection-tab-count", String(state.selectedEvidence.size));
  setText("#analysis-state", state.selectedEvidence.size ? "已更新候选排序" : "正在等待新证据");
}

function syncAnalysisContext() {
  const session = currentSession();
  const index = state.selectedMessageIndex;
  const key = index === null ? `${session.id}:none` : `${session.id}:${index}`;
  if (state.appliedContextKey === key) {
    return false;
  }
  state.appliedContextKey = key;
  state.rankingDiseases = [];
  state.graphPhenotypes = new Map();
  const message = index === null ? null : session.messages[index];
  if (!messageHasGraph(message)) {
    return true;
  }
  const graph = message.meta.graph;
  const merged = getMessageGraph(message);
  const nodes = merged.nodes || [];
  const nameById = new Map(nodes.map((node) => [node.i, node.n]));
  const labelById = new Map(nodes.map((node) => [node.i, node.l]));
  const diseaseNames = [];
  const addDisease = (name) => {
    if (name && !diseaseNames.includes(name)) {
      diseaseNames.push(name);
    }
  };
  nodes.forEach((node) => {
    if (nodeKind(node.l) === "disease") {
      addDisease(node.n);
    }
  });
  (merged.seeds || []).forEach((seed) => {
    if (nodeKind(seed.label) === "disease") {
      addDisease(seed.name);
    }
  });
  const phenotypeMap = new Map();
  const isDisease = (id) => nodeKind(labelById.get(id)) === "disease" || diseaseNames.includes(nameById.get(id) || "");
  merged.links.forEach((link) => {
    const fromName = nameById.get(link.s) || "";
    const toName = nameById.get(link.t) || "";
    if (!fromName || !toName) {
      return;
    }
    const fromDisease = isDisease(link.s);
    const toDisease = isDisease(link.t);
    if (fromDisease && !toDisease) {
      if (!phenotypeMap.has(fromName)) phenotypeMap.set(fromName, new Set());
      phenotypeMap.get(fromName).add(toName);
      addDisease(fromName);
    } else if (toDisease && !fromDisease) {
      if (!phenotypeMap.has(toName)) phenotypeMap.set(toName, new Set());
      phenotypeMap.get(toName).add(fromName);
      addDisease(toName);
    }
  });
  state.rankingDiseases = diseaseNames.slice(0, 6);
  state.graphPhenotypes = new Map([...phenotypeMap.entries()].map(([name, set]) => [name, [...set]]));
  const evidence = (graph.termSources?.evidence || []).map((item) => String(item || "").trim()).filter(Boolean);
  const phenotypeSeeds = (graph.seeds || []).filter((seed) => nodeKind(seed.label) === "phenotype").map((seed) => seed.name);
  const nextEvidence = evidence.length ? evidence : phenotypeSeeds;
  if (nextEvidence.length) {
    state.selectedEvidence = new Set(nextEvidence);
  }
  return true;
}

function renderGraph() {
  const svg = el("#knowledge-graph");
  const title = el("#graph-panel-title");
  const subtitle = el("#graph-panel-subtitle");
  const toggle = el("#graph-mode-toggle");
  const focusExit = el("#graph-focus-exit");
  const nodeLimitWrap = el("#graph-node-limit-wrap");
  const selected = getSelectedGraphMessage();
  const useRetrieval = Boolean(selected) && !state.showRankingGraph;
  const inFocus =
    useRetrieval &&
    Boolean(state.focusNodeId) &&
    (selected.graph.nodes || []).some((node) => (node.i || node.id) === state.focusNodeId);

  if (syncAnalysisContext()) {
    renderEvidenceSummary();
    renderRanking();
    renderSelection();
  }

  toggle.classList.toggle("is-hidden", !selected);
  if (selected) {
    toggle.textContent = useRetrieval ? "候选评分图" : "查看对话图谱";
  }
  focusExit.classList.toggle("is-hidden", !inFocus);
  nodeLimitWrap.classList.toggle("is-hidden", !useRetrieval);

  if (useRetrieval) {
    title.textContent = "对话引用图谱";
    subtitle.textContent = inFocus
      ? "聚焦模式：仅显示该节点及直接关联，点击「返回全局」查看全部"
      : "点击节点查看关系，双击可展开下级节点";
    renderRetrievalGraph(svg, selected.message, selected.graph);
    renderRetrievalPanel(selected.graph);
  } else {
    title.textContent = "候选关系图";
    subtitle.textContent = "拖动节点调整布局，点击体征节点可切换证据";
    renderRankingGraphView(svg);
    renderRetrievalPanel(null);
  }
}

function renderDataSummary() {
  const diseases = new Set(state.dataRows.map((row) => row[4]).filter(Boolean));
  const phenotypes = new Set(state.dataRows.map((row) => row[3]).filter(Boolean));
  el("#disease-count").textContent = diseases.size.toLocaleString();
  el("#phenotype-count").textContent = phenotypes.size.toLocaleString();
  el("#relation-count").textContent = state.dataRows.length.toLocaleString();
  const source = state.graphSource || "local";
  el("#data-row-count").textContent = `${source === "neo4j" ? "Neo4j" : "本地"} · ${state.dataRows.length.toLocaleString()} 行`;
}

/* ------------------------------- session save ------------------------------- */

function snapshotCurrentSession() {
  const session = currentSession();
  return JSON.parse(
    JSON.stringify({
      ...session,
      messages: session.messages.filter((message) => !message.pending)
    })
  );
}

function addMessage(role, text, extra = {}) {
  const session = currentSession();
  session.messages.push({ role, text, ...extra });
  if (role === "user") {
    const userMessages = session.messages.filter((message) => message.role === "user");
    if (userMessages.length === 1) {
      session.title = text.length > 24 ? `${text.slice(0, 24)}…` : text;
    }
    session.preview = text.slice(0, 40);
  } else {
    session.preview = text.replace(/\s+/g, " ").slice(0, 40);
  }
  renderSession({ scroll: true });
  saveCurrentSession();
}

async function saveCurrentSession() {
  if (!state.user) return;
  const session = snapshotCurrentSession();
  conversationSave = conversationSave
    .then(() => fundiGraphApi.saveConversation(session))
    .then(() => renderHistory())
    .catch((error) => {
      console.warn("保存问答记录失败", error);
    });
  return conversationSave;
}

function saveCurrentSessionBeforeClose() {
  if (!state.user) return;
  const session = snapshotCurrentSession();
  fetch("/api/conversations", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session }),
    keepalive: true
  }).catch(() => {});
}

async function loadConversationHistory() {
  try {
    const result = await fundiGraphApi.conversationHistory();
    if (Array.isArray(result.sessions) && result.sessions.length) {
      state.sessions = result.sessions;
      state.activeSession = state.sessions[0].id;
      resetMessageSelection();
      renderHistory();
      renderSession({ scroll: true });
      renderGraph();
    }
  } catch (error) {
    console.warn("加载问答记录失败", error);
  }
}

/* --------------------------------- LLM chat --------------------------------- */

function buildMessageMeta(result) {
  const meta = {
    provider: result.provider || "",
    providerLabel: result.providerLabel || "",
    model: result.model || "",
    latencyMs: result.latencyMs || 0,
    recordId: result.recordId || "",
    usage: result.usage || null
  };
  const graph = result.graphContext;
  if (graph && graph.status && graph.status !== "disabled") {
    const nodes = (graph.nodes || []).slice(0, 48).map((node) => ({ i: node.id, n: node.name, l: node.label }));
    const nodeIds = new Set(nodes.map((node) => node.i));
    meta.graph = {
      status: graph.status,
      error: graph.error || "",
      terms: (graph.terms || []).slice(0, 12),
      termSources: graph.termSources || { evidence: [], direct: [], extracted: [] },
      seeds: (graph.seeds || []).slice(0, 10).map((seed) => ({ name: seed.name, label: seed.label })),
      stats: graph.stats || { nodeCount: 0, linkCount: 0, seedCount: 0 },
      nodes,
      links: (graph.links || [])
        .filter((link) => nodeIds.has(link.source) && nodeIds.has(link.target))
        .slice(0, 80)
        .map((link) => ({ s: link.source, t: link.target, y: link.type }))
    };
  }
  return meta;
}

async function getAssistantReply(text) {
  const recentMessages = currentSession()
    .messages
    .filter((message) => !message.pending)
    .slice(-12)
    .map((message) => ({
      role: message.role,
      content: message.text
    }));

  if (state.llmConfigured && state.selectedModel) {
    const result = await fundiGraphApi.llmChat({
      provider: state.selectedProvider,
      model: state.selectedModel,
      sessionId: state.activeSession,
      selectedEvidence: [...state.selectedEvidence],
      useGraph: state.useGraph,
      messages: recentMessages
    });
    if (result.answer) {
      return { text: result.answer, meta: buildMessageMeta(result) };
    }
  }

  await fundiGraphApi.analyze({
    query: text,
    selectedEvidence: [...state.selectedEvidence],
    sessionId: state.activeSession
  });
  const lower = text.toLowerCase();
  if (lower.includes("增加") || lower.includes("加入") || lower.includes("体征")) {
    const matched = findPhenotypeFromText(text);
    if (matched) {
      state.selectedEvidence.add(matched);
      renderAnalysis();
      return { text: `已将“${matched}”加入当前证据集。右侧评分已更新，你可以切换到“评分”查看命中明细。` };
    }
  }
  if (lower.includes("评分") || lower.includes("权重")) {
    return { text: "当前分数由三部分组成：体征命中率 60%、体征特异性 25%、证据覆盖度 15%。接入大模型后，这里会展示真实接口返回的权重解释。" };
  }
  if (lower.includes("共有") || lower.includes("共")) {
    const ranking = getRanking().slice(0, 3);
    const common = ranking.length
      ? ranking.map((item) => new Set(item.phenotypes)).reduce((result, current) => new Set([...result].filter((value) => current.has(value))))
      : new Set();
    const labels = [...common].slice(0, 4);
    return {
      text: labels.length
        ? `当前前三候选的共有体征包括：${labels.join("、")}。这些体征可以作为下一轮区分候选的稳定证据。`
        : "当前前三候选的共有体征较少，建议继续增加玻璃体形态或全身表型，以提升区分度。"
    };
  }
  return { text: "已收到。我会把这条信息发送到 FundiGraph 分析接口。你可以继续描述体征，或在右侧直接点选节点来更新候选排序。" };
}

/* ------------------------------- model loading ------------------------------- */

function pickDefaultModel(result) {
  const providers = result.providers || [];
  const configured = providers.filter((provider) => provider.configured && provider.models.length);
  if (!configured.length) {
    return null;
  }
  const saved = localStorage.getItem("fundigraph-model");
  if (saved) {
    const [providerId, ...rest] = saved.split(":");
    const modelId = rest.join(":");
    const provider = configured.find((item) => item.id === providerId);
    if (provider && provider.models.some((model) => model.id === modelId)) {
      return { provider: providerId, model: modelId };
    }
  }
  const active = configured.find((provider) => provider.id === result.activeProvider) || configured[0];
  return { provider: active.id, model: active.models[0].id };
}

async function loadLanguageModels() {
  try {
    const result = await fundiGraphApi.llmModels();
    state.llmProviders = result.providers || [];
    state.llmModels = result.models || [];
    state.llmConfigured = Boolean(result.configured);

    const select = el("#model-select");
    const groups = state.llmProviders
      .map((provider) => {
        const options = provider.models
          .map((model) => {
            const value = `${provider.id}:${model.id}`;
            const label = `${model.name || model.id}${provider.configured ? "" : "（未配置 Key）"}`;
            return `<option value="${escapeHtml(value)}" ${provider.configured ? "" : "disabled"}>${escapeHtml(label)}</option>`;
          })
          .join("");
        return `<optgroup label="${escapeHtml(provider.label)}${provider.configured ? "" : " · 未配置"}">${options}</optgroup>`;
      })
      .join("");
    select.innerHTML = groups || '<option value="">暂无模型</option>';

    const picked = pickDefaultModel(result);
    state.selectedProvider = picked?.provider || "";
    state.selectedModel = picked?.model || "";
    if (picked) {
      select.value = `${picked.provider}:${picked.model}`;
      localStorage.setItem("fundigraph-model", `${picked.provider}:${picked.model}`);
    } else {
      select.value = "";
    }

    const status = el("#model-status");
    if (state.llmConfigured && state.selectedProvider) {
      const provider = state.llmProviders.find((item) => item.id === state.selectedProvider);
      status.textContent = `${provider?.shortLabel || "模型"} 已连接`;
      status.classList.add("is-ready");
      status.title = `当前模型：${provider?.label || ""} · ${state.selectedModel}`;
    } else {
      status.textContent = "未配置 Key";
      status.classList.remove("is-ready");
      status.title = "请管理员在右上角“设置”中填写 GPT 或 DeepSeek 的 API Key";
    }
    updateConnectionPill();
  } catch (error) {
    el("#model-status").textContent = "模型不可用";
    el("#model-status").title = error.message;
  }
}

function findPhenotypeFromText(text) {
  const available = getAllAvailablePhenotypes();
  const exact = available.find((phenotype) => text.toLowerCase().includes(phenotype.toLowerCase()));
  if (exact) {
    return exact;
  }
  const aliases = [
    ["视网膜血管鞘", "Vascular Sheathing"],
    ["周边视网膜血管异常", "Abnormal Retinal Vessels Or Poor Vascularization Of The Peripheral Retina"],
    ["晶状体脱位", "Ectopia lentis"],
    ["玻璃体液化", "Vitreous syneresis"],
    ["玻璃体膜", "Vitreous veils"]
  ];
  return aliases.find(([alias]) => text.includes(alias))?.[1];
}

/* ---------------------------------- auth UI ---------------------------------- */

function setupAuth() {
  els(".auth-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const mode = tab.dataset.authMode;
      els(".auth-tab").forEach((item) => item.classList.toggle("active", item === tab));
      els(".auth-form").forEach((form) => form.classList.toggle("active", form.id === `${mode}-form`));
    });
  });

  el("#login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const result = await fundiGraphApi.login(el("#login-username").value, el("#login-password").value);
      await showAuthenticatedApp(result.user);
      showToast("登录成功");
    } catch (error) {
      showToast(error.message);
    }
  });

  el("#register-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const result = await fundiGraphApi.register({
        username: el("#register-username").value,
        displayName: el("#register-display-name").value,
        email: el("#register-email").value,
        password: el("#register-password").value
      });
      await showAuthenticatedApp(result.user);
      showToast("注册成功，已登录");
    } catch (error) {
      showToast(error.message);
    }
  });
}

/* -------------------------------- settings UI -------------------------------- */

function renderNeo4jHint(status) {
  const hint = el("#neo4j-status-hint");
  if (!status) {
    hint.textContent = "";
    return;
  }
  if (status.connected) {
    hint.textContent = `已连接 · ${Number(status.stats?.nodes ?? 0).toLocaleString()} 节点 / ${Number(status.stats?.relationships ?? 0).toLocaleString()} 关系${status.version ? ` · Neo4j ${status.version}` : ""}`;
    hint.className = "settings-hint is-ok";
  } else {
    hint.textContent = status.error || "未连接";
    hint.className = "settings-hint is-error";
  }
}

async function loadSettingsForm() {
  try {
    const { config, neo4jStatus } = await fundiGraphApi.settings();
    for (const id of ["openai", "deepseek"]) {
      const provider = config.llm.providers[id];
      const keyInput = el(`#${id}-key`);
      keyInput.value = "";
      keyInput.placeholder = provider.configured ? `已保存：${provider.apiKeyPreview}（留空保持不变）` : "sk-...";
      el(`#${id}-base`).value = provider.baseUrl || "";
      el(`#${id}-model`).value = provider.model || "";
      const badge = el(`.provider-card[data-provider="${id}"] [data-role="badge"]`);
      badge.textContent = provider.configured
        ? config.llm.activeProvider === id
          ? "已配置 · 默认"
          : "已配置"
        : "未配置";
      badge.classList.toggle("is-on", provider.configured);
      el(`#${id}-result`).textContent = "";
      el(`#${id}-result`).className = "settings-result";
    }
    el("#neo4j-uri").value = config.neo4j.uri || "";
    el("#neo4j-username").value = config.neo4j.username || "";
    el("#neo4j-database").value = config.neo4j.database || "";
    const passwordInput = el("#neo4j-password");
    passwordInput.value = "";
    passwordInput.placeholder = config.neo4j.hasPassword
      ? `已保存：${config.neo4j.passwordPreview}（留空保持不变）`
      : "请输入 Neo4j 密码";
    el("#neo4j-result").textContent = "";
    el("#neo4j-result").className = "settings-result";
    renderNeo4jHint(neo4jStatus);
  } catch (error) {
    showToast(`读取设置失败：${error.message}`);
  }
}

async function openSettings() {
  el("#settings-modal").classList.remove("is-hidden");
  await loadSettingsForm();
}

function closeSettings() {
  el("#settings-modal").classList.add("is-hidden");
}

async function testProviderSettings(id) {
  const out = el(`#${id}-result`);
  out.textContent = "测试中…";
  out.className = "settings-result";
  try {
    const result = await fundiGraphApi.testLlmSettings({
      provider: id,
      apiKey: el(`#${id}-key`).value.trim(),
      baseUrl: el(`#${id}-base`).value.trim()
    });
    out.textContent = `连接成功 · ${result.latencyMs}ms · 可用模型 ${result.modelCount} 个${result.sampleModels?.length ? `（${result.sampleModels.slice(0, 3).join("、")}）` : ""}`;
    out.classList.add("is-ok");
  } catch (error) {
    out.textContent = error.message;
    out.classList.add("is-error");
  }
}

async function saveProviderSettings(id) {
  const out = el(`#${id}-result`);
  out.textContent = "保存中…";
  out.className = "settings-result";
  try {
    await fundiGraphApi.saveLlmSettings({
      provider: id,
      apiKey: el(`#${id}-key`).value.trim(),
      baseUrl: el(`#${id}-base`).value.trim(),
      model: el(`#${id}-model`).value.trim(),
      makeActive: true
    });
    out.textContent = "已保存并设为默认提供方";
    out.classList.add("is-ok");
    await loadSettingsForm();
    await loadLanguageModels();
    showToast("模型配置已保存");
  } catch (error) {
    out.textContent = error.message;
    out.classList.add("is-error");
  }
}

async function testNeo4jSettings() {
  const out = el("#neo4j-result");
  out.textContent = "测试中…";
  out.className = "settings-result";
  try {
    const result = await fundiGraphApi.testNeo4jSettings({
      uri: el("#neo4j-uri").value.trim(),
      username: el("#neo4j-username").value.trim(),
      password: el("#neo4j-password").value,
      database: el("#neo4j-database").value.trim()
    });
    out.textContent = `连接成功 · ${result.latencyMs}ms · ${Number(result.nodes).toLocaleString()} 节点 / ${Number(result.relationships).toLocaleString()} 关系${result.version ? ` · Neo4j ${result.version}` : ""}`;
    out.classList.add("is-ok");
  } catch (error) {
    out.textContent = error.message;
    out.classList.add("is-error");
  }
}

async function saveNeo4jSettings() {
  const out = el("#neo4j-result");
  out.textContent = "保存并重连中…";
  out.className = "settings-result";
  try {
    const result = await fundiGraphApi.saveNeo4jSettings({
      uri: el("#neo4j-uri").value.trim(),
      username: el("#neo4j-username").value.trim(),
      password: el("#neo4j-password").value,
      database: el("#neo4j-database").value.trim()
    });
    state.neo4j = result.neo4jStatus;
    renderNeo4jHint(result.neo4jStatus);
    updateConnectionPill();
    updateDatasetStatus();
    await loadSettingsForm();
    await loadGraphData();
    showToast(result.neo4jStatus?.connected ? "Neo4j 已连接" : "Neo4j 保存成功，但暂未连接");
  } catch (error) {
    out.textContent = error.message;
    out.classList.add("is-error");
  }
}

/* -------------------------------- QA records -------------------------------- */

async function loadQaRecordCount() {
  try {
    const result = await fundiGraphApi.qaRecords(1);
    el("#qa-record-count").textContent = String(result.total ?? 0);
  } catch {
    el("#qa-record-count").textContent = "—";
  }
}

function renderQaRecords(records) {
  const list = el("#qa-list");
  if (!records.length) {
    list.innerHTML = '<div class="qa-empty">还没有问答记录。登录后在对话框中提问，系统会自动记录每一次问答。</div>';
    return;
  }
  list.innerHTML = records
    .map((record) => {
      const failed = record.status === "error";
      const graphLabel =
        record.graphSummary ||
        (record.graphStatus === "no-match" ? "已检索图谱但未命中" : record.graphStatus === "disabled" ? "未引用图谱" : "");
      const usage = record.usage?.total_tokens ? `${record.usage.total_tokens} tokens` : "";
      const terms = Array.isArray(record.graphTerms) ? record.graphTerms : [];
      return `
        <article class="qa-card ${failed ? "is-error" : ""}">
          <div class="qa-card-top">
            <span class="qa-provider">${escapeHtml(record.providerLabel || record.provider || "模型")}</span>
            <span class="qa-model">${escapeHtml(record.model || "")}</span>
            <time>${escapeHtml(formatTime(record.createdAt))}</time>
          </div>
          <div class="qa-question">Q：${escapeHtml(record.question || "")}</div>
          ${
            failed
              ? `<div class="qa-error">调用失败：${escapeHtml(record.error || "未知错误")}</div>`
              : `<details class="qa-answer"><summary>查看回答（${(record.answer || "").length} 字）</summary><div class="qa-answer-body">${escapeHtml(record.answer || "").replace(/\n/g, "<br>")}</div></details>`
          }
          ${
            terms.length
              ? `<details class="qa-terms"><summary>查看检索关键词（${terms.length}）</summary><div class="qa-term-list">${terms
                  .map((term) => `<span class="retrieval-term">${escapeHtml(term)}</span>`)
                  .join("")}</div></details>`
              : ""
          }
          <div class="qa-meta">
            ${record.latencyMs ? `<span>耗时 ${(record.latencyMs / 1000).toFixed(1)}s</span>` : ""}
            ${graphLabel ? `<span>${escapeHtml(graphLabel)}</span>` : ""}
            ${usage ? `<span>${escapeHtml(usage)}</span>` : ""}
          </div>
        </article>
      `;
    })
    .join("");
}

async function openQaRecords() {
  el("#qa-modal").classList.remove("is-hidden");
  const list = el("#qa-list");
  list.innerHTML = '<div class="qa-empty">正在加载问答记录…</div>';
  try {
    const result = await fundiGraphApi.qaRecords(50);
    el("#qa-record-count").textContent = String(result.total ?? (result.records || []).length);
    renderQaRecords(result.records || []);
  } catch (error) {
    list.innerHTML = `<div class="qa-empty">加载失败：${escapeHtml(error.message)}</div>`;
  }
}

function closeQaRecords() {
  el("#qa-modal").classList.add("is-hidden");
}

/* -------------------------------- interactions -------------------------------- */

function setupInteractions() {
  el("#graph-node-limit").addEventListener("change", (event) => {
    const next = clampGraphNodeLimit(event.target.value);
    event.target.value = String(next);
    state.graphNodeLimit = next;
    localStorage.setItem(GRAPH_NODE_LIMIT_KEY, String(next));
    // Node set changes, so drop the cached layout/selection and re-render fresh.
    graphView.key = "";
    graphView.selectedId = null;
    renderGraph();
    showToast(`图谱显示节点数已设为 ${next}`);
  });

  el("#model-select").addEventListener("change", (event) => {
    const value = event.target.value;
    if (!value) {
      return;
    }
    const [providerId, ...rest] = value.split(":");
    state.selectedProvider = providerId;
    state.selectedModel = rest.join(":");
    localStorage.setItem("fundigraph-model", value);
    const provider = state.llmProviders.find((item) => item.id === providerId);
    const model = provider?.models.find((item) => item.id === state.selectedModel);
    showToast(`已切换到 ${provider?.shortLabel || providerId} · ${model?.name || state.selectedModel}`);
    el("#model-status").title = `当前模型：${provider?.label || ""} · ${state.selectedModel}`;
    updateConnectionPill();
  });

  el("#graph-toggle").addEventListener("change", (event) => {
    state.useGraph = event.target.checked;
    showToast(state.useGraph ? "回答前将检索 Neo4j 知识图谱" : "已关闭 Neo4j 图谱检索");
  });

  el("#graph-mode-toggle").addEventListener("click", () => {
    if (!getSelectedGraphMessage()) {
      return;
    }
    state.showRankingGraph = !state.showRankingGraph;
    state.focusNodeId = "";
    state.expandAnchorId = "";
    graphView.key = "";
    renderSession();
    renderGraph();
  });

  el("#graph-focus-exit").addEventListener("click", () => {
    state.focusNodeId = "";
    state.expandAnchorId = "";
    graphView.selectedId = null;
    graphView.key = "";
    showToast("已返回全局图谱");
    renderGraph();
  });

  els(".inspector-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      state.activeTab = tab.dataset.tab;
      els(".inspector-tab").forEach((item) => item.classList.toggle("active", item === tab));
      els(".tab-panel").forEach((panel) => panel.classList.toggle("active", panel.dataset.panel === state.activeTab));
    });
  });

  el("#composer-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = el("#composer-input");
    const text = input.value.trim();
    if (!text) {
      showToast("先输入一条病例信息或问题");
      return;
    }
    const session = currentSession();
    addMessage("user", text);
    setText("#analysis-state", state.useGraph ? "正在检索图谱并生成回答…" : "正在生成回答…");
    session.messages.push({
      role: "assistant",
      text: state.useGraph ? "正在检索 Neo4j 知识图谱并请求大模型生成回答…" : "正在请求大模型生成回答…",
      pending: true
    });
    renderSession({ scroll: true });
    input.value = "";
    input.style.height = "auto";
    try {
      const reply = await getAssistantReply(text);
      session.messages.pop();
      addMessage("assistant", reply.text, { meta: reply.meta || null });
      state.focusNodeId = "";
      state.expandAnchorId = "";
      if (messageHasGraph(reply.meta ? { meta: reply.meta } : {})) {
        state.selectedMessageIndex = session.messages.length - 1;
        state.showRankingGraph = false;
      } else {
        state.selectedMessageIndex = null;
      }
      renderSession({ scroll: true });
      renderGraph();
    } catch (error) {
      session.messages.pop();
      addMessage("assistant", `调用失败：${error.message}`);
      renderSession({ scroll: true });
    } finally {
      setText("#analysis-state", "回答已完成");
      loadQaRecordCount();
    }
  });

  el("#composer-input").addEventListener("input", (event) => {
    event.target.style.height = "auto";
    event.target.style.height = `${Math.min(event.target.scrollHeight, 92)}px`;
  });

  el("#composer-input").addEventListener("keydown", (event) => {
    // Don't intercept Enter while an IME is composing (e.g. Chinese pinyin input).
    if (event.isComposing || event.keyCode === 229) {
      return;
    }
    // Enter sends the message; Shift+Enter falls through to insert a newline.
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      el("#composer-form").requestSubmit();
    }
  });

  els(".suggestion-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      el("#composer-input").value = chip.dataset.prompt;
      el("#composer-input").focus();
    });
  });

  el("#new-session-button").addEventListener("click", () => {
    const id = `session-${Date.now()}`;
    state.sessions.unshift({
      id,
      title: "未命名分析",
      preview: "开始输入病例信息...",
      time: "刚刚",
      description: "新的 FundiGraph 分析会话，可以从病例描述或体征选取开始。",
      messages: [{ role: "assistant", text: "新的分析已创建。请描述病例，或者从右侧“选取”面板勾选体征。" }]
    });
    state.activeSession = id;
    state.selectedEvidence = new Set(DEFAULT_EVIDENCE);
    state.rankingDiseases = [];
    state.graphPhenotypes = new Map();
    state.appliedContextKey = "";
    resetMessageSelection();
    saveCurrentSession();
    renderHistory();
    renderAnalysis();
    showToast("已创建新的分析会话");
  });

  el("#reset-case-button").addEventListener("click", () => {
    state.selectedEvidence = new Set(DEFAULT_EVIDENCE);
    renderAnalysis();
    showToast("已恢复初始证据");
  });

  el("#save-case-button").addEventListener("click", () => {
    const session = currentSession();
    session.time = "刚刚保存";
    session.preview = `${state.selectedEvidence.size} 个体征 · ${getRanking()[0]?.disease || "等待证据"}`;
    renderHistory();
    saveCurrentSession();
    showToast("分析记录已保存到当前会话");
  });

  el("#clear-selection-button").addEventListener("click", () => {
    state.selectedEvidence.clear();
    renderAnalysis();
    showToast("已清空证据选择");
  });

  el("#apply-selection-button").addEventListener("click", () => {
    addMessage("assistant", `已将当前 ${state.selectedEvidence.size} 个选中体征应用到分析上下文。排名第一的候选是 ${getRanking()[0]?.disease || "暂无候选"}。`);
    showToast("证据已应用到对话");
  });

  el("#zoom-in").addEventListener("click", () => {
    if (!graphView.apply) return;
    graphView.k = Math.max(0.55, Math.min(2.6, graphView.k * 1.15));
    graphView.apply();
  });
  el("#zoom-out").addEventListener("click", () => {
    if (!graphView.apply) return;
    graphView.k = Math.max(0.55, Math.min(2.6, graphView.k / 1.15));
    graphView.apply();
  });
  el("#reset-zoom").addEventListener("click", () => {
    if (!graphView.apply) return;
    graphView.tx = 0;
    graphView.ty = 0;
    graphView.k = 1;
    graphView.apply();
  });

  el("#logout-button").addEventListener("click", async () => {
    try {
      await saveCurrentSession();
      await fundiGraphApi.logout();
      showAuthScreen();
      showToast("已退出登录");
    } catch (error) {
      showToast(`退出失败：${error.message}`);
    }
  });

  el("#admin-link").addEventListener("click", () => {
    window.location.href = "/admin.html";
  });

  el("#settings-button").addEventListener("click", openSettings);
  el("#settings-close").addEventListener("click", closeSettings);
  el("#settings-modal").addEventListener("click", (event) => {
    if (event.target === el("#settings-modal")) {
      closeSettings();
    }
  });
  el("#openai-test").addEventListener("click", () => testProviderSettings("openai"));
  el("#deepseek-test").addEventListener("click", () => testProviderSettings("deepseek"));
  el("#openai-save").addEventListener("click", () => saveProviderSettings("openai"));
  el("#deepseek-save").addEventListener("click", () => saveProviderSettings("deepseek"));
  el("#neo4j-test").addEventListener("click", testNeo4jSettings);
  el("#neo4j-save").addEventListener("click", saveNeo4jSettings);

  el("#qa-records-button").addEventListener("click", openQaRecords);
  el("#qa-close").addEventListener("click", closeQaRecords);
  el("#qa-modal").addEventListener("click", (event) => {
    if (event.target === el("#qa-modal")) {
      closeQaRecords();
    }
  });

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      closeSettings();
      closeQaRecords();
    }
  });

  el("#search-history-button").addEventListener("click", () => {
    const query = window.prompt("搜索问答记录");
    if (query === null) {
      return;
    }
    const matches = state.sessions.filter((session) => `${session.title} ${session.preview}`.includes(query));
    el("#history-list").innerHTML = matches.length
      ? matches.map((session) => renderHistoryItem(session)).join("")
      : '<div style="padding:10px;color:#9aa5b4;font-size:11px">没有匹配的记录</div>';
    els("[data-session]").forEach((button) => {
      button.addEventListener("click", () => {
        state.activeSession = button.dataset.session;
        resetMessageSelection();
        renderSession({ scroll: true });
        renderHistory();
        renderGraph();
      });
    });
    els("[data-delete-session]").forEach((button) => {
      button.addEventListener("click", async (event) => {
        event.stopPropagation();
        await deleteConversation(button.dataset.deleteSession);
      });
    });
  });
}

/* ---------------------------------- data ---------------------------------- */

async function loadGraphData() {
  try {
    const payload = await fundiGraphApi.graph();
    state.graphSource = payload.source || "local";
    state.dataRows = Array.isArray(payload.values) ? payload.values.slice(1) : [];
    state.diseases = new Map();
    state.dataRows.forEach((row) => {
      if (row[4]) {
        state.diseases.set(row[4], true);
      }
    });
    const availablePhenotypes = new Set(state.dataRows.map((row) => row[3]).filter(Boolean));
    if (availablePhenotypes.size) {
      const kept = [...state.selectedEvidence].filter((item) => availablePhenotypes.has(item));
      state.selectedEvidence = new Set(kept.length ? kept : [...availablePhenotypes].slice(0, 4));
    }
    renderDataSummary();
  } catch (error) {
    el("#data-row-count").textContent = "demo mode";
    showToast("FundiGraph 图谱暂未加载，已切换到演示视图");
  }
  renderAnalysis();
}

async function boot() {
  setupAuth();
  loadGraphNodeLimit();
  setupInteractions();
  setupResizablePanels();
  renderHistory();
  renderSession();
  await refreshSystemStatus();
  await loadGraphData();
  try {
    const session = await fundiGraphApi.me();
    if (session.authenticated) {
      await showAuthenticatedApp(session.user);
    } else {
      showAuthScreen();
    }
  } catch {
    showAuthScreen();
  }
}

window.addEventListener("pagehide", saveCurrentSessionBeforeClose);
boot();
