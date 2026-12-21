import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { promisify } from "node:util";
import { rootDir } from "./config.mjs";

const scrypt = promisify(crypto.scrypt);
const dataDirectory = process.env.FUNDIGRAPH_DATA_DIR
  ? path.resolve(process.env.FUNDIGRAPH_DATA_DIR)
  : path.join(rootDir, "data");
const usersFile = path.join(dataDirectory, "users.json");
const sessionsFile = path.join(dataDirectory, "sessions.json");
const eventsFile = path.join(dataDirectory, "events.json");
const conversationsFile = path.join(dataDirectory, "conversations.json");
const qaRecordsFile = path.join(dataDirectory, "qa-records.json");

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_EVENTS = 2000;
const MAX_QA_RECORDS = 5000;
const MAX_CONVERSATIONS = 2000;

let writeChain = Promise.resolve();

function withLock(task) {
  const run = writeChain.then(task, task);
  writeChain = run.catch(() => {});
  return run;
}

async function ensureJsonFile(file, initial) {
  try {
    await fs.promises.access(file);
  } catch {
    await fs.promises.writeFile(file, JSON.stringify(initial, null, 2), "utf8");
  }
}

async function readJson(file, fallback) {
  try {
    const content = await fs.promises.readFile(file, "utf8");
    return JSON.parse(content);
  } catch {
    return fallback;
  }
}

async function writeJson(file, payload) {
  const tempFile = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(tempFile, JSON.stringify(payload, null, 2), "utf8");
  await fs.promises.rename(tempFile, file);
}

export async function ensureDataStore() {
  await fs.promises.mkdir(dataDirectory, { recursive: true });
  await ensureJsonFile(usersFile, { users: [] });
  await ensureJsonFile(sessionsFile, { sessions: [] });
  await ensureJsonFile(eventsFile, { events: [] });
  await ensureJsonFile(conversationsFile, { conversations: [] });
  await ensureJsonFile(qaRecordsFile, { records: [] });
}

/* ----------------------------- users ----------------------------- */

export async function readUsers() {
  const payload = await readJson(usersFile, { users: [] });
  const users = Array.isArray(payload.users) ? payload.users : [];
  let changed = false;
  users.forEach((user, index) => {
    if (!user.role) {
      user.role = index === 0 ? "admin" : "user";
      changed = true;
    }
  });
  if (changed) {
    await writeUsers(users);
  }
  return users;
}

export async function writeUsers(users) {
  return withLock(() => writeJson(usersFile, { users }));
}

export function safeUser(user) {
  return {
    id: user.id,
    username: user.username,
    email: user.email || "",
    displayName: user.displayName || user.username,
    role: user.role || "user",
    createdAt: user.createdAt || null
  };
}

export async function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const derivedKey = await scrypt(password, salt, 64);
  return { salt, hash: derivedKey.toString("hex") };
}

