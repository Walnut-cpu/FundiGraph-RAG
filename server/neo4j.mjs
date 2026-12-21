import path from "node:path";
import { createRequire } from "node:module";
import { rootDir, getNeo4jConfig } from "./config.mjs";

let neo4j = null;
let driverLoadError = "";
for (const base of [path.join(rootDir, "package.json"), path.join(rootDir, "vendor", "package.json")]) {
  try {
    const requireFrom = createRequire(base);
    neo4j = requireFrom("neo4j-driver");
    driverLoadError = "";
    break;
  } catch (error) {
    driverLoadError = error.message;
  }
}

const STATUS_TTL_MS = 15 * 1000;
const SCHEMA_TTL_MS = 60 * 1000;
const ROWS_TTL_MS = 60 * 1000;
const MAX_CONTEXT_CHARS = 7000;

const REL_PRIORITY = new Map(
  [
    "Has physical sign",
    "Has symptom",
    "Has oct sign",
    "Related gene",
    "Classified as",
    "Contain",
    "Caused by",
    "May cause",
    "Needs distinguished from",
    "Requires examination",
    "Treated with",
    "Same as",
    "Located in",
    "Related to",
    "Affects population",
    "Onset during",
    "Related history",
    "Need to exclude",
    "Be appropriate for"
  ].map((type, index) => [type, index + 1])
);

const LABEL_PRIORITY = new Map(
  [
    "Forth",
    "Third",
    "Physical_sign",
    "Symptom",
    "OCT_sign",
    "Gene",
    "Staging_typing",
    "Examination",
    "Anatomical_location",
    "Complication",
    "Etiology",
    "Treatment_general",
    "Treatment_drug",
    "Treatment_surgery",
    "Differential_diagnosis",
    "Related_disease",
    "Synonym_3",
    "Synonym_4",
    "Age_of_onset",
    "High_risk_population",
    "Medical_history",
    "Second",
    "First"
  ].map((label, index) => [label, index])
);

const PHENOTYPE_LABELS = new Set(["Physical_sign", "Symptom", "OCT_sign"]);
const DISEASE_LABELS = new Set(["Forth", "Third"]);

const state = {
  signature: "",
  driver: null,
  status: null,
  statusAt: 0,
  statusPromise: null,
  schema: null,
  schemaAt: 0,
  rows: null,
  rowsAt: 0
};

function neo4jSignature(config) {
  return JSON.stringify([config.uri, config.username, config.password, config.database]);
}

function toPlain(value) {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (Array.isArray(value)) {
    return value.map(toPlain);
  }
  if (neo4j?.isInt?.(value)) {
    return value.toNumber();
  }
  if (typeof value === "object") {
    const ctorName = value.constructor?.name || "";
    if (ctorName && ctorName !== "Object" && typeof value.toString === "function") {
      const text = value.toString();
      if (text && text !== "[object Object]") {
        return text;
      }
    }
    const plain = {};
    for (const [key, item] of Object.entries(value)) {
      plain[key] = toPlain(item);
    }
    return plain;
  }
  return String(value);
}

function mapRecord(record) {
  const row = {};
  for (const key of record.keys) {
    row[String(key)] = toPlain(record.get(key));
  }
  return row;
}

function friendlyError(error, config) {
  const code = String(error?.code || "");
  const message = String(error?.message || "");
  if (code.includes("Unauthorized") || code.includes("AuthenticationRateLimit")) {
    return `Neo4j 认证失败：用户名或密码不正确（${config.uri}）。`;
  }
  if (
    code.includes("ServiceUnavailable") ||
    /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRESET|Couldn't connect|Failed to connect/i.test(message)
  ) {
    return `无法连接 Neo4j（${config.uri}）。请确认 Neo4j 已启动，且 Bolt 端口可访问。`;
  }
  if (code.includes("DatabaseNotFound")) {
    return `Neo4j 中不存在数据库“${config.database}”。`;
  }
  if (code.includes("Security") || code.includes("Forbidden")) {
    return `Neo4j 权限不足：${message || code}`;
  }
  return `Neo4j 查询失败：${message || code || "未知错误"}`;
}

function closeDriver(driver) {
  if (!driver) {
    return;
  }
  Promise.resolve()
    .then(() => driver.close())
    .catch(() => {});
}