export async function verifyPassword(password, user) {
  const credentials = await hashPassword(password, user.salt);
  const expected = Buffer.from(String(user.hash || ""), "hex");
  const actual = Buffer.from(credentials.hash, "hex");
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export async function createUser({ username, email, displayName, password }) {
  return withLock(async () => {
    const users = (await readJson(usersFile, { users: [] })).users || [];
    if (users.some((user) => user.username === username || (email && user.email === email))) {
      const error = new Error("用户名或邮箱已经注册。");
      error.statusCode = 409;
      throw error;
    }
    const credentials = await hashPassword(password);
    // On a public deployment the owner pre-creates the admin via env vars, so self-registered users are always normal users.
    const bootstrapAdmin = String(process.env.FUNDIGRAPH_ADMIN_USERNAME || "").trim();
    const user = {
      id: `usr_${crypto.randomUUID()}`,
      username,
      email,
      displayName: displayName || username,
      role: users.length === 0 && !bootstrapAdmin ? "admin" : "user",
      ...credentials,
      createdAt: new Date().toISOString()
    };
    users.push(user);
    await writeJson(usersFile, { users });
    return user;
  });
}

/**
 * Create (or refresh) the administrator account from FUNDIGRAPH_ADMIN_USERNAME / FUNDIGRAPH_ADMIN_PASSWORD.
 * Used for cloud deployments where open registration must never be able to claim the admin role.
 */
export async function ensureBootstrapAdmin() {
  const username = String(process.env.FUNDIGRAPH_ADMIN_USERNAME || "").trim().toLowerCase();
  const password = String(process.env.FUNDIGRAPH_ADMIN_PASSWORD || "");
  if (!username || !password) {
    return null;
  }
  if (!/^[a-z0-9_.-]{3,32}$/.test(username)) {
    console.warn("[store] FUNDIGRAPH_ADMIN_USERNAME 不合法（需为 3-32 位字母、数字、下划线、点或短横线），已跳过管理员初始化。");
    return null;
  }
  return withLock(async () => {
    const payload = await readJson(usersFile, { users: [] });
    const users = Array.isArray(payload.users) ? payload.users : [];
    let user = users.find((item) => item.username === username);
    const credentials = await hashPassword(password);
    if (!user) {
      user = {
        id: `usr_${crypto.randomUUID()}`,
        username,
        email: "",
        displayName: "管理员",
        role: "admin",
        ...credentials,
        createdAt: new Date().toISOString()
      };
      users.push(user);
    } else {
      user.role = "admin";
      user.salt = credentials.salt;
      user.hash = credentials.hash;
    }
    await writeJson(usersFile, { users });
    return safeUser(user);
  });
}

/* --------------------------- sessions ---------------------------- */

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function readSessionList() {
  return readJson(sessionsFile, { sessions: [] }).then((payload) =>
    (Array.isArray(payload.sessions) ? payload.sessions : []).filter(
      (item) => item && item.expiresAt && Date.parse(item.expiresAt) > Date.now()
    )
  );
}

/**
 * Create a persisted login session. Only the SHA-256 hash of the cookie token is stored on disk.
 */
export async function createSession(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  const now = Date.now();
  const record = {
    tokenHash: hashToken(token),
    userId,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
    lastSeenAt: new Date(now).toISOString()
  };
  await withLock(async () => {
    const sessions = await readSessionList();
    sessions.push(record);
    // Keep at most 8 active sessions per user.
    const userSessions = sessions
      .filter((item) => item.userId === userId)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const stale = new Set(userSessions.slice(8).map((item) => item.tokenHash));
    await writeJson(sessionsFile, { sessions: sessions.filter((item) => !stale.has(item.tokenHash)) });
  });
  return token;
}

export async function findSession(token) {
  if (!token) {
    return null;
  }
  const tokenHash = hashToken(token);
  const sessions = await readSessionList();
  const session = sessions.find((item) => item.tokenHash === tokenHash);
  if (!session) {
    return null;
  }
  return { userId: session.userId, expiresAt: session.expiresAt, createdAt: session.createdAt };
}

export async function deleteSession(token) {
  if (!token) {
    return;
  }
  const tokenHash = hashToken(token);
  await withLock(async () => {
    const sessions = await readSessionList();
    await writeJson(sessionsFile, { sessions: sessions.filter((item) => item.tokenHash !== tokenHash) });
  });
}

export async function countOnlineUsers() {
  const sessions = await readSessionList();
  return new Set(sessions.map((item) => item.userId)).size;
}

export function sessionCookieMaxAgeSeconds() {
  return Math.floor(SESSION_TTL_MS / 1000);
}

/* ---------------------------- events ----------------------------- */

export async function readEvents() {
  const payload = await readJson(eventsFile, { events: [] });
  return Array.isArray(payload.events) ? payload.events : [];
}

export async function appendEvent(event) {
  await withLock(async () => {
    const events = await readEvents();
    events.unshift({
      id: `evt_${crypto.randomUUID()}`,
      createdAt: new Date().toISOString(),
      ...event
    });
    await writeJson(eventsFile, { events: events.slice(0, MAX_EVENTS) });
  });
}

/* ------------------------- conversations ------------------------- */

export async function readConversations() {
  const payload = await readJson(conversationsFile, { conversations: [] });
  return Array.isArray(payload.conversations) ? payload.conversations : [];
}

export async function upsertConversation(userId, session) {
  return withLock(async () => {
    const conversations = await readConversations();
    const record = {
      userId,
      session: JSON.parse(JSON.stringify(session)),
      updatedAt: new Date().toISOString()
    };
    const index = conversations.findIndex(
      (item) => item.userId === userId && item.session?.id === session.id
    );
    if (index >= 0) {
      conversations[index] = record;
    } else {
      conversations.push(record);
    }
    // Keep the newest records if the store grows too large.
    const trimmed =
      conversations.length > MAX_CONVERSATIONS
        ? conversations
            .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0))
            .slice(0, MAX_CONVERSATIONS)
        : conversations;
    await writeJson(conversationsFile, { conversations: trimmed });
  });
}

export async function deleteConversation(userId, sessionId) {
  return withLock(async () => {
    const conversations = await readConversations();
    const remaining = conversations.filter(
      (item) => item.userId !== userId || item.session?.id !== sessionId
    );
    if (remaining.length === conversations.length) {
      return false;
    }
    await writeJson(conversationsFile, { conversations: remaining });
    return true;
  });
}

/* --------------------------- QA records -------------------------- */

export async function appendQaRecord(record) {
  const entry = {
    id: `qa_${crypto.randomUUID()}`,
    createdAt: new Date().toISOString(),
    ...record
  };
  await withLock(async () => {
    const payload = await readJson(qaRecordsFile, { records: [] });
    const records = Array.isArray(payload.records) ? payload.records : [];
    records.unshift(entry);
    await writeJson(qaRecordsFile, { records: records.slice(0, MAX_QA_RECORDS) });
  });
  return entry;
}

export async function readQaRecords({ userId = "", limit = 100 } = {}) {
  const payload = await readJson(qaRecordsFile, { records: [] });
  const records = Array.isArray(payload.records) ? payload.records : [];
  const filtered = userId ? records.filter((item) => item.userId === userId) : records;
  return {
    total: filtered.length,
    records: filtered.slice(0, Math.max(1, Math.min(Number(limit) || 100, 500)))
  };
}

export async function countUserQaSince(userId, sinceMs) {
  const payload = await readJson(qaRecordsFile, { records: [] });
  const records = Array.isArray(payload.records) ? payload.records : [];
  return records.filter(
    (item) => item.userId === userId && Date.parse(item.createdAt || 0) >= sinceMs
  ).length;
}

export async function getQaStats() {
  const payload = await readJson(qaRecordsFile, { records: [] });
  const records = Array.isArray(payload.records) ? payload.records : [];
  const byProvider = {};
  let ok = 0;
  let error = 0;
  for (const record of records) {
    const provider = record.provider || "unknown";
    byProvider[provider] = (byProvider[provider] || 0) + 1;
    if (record.status === "error") {
      error += 1;
    } else {
      ok += 1;
    }
  }
  return { total: records.length, ok, error, byProvider };
}

export async function deleteQaRecord(recordId) {
  return withLock(async () => {
    const payload = await readJson(qaRecordsFile, { records: [] });
    const records = Array.isArray(payload.records) ? payload.records : [];
    const remaining = records.filter((item) => item.id !== recordId);
    if (remaining.length === records.length) {
      return false;
    }
    await writeJson(qaRecordsFile, { records: remaining });
    return true;
  });
}