function getDriver() {
  if (!neo4j) {
    throw new Error(`服务器缺少 neo4j-driver 依赖：${driverLoadError || "vendor/node_modules 未安装"}`);
  }
  const config = getNeo4jConfig();
  const signature = neo4jSignature(config);
  if (state.driver && state.signature !== signature) {
    closeDriver(state.driver);
    state.driver = null;
    state.status = null;
    state.statusAt = 0;
    state.schema = null;
    state.schemaAt = 0;
    state.rows = null;
    state.rowsAt = 0;
  }
  if (!state.driver) {
    state.driver = neo4j.driver(config.uri, neo4j.auth.basic(config.username, config.password), {
      disableLosslessIntegers: true,
      connectionTimeout: 6000,
      connectionAcquisitionTimeout: 10000,
      maxConnectionPoolSize: 10,
      userAgent: "FundiGraph-Studio/1.0"
    });
    state.signature = signature;
  }
  return { driver: state.driver, config };
}

async function runQuery(cypher, params = {}) {
  const { driver, config } = getDriver();
  const session = driver.session({
    database: config.database || "neo4j",
    defaultAccessMode: neo4j.session.READ
  });
  try {
    const result = await session.run(cypher, params);
    return result.records.map(mapRecord);
  } catch (error) {
    error.friendlyMessage = friendlyError(error, config);
    throw error;
  } finally {
    await session.close().catch(() => {});
  }
}

export function resetNeo4j() {
  closeDriver(state.driver);
  state.driver = null;
  state.signature = "";
  state.status = null;
  state.statusAt = 0;
  state.schema = null;
  state.schemaAt = 0;
  state.rows = null;
  state.rowsAt = 0;
}

/* --------------------------- status/schema -------------------------- */

async function loadStatus() {
  const config = getNeo4jConfig();
  if (!config.configured) {
    return {
      configured: false,
      connected: false,
      uri: config.uri,
      database: config.database,
      username: config.username,
      error: "",
      stats: null
    };
  }
  try {
    await runQuery("RETURN 1 AS ok");
    const [totals] = await runQuery(
      "MATCH (n) WITH count(n) AS nodes MATCH ()-[r]->() RETURN nodes, count(r) AS relationships"
    );
    let version = "";
    let edition = "";
    try {
      const components = await runQuery(
        "CALL dbms.components() YIELD name, versions, edition RETURN name, versions, edition LIMIT 1"
      );
      version = components[0]?.versions?.[0] || "";
      edition = components[0]?.edition || "";
    } catch {
      // dbms.components() may be restricted; version is optional.
    }
    let labelRows = [];
    try {
      labelRows = await runQuery(
        "MATCH (n) RETURN labels(n) AS labels, count(*) AS count ORDER BY count DESC LIMIT 40"
      );
    } catch {
      labelRows = [];
    }
    const labelCounts = new Map();
    for (const row of labelRows) {
      const labels = Array.isArray(row.labels) ? row.labels : [];
      const primary = labels[0] || "Unlabeled";
      labelCounts.set(primary, (labelCounts.get(primary) || 0) + (Number(row.count) || 0));
    }
    const status = {
      configured: true,
      connected: true,
      uri: config.uri,
      database: config.database,
      username: config.username,
      version,
      edition,
      error: "",
      stats: {
        nodes: Number(totals?.nodes || 0),
        relationships: Number(totals?.relationships || 0),
        labels: [...labelCounts.entries()]
          .map(([label, count]) => ({ label, count }))
          .sort((a, b) => b.count - a.count)
      }
    };
    return status;
  } catch (error) {
    return {
      configured: true,
      connected: false,
      uri: config.uri,
      database: config.database,
      username: config.username,
      error: error.friendlyMessage || friendlyError(error, config),
      stats: null
    };
  }
}

export async function getNeo4jStatus({ force = false } = {}) {
  if (!force && state.status && Date.now() - state.statusAt < STATUS_TTL_MS) {
    return state.status;
  }
  if (!force && state.statusPromise) {
    return state.statusPromise;
  }
  state.statusPromise = loadStatus()
    .then((status) => {
      state.status = status;
      state.statusAt = Date.now();
      return status;
    })
    .finally(() => {
      state.statusPromise = null;
    });
  return state.statusPromise;
}

export async function getSchema({ force = false } = {}) {
  if (!force && state.schema && Date.now() - state.schemaAt < SCHEMA_TTL_MS) {
    return state.schema;
  }
  const status = await getNeo4jStatus();
  if (!status.connected) {
    throw new Error(status.error || "Neo4j 尚未连接");
  }
  const [labelRows, relRows] = await Promise.all([
    runQuery(
      "MATCH (n) UNWIND labels(n) AS label WITH label, count(*) AS count RETURN label, count ORDER BY count DESC"
    ),
    runQuery(
      "MATCH (a)-[r]->(b) RETURN labels(a)[0] AS fromLabel, type(r) AS type, labels(b)[0] AS toLabel, count(*) AS count ORDER BY count DESC LIMIT 80"
    )
  ]);
  const schema = {
    labels: labelRows.map((row) => ({ label: row.label, count: Number(row.count) || 0 })),
    relationships: relRows.map((row) => ({
      fromLabel: row.fromLabel,
      type: row.type,
      toLabel: row.toLabel,
      count: Number(row.count) || 0
    }))
  };
  state.schema = schema;
  state.schemaAt = Date.now();
  return schema;
}

export async function testNeo4jConnection(override = {}) {
  const base = getNeo4jConfig();
  const config = {
    uri: String(override.uri || base.uri).trim(),
    username: String(override.username ?? base.username).trim(),
    password: override.password ? String(override.password) : base.password,
    database: String(override.database || base.database || "neo4j").trim()
  };
  if (!neo4j) {
    throw new Error(`服务器缺少 neo4j-driver 依赖：${driverLoadError || "vendor/node_modules 未安装"}`);
  }
  if (!config.uri) {
    throw new Error("请填写 Neo4j 连接地址（例如 neo4j://localhost:7687）。");
  }
  const started = Date.now();
  const driver = neo4j.driver(config.uri, neo4j.auth.basic(config.username, config.password), {
    disableLosslessIntegers: true,
    connectionTimeout: 6000,
    connectionAcquisitionTimeout: 10000,
    userAgent: "FundiGraph-Studio/1.0"
  });
  const session = driver.session({ database: config.database || "neo4j" });
  try {
    await session.run("RETURN 1 AS ok");
    let version = "";
    try {
      const result = await session.run(
        "CALL dbms.components() YIELD name, versions RETURN versions[0] AS version LIMIT 1"
      );
      version = result.records[0]?.get("version") || "";
    } catch {
      version = "";
    }
    const totals = await session.run(
      "MATCH (n) WITH count(n) AS nodes MATCH ()-[r]->() RETURN nodes, count(r) AS relationships"
    );
    const record = totals.records[0];
    return {
      ok: true,
      uri: config.uri,
      database: config.database,
      version,
      latencyMs: Date.now() - started,
      nodes: Number(record?.get("nodes") || 0),
      relationships: Number(record?.get("relationships") || 0)
    };
  } catch (error) {
    throw new Error(error.friendlyMessage || friendlyError(error, config));
  } finally {
    await session.close().catch(() => {});
    await driver.close().catch(() => {});
  }
}

/* ------------------------- disease/phenotype rows ------------------------- */

const DIRECT_SIGN_ROWS_QUERY = `
MATCH (d) WHERE d:Third OR d:Forth
MATCH (d)-[:\`Has physical sign\`|\`Has symptom\`|\`Has oct sign\`]->(s)
OPTIONAL MATCH (p:Third)-[:Contain]->(d)
WITH coalesce(p, d) AS dis, d, s
RETURN toString(dis.name) AS third, toString(d.name) AS forth, '' AS staging,
       toString(s.name) AS sign, toString(d.name) AS disease_key,
       toString(s.id) AS sign_id, toString(d.id) AS disease_id
`;

const STAGING_SIGN_ROWS_QUERY = `
MATCH (d)-[:\`Classified as\`]->(st:Staging_typing)
WHERE d:Third OR d:Forth
MATCH (st)-[:\`Has physical sign\`|\`Has symptom\`|\`Has oct sign\`]->(s)
OPTIONAL MATCH (p:Third)-[:Contain]->(d)
WITH coalesce(p, d) AS dis, d, st, s
RETURN toString(dis.name) AS third, toString(d.name) AS forth, toString(st.name) AS staging,
       toString(s.name) AS sign, toString(d.name) AS disease_key,
       toString(s.id) AS sign_id, toString(d.id) AS disease_id
`;

export const GRAPH_ROW_HEADERS = [
  "Third",
  "Forth",
  "Staging_Typing",
  "Physical_sign",
  "disease_key",
  "sign_id",
  "disease_id"
];

function buildRowsFromRecords(records) {
  const seen = new Set();
  const rows = [];
  for (const row of records) {
    if (!row.sign || !row.disease_key) {
      continue;
    }
    const key = `${row.disease_key}|${row.staging || ""}|${row.sign}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    rows.push([
      row.third || row.disease_key,
      row.forth || row.disease_key,
      row.staging || "",
      row.sign,
      row.disease_key,
      `S${row.sign_id ?? ""}`,
      `D${row.disease_id ?? ""}`
    ]);
  }
  return rows;
}

/**
 * Map the Neo4j graph (Third/Forth diseases + Staging_typing + Physical_sign/Symptom/OCT_sign)
 * into the same row format the front-end already understands.
 */
export async function getGraphRows({ force = false } = {}) {
  const status = await getNeo4jStatus();
  if (!status.connected) {
    return null;
  }
  if (!force && state.rows && Date.now() - state.rowsAt < ROWS_TTL_MS) {
    return state.rows;
  }
  const [direct, staging] = await Promise.all([
    runQuery(DIRECT_SIGN_ROWS_QUERY),
    runQuery(STAGING_SIGN_ROWS_QUERY)
  ]);
  const rows = buildRowsFromRecords([...direct, ...staging]);
  const diseases = new Set(rows.map((row) => row[4]));
  const phenotypes = new Set(rows.map((row) => row[3]));
  const result = {
    source: "neo4j",
    mode: "neo4j",
    headers: GRAPH_ROW_HEADERS,
    values: [GRAPH_ROW_HEADERS, ...rows],
    stats: {
      rows: rows.length,
      diseases: diseases.size,
      phenotypes: phenotypes.size
    }
  };
  state.rows = result;
  state.rowsAt = Date.now();
  return result;
}

/* --------------------------- search/retrieval --------------------------- */

function normalizeTerms(terms) {
  const seen = new Set();
  const result = [];
  for (const raw of terms || []) {
    const term = String(raw || "").replace(/^["'“”]+|["'“”]+$/g, "").trim().toLowerCase();
    if (term.length < 2 || term.length > 80 || seen.has(term)) {
      continue;
    }
    seen.add(term);
    result.push(term);
  }
  return result.slice(0, 12);
}

const SEARCH_QUERY = `
UNWIND $terms AS term
MATCH (n)
WHERE toLower(toString(coalesce(n.name, ''))) CONTAINS term
WITH term, n,
  CASE
    WHEN toLower(toString(n.name)) = term THEN 0
    WHEN toLower(toString(n.name)) STARTS WITH term THEN 1
    ELSE 2
  END AS rank,
  CASE labels(n)[0]
    WHEN 'Forth' THEN 0 WHEN 'Third' THEN 1 WHEN 'Physical_sign' THEN 2
    WHEN 'Symptom' THEN 3 WHEN 'OCT_sign' THEN 4 WHEN 'Gene' THEN 5
    WHEN 'Staging_typing' THEN 6 WHEN 'Examination' THEN 7 ELSE 9
  END AS labelRank
RETURN term AS term, elementId(n) AS eid, labels(n) AS labels,
       toString(n.name) AS name, n.id AS gid, rank, labelRank
ORDER BY rank, labelRank, size(toString(n.name))
LIMIT 240
`;

export async function searchGraphNodes(terms, { perTerm = 3, maxSeeds = 10 } = {}) {
  const normalized = normalizeTerms(terms);
  if (!normalized.length) {
    return [];
  }
  const rows = await runQuery(SEARCH_QUERY, { terms: normalized });
  const byTerm = new Map();
  for (const row of rows) {
    if (!byTerm.has(row.term)) {
      byTerm.set(row.term, []);
    }
    byTerm.get(row.term).push(row);
  }
  const seeds = [];
  const seen = new Set();
  for (const term of normalized) {
    const candidates = (byTerm.get(term) || []).filter((row) => row.labelRank <= 7);
    const pool = candidates.length ? candidates : byTerm.get(term) || [];
    let added = 0;
    for (const row of pool) {
      if (added >= perTerm || seeds.length >= maxSeeds) {
        break;
      }
      if (seen.has(row.eid)) {
        continue;
      }
      seen.add(row.eid);
      seeds.push({
        id: row.eid,
        name: row.name || "(未命名)",
        label: row.labels?.[0] || "",
        gid: row.gid ?? null,
        term
      });
      added += 1;
    }
  }
  return seeds;
}

const NEIGHBOR_QUERY = `
MATCH (s) WHERE elementId(s) IN $ids
MATCH (s)-[r]-(m)
RETURN elementId(s) AS anchor,
       elementId(startNode(r)) AS from, elementId(endNode(r)) AS to,
       type(r) AS type,
       labels(startNode(r))[0] AS fromLabel, toString(startNode(r).name) AS fromName, startNode(r).id AS fromId,
       labels(endNode(r))[0] AS toLabel, toString(endNode(r).name) AS toName, endNode(r).id AS toId
LIMIT 4000
`;

function relWeight(type) {
  return REL_PRIORITY.get(type) ?? 50;
}

function labelWeight(label) {
  return LABEL_PRIORITY.get(label) ?? 30;
}

/**
 * Retrieve a bounded subgraph around seed nodes for grounding LLM answers.
 */
export async function retrieveSubgraph({ terms = [], maxNodes = 60, maxLinks = 110 } = {}) {
  const normalized = normalizeTerms(terms);
  if (!normalized.length) {
    return { terms: [], seeds: [], nodes: [], links: [], stats: { nodeCount: 0, linkCount: 0, seedCount: 0 } };
  }
  const seeds = await searchGraphNodes(normalized);
  if (!seeds.length) {
    return { terms: normalized, seeds: [], nodes: [], links: [], stats: { nodeCount: 0, linkCount: 0, seedCount: 0 } };
  }

  const nodeMap = new Map();
  const linkMap = new Map();
  const addNode = (id, name, label, gid) => {
    if (!id || nodeMap.has(id)) {
      return;
    }
    nodeMap.set(id, { id, name: name || "(未命名)", label: label || "", gid: gid ?? null });
  };
  const addLink = (from, to, type) => {
    if (!from || !to || !type || from === to) {
      return;
    }
    if (!nodeMap.has(from) || !nodeMap.has(to)) {
      return;
    }
    const key = `${from}|${type}|${to}`;
    if (!linkMap.has(key)) {
      linkMap.set(key, { source: from, target: to, type });
    }
  };

  for (const seed of seeds) {
    addNode(seed.id, seed.name, seed.label, seed.gid);
  }

  const expandAnchors = async (anchorIds, perAnchorLimit) => {
    const ids = [...new Set(anchorIds)].filter(Boolean);
    if (!ids.length) {
      return [];
    }
    const rows = await runQuery(NEIGHBOR_QUERY, { ids });
    const grouped = new Map();
    for (const row of rows) {
      // The anchor can be either the start or the end node of the relationship,
      // so the actual neighbor is the opposite endpoint.
      const neighbor =
        row.from === row.anchor
          ? { id: row.to, name: row.toName, label: row.toLabel, gid: row.toId }
          : { id: row.from, name: row.fromName, label: row.fromLabel, gid: row.fromId };
      if (!neighbor.id || neighbor.id === row.anchor) {
        continue;
      }
      if (!grouped.has(row.anchor)) {
        grouped.set(row.anchor, []);
      }
      grouped.get(row.anchor).push({ ...row, neighbor });
    }
    const newlyAdded = [];
    for (const anchor of ids) {
      const list = (grouped.get(anchor) || []).sort((a, b) => {
        return (
          relWeight(a.type) - relWeight(b.type) ||
          labelWeight(a.neighbor.label) - labelWeight(b.neighbor.label) ||
          String(a.neighbor.name || "").length - String(b.neighbor.name || "").length
        );
      });
      let added = 0;
      for (const row of list) {
        if (added >= perAnchorLimit || linkMap.size >= maxLinks || nodeMap.size >= maxNodes) {
          break;
        }
        if (nodeMap.size >= maxNodes && !nodeMap.has(row.neighbor.id)) {
          continue;
        }
        const isNew = !nodeMap.has(row.neighbor.id);
        addNode(row.neighbor.id, row.neighbor.name, row.neighbor.label, row.neighbor.gid);
        addLink(row.from, row.to, row.type);
        if (isNew) {
          newlyAdded.push({
            id: row.neighbor.id,
            name: row.neighbor.name,
            label: row.neighbor.label,
            gid: row.neighbor.gid
          });
        }
        added += 1;
      }
    }
    return newlyAdded;
  };

  const seedIds = seeds.map((seed) => seed.id);
  const firstRound = await expandAnchors(seedIds, 34);

  // Second round: for phenotype/other seeds, pull in the diseases they belong to and their other signs.
  const phenotypeSeeds = seeds.filter((seed) => PHENOTYPE_LABELS.has(seed.label));
  if (phenotypeSeeds.length) {
    const diseaseNeighbors = firstRound
      .filter((node) => DISEASE_LABELS.has(node.label))
      .sort((a, b) => labelWeight(a.label) - labelWeight(b.label))
      .slice(0, 5);
    if (diseaseNeighbors.length) {
      await expandAnchors(
        diseaseNeighbors.map((node) => node.id),
        14
      );
    }
  } else {
    // For disease seeds, also expand a few staging nodes so their specific signs are visible.
    const stagingNeighbors = firstRound.filter((node) => node.label === "Staging_typing").slice(0, 3);
    if (stagingNeighbors.length) {
      await expandAnchors(
        stagingNeighbors.map((node) => node.id),
        10
      );
    }
  }

  // Drop links whose endpoints were trimmed out, and orphan-free nodes stay as seeds.
  const links = [...linkMap.values()].filter((link) => nodeMap.has(link.source) && nodeMap.has(link.target));
  const nodes = [...nodeMap.values()].sort((a, b) => labelWeight(a.label) - labelWeight(b.label));
  return {
    terms: normalized,
    seeds: seeds.map((seed) => ({ id: seed.id, name: seed.name, label: seed.label, gid: seed.gid, term: seed.term })),
    nodes,
    links,
    stats: { nodeCount: nodes.length, linkCount: links.length, seedCount: seeds.length }
  };
}

const NODE_LOOKUP_BY_ID = `
MATCH (n) WHERE elementId(n) = $id
RETURN elementId(n) AS eid, labels(n)[0] AS label, toString(n.name) AS name, n.id AS gid
LIMIT 3
`;

const NODE_LOOKUP_BY_NAME = `
MATCH (n)
WHERE toLower(toString(coalesce(n.name, ''))) = toLower($name)
RETURN elementId(n) AS eid, labels(n)[0] AS label, toString(n.name) AS name, n.id AS gid
LIMIT 3
`;

const NODE_LOOKUP_BY_PARTIAL_NAME = `
MATCH (n)
WHERE toLower(toString(coalesce(n.name, ''))) CONTAINS toLower($name)
RETURN elementId(n) AS eid, labels(n)[0] AS label, toString(n.name) AS name, n.id AS gid
ORDER BY size(toString(n.name))
LIMIT 3
`;

/**
 * Expand one node by one hop: return the anchor plus its neighbours and the
 * relationships between them, so the UI can let users drill into child nodes.
 */
export async function expandNodeNeighbors({ name = "", id = "", limit = 36 } = {}) {
  const cleanId = String(id || "").trim();
  const cleanName = String(name || "").trim();
  const maxNodes = Math.max(4, Math.min(Number(limit) || 36, 80));
  if (!cleanId && !cleanName) {
    return { anchor: null, nodes: [], links: [], stats: { nodeCount: 0, linkCount: 0 } };
  }
  let anchors = [];
  if (cleanId) {
    anchors = await runQuery(NODE_LOOKUP_BY_ID, { id: cleanId });
  }
  if (!anchors.length && cleanName) {
    anchors = await runQuery(NODE_LOOKUP_BY_NAME, { name: cleanName });
    if (!anchors.length) {
      anchors = await runQuery(NODE_LOOKUP_BY_PARTIAL_NAME, { name: cleanName });
    }
  }
  if (!anchors.length) {
    return { anchor: null, nodes: [], links: [], stats: { nodeCount: 0, linkCount: 0 } };
  }
  const anchorIds = anchors.map((item) => item.eid).filter(Boolean);
  const rows = await runQuery(NEIGHBOR_QUERY, { ids: anchorIds });
  const nodeMap = new Map();
  const linkMap = new Map();
  for (const item of anchors) {
    nodeMap.set(item.eid, {
      id: item.eid,
      name: item.name || cleanName,
      label: item.label || "",
      gid: item.gid ?? null
    });
  }
  const candidates = [];
  for (const row of rows) {
    const neighbor =
      row.from === row.anchor
        ? { id: row.to, name: row.toName, label: row.toLabel, gid: row.toId }
        : { id: row.from, name: row.fromName, label: row.fromLabel, gid: row.fromId };
    if (!neighbor.id || neighbor.id === row.anchor) {
      continue;
    }
    candidates.push({ row, neighbor });
  }
  candidates.sort(
    (a, b) =>
      relWeight(a.row.type) - relWeight(b.row.type) ||
      labelWeight(a.neighbor.label) - labelWeight(b.neighbor.label) ||
      String(a.neighbor.name || "").length - String(b.neighbor.name || "").length
  );
  for (const { row, neighbor } of candidates) {
    if (nodeMap.size >= maxNodes && !nodeMap.has(neighbor.id)) {
      continue;
    }
    if (!nodeMap.has(neighbor.id)) {
      nodeMap.set(neighbor.id, {
        id: neighbor.id,
        name: neighbor.name || "(未命名)",
        label: neighbor.label || "",
        gid: neighbor.gid ?? null
      });
    }
    if (nodeMap.has(row.from) && nodeMap.has(row.to)) {
      const key = `${row.from}|${row.type}|${row.to}`;
      if (!linkMap.has(key)) {
        linkMap.set(key, { source: row.from, target: row.to, type: row.type });
      }
    }
  }
  const nodes = [...nodeMap.values()];
  const links = [...linkMap.values()];
  const anchorNode = anchors[0]
    ? { id: anchors[0].eid, name: anchors[0].name || cleanName, label: anchors[0].label || "", gid: anchors[0].gid ?? null }
    : null;
  return { anchor: anchorNode, nodes, links, stats: { nodeCount: nodes.length, linkCount: links.length } };
}

export function buildGraphContextPrompt(subgraph, status) {  if (!subgraph || !subgraph.nodes?.length) {
    return "";
  }
  const lines = [];
  const labelCounts = {};
  for (const node of subgraph.nodes) {
    labelCounts[node.label || "Node"] = (labelCounts[node.label || "Node"] || 0) + 1;
  }
  const nodeById = new Map(subgraph.nodes.map((node) => [node.id, node]));
  lines.push("【Neo4j 知识图谱检索结果】");
  if (status?.stats) {
    lines.push(`图谱规模：${status.stats.nodes} 个节点，${status.stats.relationships} 条关系。`);
  }
  lines.push(
    `本次检索词：${subgraph.terms.join("、")}；命中种子实体 ${subgraph.seeds.length} 个，召回子图 ${subgraph.nodes.length} 个节点、${subgraph.links.length} 条关系。`
  );
  lines.push(
    `节点类型分布：${Object.entries(labelCounts)
      .map(([label, count]) => `${label} ${count}`)
      .join("，")}。`
  );
  lines.push("");
  lines.push("命中实体：");
  for (const seed of subgraph.seeds.slice(0, 10)) {
    lines.push(`- ${seed.name}（${seed.label}${seed.gid !== null && seed.gid !== undefined ? `，id=${seed.gid}` : ""}）`);
  }
  lines.push("");
  lines.push("实体关系（A -[关系]-> B）：");
  const sortedLinks = [...subgraph.links].sort((a, b) => relWeight(a.type) - relWeight(b.type));
  let used = lines.join("\n").length;
  let printed = 0;
  for (const link of sortedLinks) {
    const from = nodeById.get(link.source);
    const to = nodeById.get(link.target);
    if (!from || !to) {
      continue;
    }
    const line = `- ${from.name} -[${link.type}]-> ${to.name}`;
    if (used + line.length > MAX_CONTEXT_CHARS || printed >= 90) {
      lines.push(`- ……其余 ${sortedLinks.length - printed} 条关系已省略`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
    printed += 1;
  }
  return lines.join("\n");
}

export function neo4jDriverAvailable() {
  return Boolean(neo4j);
}
