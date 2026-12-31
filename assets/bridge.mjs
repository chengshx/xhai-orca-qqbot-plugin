#!/usr/bin/env node
// QQ 官方机器人 <-> Orca 桥接服务（Node 22+，零依赖）
// 运行：node bridge.mjs [--config <config.json>] [--check]
// 流程：WebSocket 收 QQ 事件 -> 规范化 -> POST Orca webhook 唤醒机器人
//       本机 127.0.0.1 回复接口 -> 调 QQ 发消息 API 回私聊/群
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  analyzeMessage,
  chunkMarkdownText,
  classifyMessage,
  classifyOutboundFileType,
  correctImageFileName,
  detectLocalCommand,
  detectQuoteTarget,
  extractQuotedAttachments,
  extractQuotedContent,
  isDuplicateTaskRequest,
  isMemoryRuleRequest,
  isQuietHours,
  isRealGroupWakeReason,
  isStatusQuery,
  matchWakeKeyword,
  normalizeAttachmentUrl,
  parseGroupOverrides,
  resolveGroupDecision,
  selectRelevantContext,
  summarizeTaskForAck,
  taskDedupKey,
} from "./matching.mjs";
import {
  DEFAULT_LOCAL_COMMANDS,
  createInitialRuntimeConfig,
  mergeBuiltinAliases,
  runtimeCfgFromPrompt,
} from "./runtime-config.mjs";
import {
  extractPairingCode,
  normalizePairingState,
  parseWhitelistEntries,
  validatePairClaim,
} from "./pairing.mjs";
import {
  buildAskKeyboard,
  defaultApprovalOptions,
  formatAskText,
  normalizeAskOptions,
  parseAskTextAnswer,
  parseInteractionEvent,
  parseOpenidList,
  validateAskClick,
} from "./interaction.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_VERSION = (() => {
  try {
    return String(
      JSON.parse(fs.readFileSync(path.join(SCRIPT_DIR, "..", "orca-plugin.json"), "utf8")).version || "",
    ).trim();
  } catch {
    return "";
  }
})();

// ---------- 参数与配置 ----------
function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq > 0) out[a.slice(2, eq)] = a.slice(eq + 1);
    else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) out[a.slice(2)] = argv[++i];
    else out[a.slice(2)] = "true";
  }
  return out;
}
const cli = parseCliArgs(process.argv.slice(2));
const configPath = cli.config ? path.resolve(cli.config) : path.join(SCRIPT_DIR, "config.json");
const checkOnly = cli.check === "true";

function failConfig(message) {
  console.error(message);
  process.exit(1);
}
if (!fs.existsSync(configPath)) failConfig(`找不到配置文件：${configPath}`);
let rawConfig;
try {
  rawConfig = JSON.parse(fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, ""));
} catch (e) {
  failConfig(`config.json 不是合法 JSON：${e.message}`);
}
const configDir = path.dirname(configPath);
const cfg = {
  appId: "",
  clientSecret: "",
  sandbox: false,
  wsUrl: "",
  apiBase: "",
  orcaWebhookUrl: "",
  orcaAutomationId: "",
  orcaCliPath: "D:\\Orca\\resources\\bin\\orca.exe",
  allowedC2C: "",
  allowedGroups: "",
  replyPort: 17890,
  replyToken: "",
  replyWindowMinutes: 59,
  maxContextMessages: 10,
  maxReplyChars: 4000,
  maxRepliesPerMessage: 5,
  taskTimeoutMinutes: 15,
  maxQueueLength: 20,
  maxAttachmentMB: 50,
  attachmentMaxTotalMB: 500,
  attachmentRetentionDays: 7,
  taskProgressNotifyMinutes: 2,
  sessionIdleTimeoutMinutes: 0,
  adminOpenids: "",
  ownerTitle: "主人",
  groupOverrides: "",
  groupMemoryPolicy: "admin",
  groupRateLimitPerMinute: 10,
  groupQuietHours: "",
  groupReplyMentionMode: "mention",
  groupMemberNicknames: "",
  sendFileRestrictPaths: false,
  sendFileExtraRoots: "",
  logFile: "logs/bridge.log",
  stateFile: "state.json",
  debug: false,
  ...rawConfig,
};
if (!cfg.apiBase) {
  cfg.apiBase = cfg.sandbox ? "https://sandbox.api.sgroup.qq.com" : "https://api.sgroup.qq.com";
}
const logPath = path.resolve(configDir, cfg.logFile);
const statePath = path.resolve(configDir, cfg.stateFile);
const replyWindowMs = Math.max(1, Number(cfg.replyWindowMinutes) || 59) * 60 * 1000;
const groupOverrides = parseGroupOverrides(cfg.groupOverrides);
const groupRateState = new Map();

function getGroupRule(groupOpenid) {
  return groupOverrides[String(groupOpenid || "")] || {};
}
function effectiveWakeKeywords(chatType, groupOpenid) {
  if (chatType === "group") {
    const rule = getGroupRule(groupOpenid);
    if (Array.isArray(rule.wakeKeywords) && rule.wakeKeywords.length) return rule.wakeKeywords;
  }
  return runtimeCfg.wakeKeywords || [];
}
function effectiveWakeWindowMinutes(chatType, groupOpenid) {
  if (chatType === "group") {
    const rule = getGroupRule(groupOpenid);
    if (Number.isFinite(rule.wakeWindowMinutes)) return rule.wakeWindowMinutes;
  }
  return Number(runtimeCfg.wakeWindowMinutes) || 0;
}
function resolveUserRole(chatType, d, userOpenid) {
  const admins = String(cfg.adminOpenids || "")
    .split(/[\s,，;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const isAdmin = Boolean(userOpenid && admins.includes(String(userOpenid)));
  if (chatType === "c2c") {
    if (isAdmin) return "master";
    // 私聊白名单只有 1 个用户时保留兼容行为：该用户视为主人；
    // 多个私聊用户时仅 adminOpenids 中的 openid 为 master，其余为 member。
    // 开放模式下不能默认人人都是主人：只有唯一白名单用户或 adminOpenids 才是 master。
    // 无法确定白名单时保守按非主人处理，避免启动竞态绕过。
    const cfgC2c = parseIdList(cfg.allowedC2C);
    const runtimeC2c = Array.isArray(runtimeCfg.allowedC2C)
      ? runtimeCfg.allowedC2C
      : Array.isArray(runtimeCfg.allowedChatKeys)
        ? runtimeCfg.allowedChatKeys
            .filter((k) => String(k).startsWith("c2c:"))
            .map((k) => String(k).slice(4))
            .filter(Boolean)
        : [];
    const allowedC2c = runtimeC2c.length ? runtimeC2c : cfgC2c;
    const soleWhitelisted = allowedC2c.length === 1 && allowedC2c[0] === String(userOpenid);
    if (runtimeCfg.c2cAccessMode === "open") return soleWhitelisted ? "master" : "member";
    if (!admins.length) return "master";
    return soleWhitelisted ? "master" : "member";
  }
  const fromEvent = String(d?.author?.member_role || "").toLowerCase();
  const role = fromEvent === "owner" || fromEvent === "admin" || fromEvent === "member" ? fromEvent : "member";
  if (isAdmin) return "master";
  return role;
}
function memoryPolicyAllows(role, chatType = "group") {
  const policy = String(cfg.groupMemoryPolicy || "admin").toLowerCase();
  if (policy === "all") return true;
  if (policy === "master") return chatType === "c2c" && role === "master";
  return role === "owner" || role === "admin" || role === "master";
}
function isMemoryChangeDenied(chatType, role) {
  return chatType === "group" ? !memoryPolicyAllows(role, "group") : role !== "master";
}
function allowGroupMessageRate(groupOpenid) {
  const limit = Math.max(0, Math.trunc(Number(cfg.groupRateLimitPerMinute) || 0));
  if (!limit) return true;
  const now = Date.now();
  let entry = groupRateState.get(groupOpenid);
  if (!entry || now - entry.windowStart >= 60000) {
    entry = { windowStart: now, count: 0 };
    groupRateState.set(groupOpenid, entry);
  }
  if (entry.count >= limit) return false;
  entry.count += 1;
  return true;
}

{
  const missing = [];
  if (!cfg.appId) missing.push("appId");
  if (!cfg.clientSecret) missing.push("clientSecret");
  if (!cfg.orcaWebhookUrl) missing.push("orcaWebhookUrl");
  if (!cfg.replyToken) missing.push("replyToken");
  if (missing.length) failConfig(`config.json 缺少必填项：${missing.join("、")}（${configPath}）`);
  if (checkOnly) {
    console.log(`config.json 填写完整：appId=${cfg.appId}, apiBase=${cfg.apiBase}, replyPort=${cfg.replyPort}`);
    process.exit(0);
  }
}

// ---------- 日志 ----------
function log(level, message) {
  if (level === "debug" && !cfg.debug) return;
  const line = `[${new Date().toISOString()}] [${level}] ${message}`;
  if (level === "error") console.error(line);
  else console.log(line);
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    try {
      if (fs.existsSync(logPath) && fs.statSync(logPath).size > 5 * 1024 * 1024) {
        fs.renameSync(logPath, `${logPath}.old`);
      }
    } catch {
      /* 轮转失败不阻塞写入 */
    }
    fs.appendFileSync(logPath, line + "\n");
  } catch {
    /* 日志写入失败不影响主流程 */
  }
}

// ---------- 状态（每会话上下文、待回复消息映射、已处理消息去重） ----------
const SEEN_TTL_MS = 10 * 60 * 1000;
const SEEN_MAX = 500;
const GROUP_WINDOW_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CANCELLED_TTL_MS = 70 * 60 * 1000;
const DECISION_MAX = 100;
const state = {
  contexts: {},
  pending: {},
  seen: {},
  groupWindows: {},
  queues: {},
  activeTasks: {},
  cancelled: {},
  recentTasks: [],
  blockedChats: {},
  botRefs: {},
  decisions: [],
  pairingClaims: [],
};
function pruneState(now = Date.now()) {
  for (const [id, p] of Object.entries(state.pending)) {
    if (!p || now > (p.expires_at || 0)) delete state.pending[id];
  }
  for (const [id, at] of Object.entries(state.seen)) {
    if (!at || now - at > SEEN_TTL_MS) delete state.seen[id];
  }
  const seenIds = Object.keys(state.seen);
  if (seenIds.length > SEEN_MAX) {
    seenIds
      .sort((a, b) => state.seen[a] - state.seen[b])
      .slice(0, seenIds.length - SEEN_MAX)
      .forEach((id) => delete state.seen[id]);
  }
  for (const [groupOpenid, at] of Object.entries(state.groupWindows)) {
    if (!at || now - at > GROUP_WINDOW_TTL_MS) delete state.groupWindows[groupOpenid];
  }
  for (const [id, at] of Object.entries(state.cancelled || {})) {
    if (!at || now - at > CANCELLED_TTL_MS) delete state.cancelled[id];
  }
  for (const [key, list] of Object.entries(state.queues || {})) {
    if (!Array.isArray(list) || list.length === 0) delete state.queues[key];
  }
  for (const [key, list] of Object.entries(state.contexts)) {
    if (!Array.isArray(list)) {
      delete state.contexts[key];
      continue;
    }
    if (list.length > 40) state.contexts[key] = list.slice(-40);
  }
  if (!Array.isArray(state.recentTasks)) state.recentTasks = [];
  else if (state.recentTasks.length > 20) state.recentTasks = state.recentTasks.slice(0, 20);
  if (!state.blockedChats || typeof state.blockedChats !== "object" || Array.isArray(state.blockedChats)) {
    state.blockedChats = {};
  }
  if (!state.botRefs || typeof state.botRefs !== "object" || Array.isArray(state.botRefs)) {
    state.botRefs = {};
  }
  for (const [key, list] of Object.entries(state.botRefs)) {
    if (!Array.isArray(list)) {
      delete state.botRefs[key];
      continue;
    }
    if (list.length > 200) state.botRefs[key] = list.slice(-200);
  }
  const botRefEntries = Object.entries(state.botRefs);
  if (botRefEntries.length > 100) {
    state.botRefs = Object.fromEntries(botRefEntries.slice(-100));
  }
  const BLOCKED_CHAT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  for (const [key, entry] of Object.entries(state.blockedChats)) {
    if (!entry || !entry.lastSeenAt || now - entry.lastSeenAt > BLOCKED_CHAT_TTL_MS) delete state.blockedChats[key];
  }
  const blockedEntries = Object.entries(state.blockedChats).sort(
    (a, b) => (b[1]?.lastSeenAt || 0) - (a[1]?.lastSeenAt || 0),
  );
  if (blockedEntries.length > 30) {
    state.blockedChats = Object.fromEntries(blockedEntries.slice(0, 30));
  }
  if (!Array.isArray(state.decisions)) state.decisions = [];
  else if (state.decisions.length > DECISION_MAX) state.decisions = state.decisions.slice(0, DECISION_MAX);
  if (!Array.isArray(state.pairingClaims)) state.pairingClaims = [];
  else if (state.pairingClaims.length > 100) state.pairingClaims = state.pairingClaims.slice(-100);
  for (const [groupOpenid, entry] of groupRateState) {
    if (!entry || now - entry.windowStart > 120000) groupRateState.delete(groupOpenid);
  }
}
function loadState() {
  try {
    if (!fs.existsSync(statePath)) return;
    const saved = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (saved && typeof saved === "object") {
      if (saved.contexts && typeof saved.contexts === "object") state.contexts = saved.contexts;
      if (saved.pending && typeof saved.pending === "object") state.pending = saved.pending;
      if (saved.seen && typeof saved.seen === "object") state.seen = saved.seen;
      if (saved.groupWindows && typeof saved.groupWindows === "object") state.groupWindows = saved.groupWindows;
      if (saved.queues && typeof saved.queues === "object") state.queues = saved.queues;
      if (saved.activeTasks && typeof saved.activeTasks === "object") state.activeTasks = saved.activeTasks;
      if (saved.cancelled && typeof saved.cancelled === "object") state.cancelled = saved.cancelled;
      if (Array.isArray(saved.recentTasks)) state.recentTasks = saved.recentTasks.slice(0, 20);
      if (saved.blockedChats && typeof saved.blockedChats === "object" && !Array.isArray(saved.blockedChats)) {
        state.blockedChats = saved.blockedChats;
      }
      if (saved.botRefs && typeof saved.botRefs === "object" && !Array.isArray(saved.botRefs)) {
        state.botRefs = saved.botRefs;
      }
      if (Array.isArray(saved.decisions)) state.decisions = saved.decisions.slice(0, DECISION_MAX);
      if (Array.isArray(saved.pairingClaims)) state.pairingClaims = saved.pairingClaims.slice(-100);
    }
  } catch (e) {
    log("warn", `读取 state.json 失败，忽略：${e.message}`);
  }
  pruneState();
}
function saveState() {
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const tmp = `${statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, statePath);
  } catch (e) {
    log("warn", `写入 state.json 失败：${e.message}`);
  }
}
function appendContext(chatKey, entry) {
  const list = state.contexts[chatKey] || [];
  list.push(entry);
  state.contexts[chatKey] = list.slice(-40);
}
function removeContextEntry(chatKey, msgId) {
  const list = state.contexts[chatKey];
  if (!Array.isArray(list)) return;
  state.contexts[chatKey] = list.filter((m) => !(m && m.msgId && m.msgId === msgId));
}
function recordRecent(task, status, startedAt = 0) {
  if (!task || !task.msgId) return;
  const list = Array.isArray(state.recentTasks) ? state.recentTasks : [];
  list.unshift({
    msgId: task.msgId,
    chatKey: task.chatKey || "",
    chatType: task.chatType === "c2c" ? "c2c" : "group",
    target: task.target || "",
    userName: task.userName || "",
    userOpenid: task.userOpenid || "",
    userRole: task.userRole || "",
    memberRole: task.memberRole || "",
    content: truncate(task.content || "", 300),
    retryContent: truncate(task.content || "", 4000),
    rawUserText: truncate(task.rawUserText || task.content || "", 4000),
    wakeReason: task.wakeReason || "",
    enqueuedAt: task.enqueuedAt || 0,
    startedAt: startedAt || task.startedAt || 0,
    finishedAt: Date.now(),
    status,
  });
  state.recentTasks = list.slice(0, 20);
}
let blockedSaveTimer = null;
function scheduleBlockedSave() {
  if (blockedSaveTimer) return;
  blockedSaveTimer = setTimeout(() => {
    blockedSaveTimer = null;
    saveState();
  }, 1500);
  if (blockedSaveTimer.unref) blockedSaveTimer.unref();
}
// 记录被白名单拦截的会话，供插件面板「最近拦截的会话」展示与一键加入白名单
function recordBlockedChat(chatKey, info = {}) {
  if (!chatKey) return;
  const now = Date.now();
  if (!state.blockedChats || typeof state.blockedChats !== "object" || Array.isArray(state.blockedChats)) {
    state.blockedChats = {};
  }
  const prev = state.blockedChats[chatKey] || null;
  const chatType = chatKey.startsWith("c2c:") ? "c2c" : "group";
  const openid = String(info.target || chatIdFromKey(chatKey));
  if (!openid) return;
  state.blockedChats[chatKey] = {
    chatKey,
    chatType,
    openid,
    userOpenid: info.userOpenid || prev?.userOpenid || "",
    userName: info.userName || prev?.userName || "",
    content: truncate(String(info.content || ""), 80),
    eventType: info.eventType || prev?.eventType || "",
    wakeReason: info.wakeReason || prev?.wakeReason || "",
    firstSeenAt: prev?.firstSeenAt || now,
    lastSeenAt: now,
    count: (prev?.count || 0) + 1,
  };
  const entries = Object.entries(state.blockedChats).sort(
    (a, b) => (b[1]?.lastSeenAt || 0) - (a[1]?.lastSeenAt || 0),
  );
  if (entries.length > 30) state.blockedChats = Object.fromEntries(entries.slice(0, 30));
  scheduleBlockedSave();
}
function buildBlockedChatsSnapshot() {
  const now = Date.now();
  const chats = Object.values(state.blockedChats || {})
    .filter((c) => c && c.chatKey)
    .map((c) => ({
      chatKey: c.chatKey,
      chatType: c.chatType === "c2c" ? "c2c" : "group",
      chatLabel: c.chatType === "c2c" ? "私聊" : "群聊",
      openid: c.openid || chatIdFromKey(c.chatKey),
      openidShort: shortId(c.openid || chatIdFromKey(c.chatKey)),
      userName: c.userName || "",
      content: c.content || "",
      count: c.count || 1,
      firstSeenAt: c.firstSeenAt || 0,
      lastSeenAt: c.lastSeenAt || 0,
    }))
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
    .slice(0, 30);
  return { generatedAt: now, chats };
}
// ---------- 最近消息决策日志 ----------
function pushDecision(entry) {
  if (!entry) return;
  const item = {
    at: entry.at || Date.now(),
    msgId: truncate(entry.msgId || "", 80),
    chatType: entry.chatType === "c2c" ? "c2c" : "group",
    chatKey: entry.chatKey || "",
    userName: entry.userName || "",
    userOpenid: entry.userOpenid || "",
    content: truncate(entry.content || "", 140),
    eventType: entry.eventType || "",
    userRole: entry.userRole || "",
    wakeReason: entry.wakeReason || "",
    keywordMatched: entry.keywordMatched || "",
    selfMentioned: Boolean(entry.selfMentioned),
    mentionedOther: Boolean(entry.mentionedOther),
    quoted: entry.quoted || "",
    lane: entry.lane || "",
    outcome: entry.outcome || "",
    reason: entry.reason || "",
  };
  const list = Array.isArray(state.decisions) ? state.decisions : [];
  list.unshift(item);
  state.decisions = list.slice(0, DECISION_MAX);
  saveState();
}
function buildDecisionsSnapshot() {
  const decisions = Array.isArray(state.decisions) ? state.decisions.slice(0, DECISION_MAX) : [];
  return { generatedAt: Date.now(), decisions };
}
function pruneBlockedAllowedChats(allowedChatKeys) {
  if (!Array.isArray(allowedChatKeys) || !state.blockedChats) return;
  const allowed = new Set(allowedChatKeys);
  let changed = false;
  for (const key of Object.keys(state.blockedChats)) {
    if (allowed.has(key)) {
      delete state.blockedChats[key];
      changed = true;
    }
  }
  if (changed) saveState();
}

// ---------- 小工具 ----------
function truncate(text, max) {
  const s = String(text ?? "");
  return s.length > max ? s.slice(0, max) + "…" : s;
}
function httpError(statusCode, message) {
  const e = new Error(message);
  e.statusCode = statusCode;
  return e;
}
function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(httpError(413, "请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch (e) {
        reject(httpError(400, `请求体不是合法 JSON：${e.message}`));
      }
    });
    req.on("error", (e) => reject(e));
  });
}

// ---------- AccessToken ----------
const tokenState = { token: "", expiresAt: 0, pending: null };
async function fetchAccessToken() {
  const res = await fetch("https://bots.qq.com/app/getAppAccessToken", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ appId: cfg.appId, clientSecret: cfg.clientSecret }),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* ignore */
  }
  if (!res.ok || !data?.access_token) {
    throw new Error(`获取 access_token 失败 (HTTP ${res.status})：${text.slice(0, 200)}`);
  }
  const ttl = Number(data.expires_in || 7200);
  tokenState.token = String(data.access_token);
  tokenState.expiresAt = Date.now() + ttl * 1000;
  log("info", `access_token 已刷新（有效期 ${ttl}s）`);
  return tokenState.token;
}
async function getAccessToken({ force = false } = {}) {
  if (!force && tokenState.token && Date.now() < tokenState.expiresAt - 60000) return tokenState.token;
  if (!tokenState.pending) {
    tokenState.pending = fetchAccessToken().finally(() => {
      tokenState.pending = null;
    });
  }
  return tokenState.pending;
}

// ---------- QQ API ----------
async function qqApi(method, apiPath, body, opts = {}) {
  const timeoutMs = Math.max(1000, Number(opts.timeoutMs) || 20000);
  let token = await getAccessToken();
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(`${cfg.apiBase}${apiPath}`, {
      method,
      headers: {
        Authorization: `QQBot ${token}`,
        "X-Union-Appid": cfg.appId,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (res.status === 401 && attempt === 0) {
      token = await getAccessToken({ force: true });
      continue;
    }
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* ignore */
    }
    if (!res.ok) {
      throw new Error(`QQ API ${method} ${apiPath} HTTP ${res.status}：${text.slice(0, 300)}`);
    }
    return data;
  }
  throw new Error("QQ API 鉴权重试失败");
}
async function resolveGatewayUrl() {
  if (cfg.wsUrl) return cfg.wsUrl;
  try {
    const data = await qqApi("GET", "/gateway/bot");
    if (data?.url) return data.url;
  } catch (e) {
    log("warn", `获取 /gateway/bot 失败，使用默认网关：${e.message}`);
  }
  return cfg.sandbox ? "wss://sandbox.api.sgroup.qq.com/websocket" : "wss://api.sgroup.qq.com/websocket";
}

// ---------- 卡片配置（Orca「QQ 消息」自动化 prompt 里的 [qqbot-config] 块） ----------
const PHRASE_DEFAULTS = {
  ack_immediate: ["收到，我这就去处理「{task}」，弄好回复你～"],
  ack_queued: ["收到，「{task}」前面还有 {ahead} 条在处理，轮到我就马上回复你～"],
  ack_interrupt: ["收到，已打断当前任务，马上处理「{task}」～"],
  ack_duplicate: ["「{task}」已经在排队/处理中啦，不用重复发哦，弄好我马上回复你～"],
  queue_title: ["📋 当前任务队列"],
  queue_empty: ["现在队列是空的，随时可以派活～"],
  queue_full: ["我手头排队的任务有点多，等前面的处理完再叫我吧～"],
  progress_title: ["📊 任务进度"],
  progress_empty: ["现在没有进行中的任务，最近也没有完成记录～"],
  cancel_success: ["好的，已经帮你取消这条排队啦～"],
  cancel_active_success: ["好的，已经帮你取消这条正在处理的任务啦～"],
  cancel_active: ["这条已经在处理中了，撤不回来啦，等它跑完就好～"],
  cancel_none: ["你现在没有在排队的任务哦～"],
  cancel_not_mine: ["这条任务不是你发起的，只有发起人本人才能取消哦～"],
  cancel_out_of_range: ["队列里没有第 {pos} 条哦，发「查看队列」看看当前排到哪了～"],
  retry_none: ["没有找到你可重试的失败任务哦～"],
  reset_success: ["已开启新对话，上下文已清空 ✓"],
  memory_denied: ["抱歉，群聊里不能修改我的记忆、规则或人设，这类设置需要{owner}私聊或群主/管理员确认哦～"],
  memory_denied_c2c: ["抱歉，只有{owner}才能修改我的记忆、规则或人设哦～"],
  task_timeout: ["不好意思，这条处理超时了，麻烦再发一次，我马上重试～"],
  task_failed: ["不好意思，这条没处理成功，稍后再发我试试吧～"],
  task_progress_notice: ["这条任务还在处理中，已经等待约 {minutes} 分钟，请再稍等一下～"],
  task_reply_missing: ["这条我处理完了，但结果没成功发出去，麻烦再发一次，我重新给你回复～"],
  help_title: ["📖 可用固定指令"],
  help_footer: ["私聊直接发送指令；群聊需 @我，或开启全量消息后发送唤醒词 + 指令；仅白名单会话生效。"],
  pairing_success: ["✅ 配对成功，已把{scene}加入{kind}，稍等几秒即可正常对话～"],
  pairing_wrong_scene: ["这个配对码不是用于当前会话的，请到对应的私聊/群聊里发送；配对码仍然有效哦～"],
  pairing_revoked: ["这个身份已被移出名单，旧配对码不能再次加入，请在面板重新生成配对码～"],
  pairing_expired: ["配对码已过期或已作废，请在面板重新生成～"],
  pairing_disabled: ["这类 QQ 会话的接入已关闭，无法认领配对码～"],
  command_denied: ["这个指令仅{owner}/管理员可用哦～"],
};
function parseIdList(raw) {
  const values = Array.isArray(raw) ? raw : String(raw ?? "").split(/[\s,，;；]+/);
  return values.map((s) => String(s ?? "").trim()).filter(Boolean);
}
// 启动时 fail closed：未成功读取到卡片配置前不启用硬编码默认唤醒词，续聊窗口从 0 开始；
// 访问模式默认白名单且名单为空（拒绝所有会话），直到卡片配置/本地配置加载完成。
let runtimeCfg = {
  ...createInitialRuntimeConfig(),
  c2cAccessMode: ["allowlist", "open", "disabled"].includes(String(cfg.c2cAccessMode || "").trim()) ? cfg.c2cAccessMode : "allowlist",
  groupAccessMode: ["allowlist", "open", "disabled"].includes(String(cfg.groupAccessMode || "").trim()) ? cfg.groupAccessMode : "allowlist",
  commandAccessMode: ["open", "admin", "allowlist", "disabled"].includes(String(cfg.commandAccessMode || "").trim())
    ? cfg.commandAccessMode
    : "open",
  messageHandlingMode: ["queue", "interrupt"].includes(String(cfg.messageHandlingMode || "").trim())
    ? cfg.messageHandlingMode
    : "queue",
  allowedC2C: parseIdList(cfg.allowedC2C),
  allowedGroups: parseIdList(cfg.allowedGroups),
  commandOpenids: parseIdList(cfg.commandOpenids),
  accessFromPrompt: false,
};
let runtimeCfgSignature = "";
let runtimeCfgLoading = false;
let runtimeCfgWarnedAt = 0;

function parseAllowedChatKeys(automation) {
  const on = Array.isArray(automation?.on) ? automation.on : [];
  const keys = new Set();
  for (const rule of on) {
    if (!rule || rule.source !== "webhook") continue;
    const wheres = Array.isArray(rule.where) ? rule.where : [];
    for (const w of wheres) {
      if (w && w.path === "body.chat_key" && w.op === "in" && Array.isArray(w.values)) {
        for (const v of w.values) if (typeof v === "string" && v) keys.add(v);
      }
    }
  }
  return keys.size ? [...keys] : null;
}
function getAccessPolicy(chatKey) {
  const isC2C = String(chatKey || "").startsWith("c2c:");
  const id = isC2C ? String(chatKey).slice(4) : String(chatKey).slice(6);
  const mode = isC2C ? runtimeCfg.c2cAccessMode : runtimeCfg.groupAccessMode;
  if (mode === "disabled") return { mode: "disabled", allowed: false };
  if (mode === "open") return { mode: "open", allowed: true };
  const list = isC2C ? runtimeCfg.allowedC2C : runtimeCfg.allowedGroups;
  let allowed = false;
  if (Array.isArray(list)) {
    allowed = list.includes(id);
  } else if (Array.isArray(runtimeCfg.allowedChatKeys)) {
    allowed = runtimeCfg.allowedChatKeys.includes(chatKey);
  } else if (mode !== "allowlist") {
    // 兼容旧调用：访问模式字段缺失且无自动化过滤时按开放处理
    allowed = true;
  }
  return { mode: "allowlist", allowed };
}
function isChatAllowed(chatKey) {
  return getAccessPolicy(chatKey).allowed;
}
function pruneAllowedBlockedChats() {
  if (!state.blockedChats || typeof state.blockedChats !== "object") return;
  let changed = false;
  for (const key of Object.keys(state.blockedChats)) {
    if (isChatAllowed(key)) {
      delete state.blockedChats[key];
      changed = true;
    }
  }
  if (changed) saveState();
}
const REQUIRED_BUILTIN_ACTIONS = ["queue", "progress", "cancel", "retry", "reset", "ping", "version", "status", "me", "help"];
function ensureBuiltinCommands(commands) {
  const list = Array.isArray(commands) ? [...commands] : [];
  const splitTriggers = (text) =>
    String(text || "")
      .split(/[\n\r,，、]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  for (const action of REQUIRED_BUILTIN_ACTIONS) {
    const def = DEFAULT_LOCAL_COMMANDS.find((c) => c.action === action);
    if (!def) continue;
    const defTriggers = new Set(splitTriggers(def.trigger));
    const exists = list.some(
      (c) =>
        c &&
        (c.action === action || splitTriggers(c.trigger).some((t) => defTriggers.has(t))),
    );
    if (!exists) list.push({ ...def, replies: [...(def.replies || [])] });
  }
  return mergeBuiltinAliases(list);
}
function applyRuntimeCfg(next) {
  const normalized = { ...next, commands: ensureBuiltinCommands(next.commands) };
  const sig = JSON.stringify(normalized);
  if (sig === runtimeCfgSignature) return;
  runtimeCfg = normalized;
  runtimeCfgSignature = sig;
  pruneAllowedBlockedChats();
  const accessSummary = `私聊=${normalized.c2cAccessMode}/${normalized.allowedC2C?.length || 0} 群=${normalized.groupAccessMode}/${normalized.allowedGroups?.length || 0} 指令=${normalized.commandAccessMode} 消息=${normalized.messageHandlingMode}`;
  log(
    "info",
    `已加载「QQ 消息」卡片配置：唤醒词=${normalized.wakeKeywords.length ? normalized.wakeKeywords.join("、") : "（无，仅 @ 与续聊）"}；续聊窗口=${normalized.wakeWindowMinutes} 分钟；${accessSummary}；固定指令=${Array.isArray(normalized.commands) ? normalized.commands.length : 0} 条`,
  );
}
function refreshRuntimeConfig() {
  if (!cfg.orcaAutomationId || runtimeCfgLoading) return Promise.resolve();
  runtimeCfgLoading = true;
  return new Promise((resolve) => {
    const exe = cfg.orcaCliPath || "orca";
    execFile(
      exe,
      ["automations", "show", cfg.orcaAutomationId, "--json"],
      { timeout: 15000, maxBuffer: 2 * 1024 * 1024, encoding: "utf8", windowsHide: true },
      (err, stdout, stderr) => {
        runtimeCfgLoading = false;
        try {
          if (err) throw new Error(`${err.message}${stderr ? `：${String(stderr).slice(0, 200)}` : ""}`);
          let data;
          try {
            data = JSON.parse(stdout);
          } catch {
            throw new Error("orca automations show 输出不是 JSON");
          }
          if (!data?.ok) throw new Error(data?.error?.message || "orca automations show 失败");
          const automation = data?.result?.automation || {};
          const prompt = automation.prompt || "";
          const promptCfg = runtimeCfgFromPrompt(prompt, {
            wakeKeywords: runtimeCfg.wakeKeywords,
            wakeWindowMinutes: runtimeCfg.wakeWindowMinutes,
            c2cAccessMode: runtimeCfg.c2cAccessMode,
            groupAccessMode: runtimeCfg.groupAccessMode,
            commandAccessMode: runtimeCfg.commandAccessMode,
            messageHandlingMode: runtimeCfg.messageHandlingMode,
            allowedC2C: runtimeCfg.allowedC2C,
            allowedGroups: runtimeCfg.allowedGroups,
            commandOpenids: runtimeCfg.commandOpenids,
          });
          const allowedChatKeys = parseAllowedChatKeys(automation);
          const nextCfg = promptCfg
            ? { ...promptCfg, allowedChatKeys }
            : { ...runtimeCfg, allowedChatKeys };
          // 旧版 prompt 没有访问模式字段：按自动化里旧的 chat_key in 过滤条件推导，
          // 保持升级后的行为与旧版一致（有过滤=白名单，无过滤=开放）。
          if (!nextCfg.accessFromPrompt) {
            if (Array.isArray(allowedChatKeys)) {
              nextCfg.c2cAccessMode = "allowlist";
              nextCfg.groupAccessMode = "allowlist";
              nextCfg.allowedC2C = allowedChatKeys
                .filter((k) => String(k).startsWith("c2c:"))
                .map((k) => String(k).slice(4))
                .filter(Boolean);
              nextCfg.allowedGroups = allowedChatKeys
                .filter((k) => String(k).startsWith("group:"))
                .map((k) => String(k).slice(6))
                .filter(Boolean);
            } else if (allowedChatKeys === null) {
              nextCfg.c2cAccessMode = "open";
              nextCfg.groupAccessMode = "open";
              nextCfg.allowedC2C = [];
              nextCfg.allowedGroups = [];
            }
          }
          if (!promptCfg) {
            if (Date.now() - runtimeCfgWarnedAt > 5 * 60 * 1000) {
              runtimeCfgWarnedAt = Date.now();
              log("warn", "「QQ 消息」自动化 prompt 中没有 [qqbot-config] 块，沿用当前唤醒配置");
            }
          } else {
            runtimeCfgWarnedAt = 0;
          }
          applyRuntimeCfg(nextCfg);
        } catch (e) {
          if (Date.now() - runtimeCfgWarnedAt > 5 * 60 * 1000) {
            runtimeCfgWarnedAt = Date.now();
            log("warn", `读取「QQ 消息」卡片配置失败（沿用当前配置）：${e.message}`);
          }
        }
        resolve();
      },
    );
  });
}

// ---------- 入站附件下载 ----------
const INBOUND_ATTACHMENTS_DIR = path.join(configDir, "attachments");
const INBOUND_ATTACHMENT_MAX_MB = Math.min(200, Math.max(1, Number(cfg.maxAttachmentMB) || 50));
const INBOUND_ATTACHMENT_MAX_BYTES = INBOUND_ATTACHMENT_MAX_MB * 1024 * 1024;
const INBOUND_ATTACHMENT_MAX_TOTAL_MB = Math.min(5000, Math.max(50, Number(cfg.attachmentMaxTotalMB) || 500));
const INBOUND_ATTACHMENT_MAX_TOTAL_BYTES = INBOUND_ATTACHMENT_MAX_TOTAL_MB * 1024 * 1024;
const INBOUND_ATTACHMENT_RETENTION_DAYS = Math.min(90, Math.max(1, Number(cfg.attachmentRetentionDays) || 7));
const INBOUND_ATTACHMENT_TTL_MS = INBOUND_ATTACHMENT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
function safeAttachmentName(name, fallback) {
  const cleaned = String(name || "")
    .replace(/[\\/:*?"<>|\r\n\t]/g, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}
function cleanupOldAttachments() {
  try {
    if (!fs.existsSync(INBOUND_ATTACHMENTS_DIR)) return;
    const now = Date.now();
    const files = [];
    let total = 0;
    for (const name of fs.readdirSync(INBOUND_ATTACHMENTS_DIR)) {
      const filePath = path.join(INBOUND_ATTACHMENTS_DIR, name);
      try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) continue;
        if (now - stat.mtimeMs > INBOUND_ATTACHMENT_TTL_MS) {
          fs.rmSync(filePath, { force: true });
          continue;
        }
        files.push({ filePath, size: stat.size, mtimeMs: stat.mtimeMs });
        total += stat.size;
      } catch {
        /* ignore single file */
      }
    }
    if (total <= INBOUND_ATTACHMENT_MAX_TOTAL_BYTES) return;
    // 超出总容量上限时，从最旧的附件开始清理
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of files) {
      if (total <= INBOUND_ATTACHMENT_MAX_TOTAL_BYTES) break;
      try {
        fs.rmSync(item.filePath, { force: true });
        total -= item.size;
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore dir errors */
  }
}
async function fetchAttachmentWithRedirects(url, headers = {}, deadline = Date.now() + 30000) {
  let current = url;
  for (let hop = 0; hop <= 3; hop++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("附件下载超时");
    const res = await fetch(current, { redirect: "manual", headers, signal: AbortSignal.timeout(remaining) });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      try {
        await res.body?.cancel?.();
      } catch {
        /* ignore */
      }
      if (!location) throw new Error(`HTTP ${res.status} 缺少重定向地址`);
      let nextUrl = "";
      try {
        nextUrl = new URL(location, current).toString();
      } catch {
        nextUrl = "";
      }
      const normalized = normalizeAttachmentUrl(nextUrl);
      if (!normalized) throw new Error("附件重定向地址不在 QQ 域名白名单内，已拒绝下载");
      current = normalized;
      continue;
    }
    return res;
  }
  throw new Error("附件重定向次数过多");
}
async function downloadInboundAttachment(att, { msgId, index }) {
  const contentType = String(att?.content_type || "").trim();
  const isVoice = contentType.toLowerCase() === "voice";
  const asr = String(att?.asr_refer_text || "").trim();
  const defaultName = isVoice ? `voice-${index + 1}.wav` : `attachment-${index + 1}`;
  const displayName = String(att?.filename || defaultName).trim() || defaultName;
  if (isVoice && asr) {
    return { kind: "voice-asr", name: displayName, asr };
  }
  const candidates = isVoice ? [att?.voice_wav_url, att?.url] : [att?.url];
  let url = "";
  let hadCandidate = false;
  for (const candidate of candidates) {
    const raw = String(candidate ?? "").trim();
    if (!raw) continue;
    hadCandidate = true;
    const normalized = normalizeAttachmentUrl(raw);
    if (normalized) {
      url = normalized;
      break;
    }
  }
  if (!url) {
    return {
      kind: "failed",
      name: displayName,
      error: hadCandidate ? "附件链接不是受信任的 QQ HTTPS 地址，已拒绝下载" : "缺少下载链接",
    };
  }
  try {
    const deadline = Date.now() + 30000;
    let res = await fetchAttachmentWithRedirects(url, {}, deadline);
    if (!res.ok && (res.status === 401 || res.status === 403)) {
      // URL 及重定向均已通过 QQ 域名白名单校验，重试时携带机器人 AccessToken
      try {
        await res.body?.cancel?.();
      } catch {
        /* ignore */
      }
      try {
        const token = await getAccessToken();
        res = await fetchAttachmentWithRedirects(url, { Authorization: `QQBot ${token}` }, deadline);
      } catch {
        /* 保留原始 HTTP 错误 */
      }
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared > INBOUND_ATTACHMENT_MAX_BYTES) {
      throw new Error(`文件过大（${Math.round(declared / 1024 / 1024)}MB，上限 ${INBOUND_ATTACHMENT_MAX_MB}MB）`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) throw new Error("下载内容为空");
    if (buf.length > INBOUND_ATTACHMENT_MAX_BYTES) {
      throw new Error(`文件过大（超过 ${INBOUND_ATTACHMENT_MAX_MB}MB 上限）`);
    }
    await fs.promises.mkdir(INBOUND_ATTACHMENTS_DIR, { recursive: true });
    const hash = crypto.createHash("sha1").update(`${msgId}:${index}:${url}`).digest("hex").slice(0, 10);
    const finalName =
      contentType.toLowerCase().startsWith("image/") ? correctImageFileName(displayName, buf) : displayName;
    const safeName = safeAttachmentName(finalName, defaultName);
    const outPath = path.join(INBOUND_ATTACHMENTS_DIR, `${hash}-${safeName}`);
    await fs.promises.writeFile(outPath, buf);
    cleanupOldAttachments();
    return {
      kind: isVoice ? "voice-file" : "file",
      name: displayName,
      path: outPath,
      size: buf.length,
      contentType,
    };
  } catch (e) {
    return { kind: "failed", name: displayName, error: e.message };
  }
}
async function buildInboundAttachmentNotes(attachments, { msgId, label = "" }) {
  if (!Array.isArray(attachments) || !attachments.length) return [];
  const limited = attachments.slice(0, 10);
  const tag = label || "附件";
  const results = await Promise.all(
    limited.map((att, index) => downloadInboundAttachment(att || {}, { msgId, index })),
  );
  const notes = [];
  for (const item of results) {
    if (!item) continue;
    if (item.kind === "voice-asr") {
      notes.push(`[${label ? `${label}语音` : "语音"}转写: ${truncate(item.asr, 1000)}]`);
    } else if (item.kind === "voice-file") {
      const typePart = item.contentType ? `，类型 ${item.contentType}` : "";
      notes.push(
        `[${label ? `${label}语音` : "语音"}消息（无转写文本）: ${item.name} 已保存到本地文件: ${item.path}，大小 ${item.size} 字节${typePart}]`,
      );
    } else if (item.kind === "file") {
      const typePart = item.contentType ? `，类型 ${item.contentType}` : "";
      notes.push(`[${tag}内容: ${item.name} 已保存到本地文件: ${item.path}，大小 ${item.size} 字节${typePart}]`);
    } else if (item.kind === "failed") {
      notes.push(`[${tag}: ${item.name} 下载失败：${item.error}]`);
    }
  }
  return notes;
}

// ---------- 配对码白名单认领 ----------
let pairingFileCache = { path: "", mtimeMs: -1, size: -1, challenges: [], profiles: {} };
function loadPairingChallenges() {
  const filePath = path.resolve(configDir, cfg.pairingFile || "pairing.json");
  try {
    const stat = fs.statSync(filePath);
    if (
      pairingFileCache.path === filePath &&
      pairingFileCache.mtimeMs === stat.mtimeMs &&
      pairingFileCache.size === stat.size
    ) {
      return pairingFileCache.challenges;
    }
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const normalized = normalizePairingState(data);
    pairingFileCache = {
      path: filePath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      challenges: normalized.challenges,
      profiles: normalized.profiles || {},
    };
    return pairingFileCache.challenges;
  } catch {
    pairingFileCache = { path: filePath, mtimeMs: -1, size: -1, challenges: [], profiles: {} };
    return [];
  }
}
function maskPairCode(code) {
  const s = String(code || "");
  return s.length <= 2 ? "**" : `${s.slice(0, 2)}…${s.slice(-1)}`;
}
async function tryHandlePairingCode(info) {
  const code = extractPairingCode(info.rawText);
  if (!code) return false;
  const challenges = loadPairingChallenges();
  const challenge = challenges.find((c) => c.code === code);
  if (!challenge) return false;
  if (state.seen[info.msgId]) return true;
  const policy = getAccessPolicy(info.chatKey);
  const purpose = challenge.purpose;
  const claimOpenid = purpose === "allow-group" ? info.target : info.userOpenid;
  const now = Date.now();
  let reply = "";
  let outcome = "pairing_claim";
  if (policy.mode === "disabled") {
    reply = pickPhrase("pairing_disabled");
    outcome = "pairing_disabled";
  } else {
    const sceneExpected = purpose === "allow-c2c" ? "c2c" : purpose === "allow-group" ? "group" : "";
    const validation =
      sceneExpected && info.chatType !== sceneExpected
        ? { ok: false, reason: "wrong-scene", challenge }
        : validatePairClaim({ challenges }, { code, purpose, openid: claimOpenid, now });
    if (!validation.ok) {
      if (validation.reason === "wrong-scene") {
        reply = pickPhrase("pairing_wrong_scene");
        outcome = "pairing_wrong_scene";
      } else if (validation.reason === "revoked") {
        reply = pickPhrase("pairing_revoked");
        outcome = "pairing_revoked";
      } else if (validation.reason === "expired") {
        reply = pickPhrase("pairing_expired");
        outcome = "pairing_expired";
      } else {
        return false;
      }
    } else {
      const kind =
        purpose === "allow-group" ? "群白名单" : purpose === "command" ? "固定指令白名单" : "私聊白名单";
      const scene = purpose === "allow-group" ? "本群" : info.userName || "你";
      const claim = {
        code,
        purpose,
        openid: claimOpenid,
        nickname:
          purpose === "allow-group" ? (info.userName ? `${info.userName} 所在的群` : "群聊") : info.userName || "",
        scene: info.chatType,
        sceneName: info.chatType === "group" ? "群聊" : "私聊",
        userName: info.userName || "",
        claimedAt: now,
      };
      const existing = Array.isArray(state.pairingClaims) ? state.pairingClaims : [];
      if (!existing.some((c) => c.code === code && c.openid === claimOpenid)) {
        existing.push(claim);
        state.pairingClaims = existing.slice(-100);
      }
      reply = pickPhrase("pairing_success", { kind, scene });
      outcome = "pairing_claim";
    }
  }
  if (!reply) return false;
  const seenAt = Date.now();
  state.seen[info.msgId] = seenAt;
  pruneState(seenAt);
  saveState();
  pushDecision({
    ...(info.decisionBase || {}),
    msgId: info.msgId,
    chatType: info.chatType,
    chatKey: info.chatKey,
    userName: info.userName,
    userOpenid: info.userOpenid,
    content: `[配对码 ${maskPairCode(code)}]`,
    eventType: info.eventType || "PAIRING",
    outcome,
    reason: `配对码 ${maskPairCode(code)}：${outcome}`,
  });
  log("info", `配对码处理：msg_id=${info.msgId} chat_key=${info.chatKey} outcome=${outcome} code=${maskPairCode(code)}`);
  await sendCommandReply(info.chatType, info.target, info.msgId, reply, {
    mentionOpenid: info.userOpenid,
    userName: info.userName || "",
  });
  return true;
}

async function tryAnswerPendingAsk(info) {
  const nonce = pendingAskByChat.get(info.chatKey);
  if (!nonce) return false;
  const pending = pendingAsks.get(nonce);
  if (!pending || pending.settled || pending.mode !== "question") return false;
  const rawText = String(info.rawText || "").trim();
  if (!rawText) return false;
  const answerer = String(info.userOpenid || "").trim();
  if (!answerer) return false;
  const requester = String(pending.requesterOpenid || "").trim();
  const admins = parseOpenidList(cfg.adminOpenids);
  if (answerer !== requester && !admins.includes(answerer)) return false;
  if (state.seen[info.msgId]) return true;
  const parsed = parseAskTextAnswer(pending.options, rawText, { multiSelect: Boolean(pending.multiSelect) });
  if (!parsed) return false;
  const result = buildAskTextResult(pending, parsed, answerer);
  finishAskPending(pending, result);
  const seenAt = Date.now();
  state.seen[info.msgId] = seenAt;
  appendContext(info.chatKey, {
    role: "user",
    text: truncate(rawText, 1000),
    name: info.userName || undefined,
    msgId: info.msgId,
    ts: seenAt,
  });
  pruneState(seenAt);
  saveState();
  log(
    "info",
    `收到文本作答：nonce=${pending.nonce} chat_key=${pending.chatKey} selected=${result.selected_labels.join("、") || "custom"}${result.custom ? "（自定义文本）" : ""}`,
  );
  pushDecision({
    ...(info.decisionBase || {}),
    msgId: info.msgId,
    chatType: info.chatType,
    chatKey: info.chatKey,
    userName: info.userName,
    userOpenid: info.userOpenid,
    content: truncate(`[问答作答] ${rawText}`, 140),
    eventType: info.eventType || "TEXT_ANSWER",
    outcome: "question_answered",
    reason: `文本作答：${result.selected_labels.join("、") || "自定义文本"}`,
  });
  return true;
}

// ---------- 入站：QQ 事件 -> Orca webhook ----------
function expireIdleLocalContext(chatKey, now = Date.now()) {
  const timeoutMinutes = Math.max(0, Number(cfg.sessionIdleTimeoutMinutes) || 0);
  if (!timeoutMinutes) return false;
  if (state.activeTasks[chatKey]) return false;
  const waiting = state.queues[chatKey];
  if (Array.isArray(waiting) && waiting.length) return false;
  const list = state.contexts[chatKey];
  if (!Array.isArray(list) || !list.length) return false;
  const lastTs = list.reduce((max, m) => Math.max(max, Number(m?.ts) || 0), 0);
  if (!lastTs || now - lastTs <= timeoutMinutes * 60 * 1000) return false;
  delete state.contexts[chatKey];
  if (chatKey.startsWith("group:")) delete state.groupWindows[chatKey.slice(6)];
  pruneState(now);
  saveState();
  log("info", `会话闲置超过 ${timeoutMinutes} 分钟，已清理本地上下文：chat_key=${chatKey}`);
  return true;
}
function isAdminRole(userRole) {
  return userRole === "master" || userRole === "owner" || userRole === "admin";
}
function commandAccessAllowed(userRole, userOpenid = "", permission = "all") {
  const mode = runtimeCfg.commandAccessMode || "open";
  if (mode === "disabled") return false;
  if (mode === "allowlist") {
    const list = Array.isArray(runtimeCfg.commandOpenids) ? runtimeCfg.commandOpenids : [];
    if (!userOpenid || !list.includes(String(userOpenid))) return false;
  } else if (mode === "admin") {
    if (!isAdminRole(userRole)) return false;
  }
  if (permission === "admin" && !isAdminRole(userRole)) return false;
  return true;
}
function buildContextText(chatKey, opts = {}) {
  const { maxUserTs = Infinity, excludeMsgId = "", speaker = "" } = opts;
  const list = selectRelevantContext(state.contexts[chatKey] || [], {
    speaker,
    limit: Math.max(0, Number(cfg.maxContextMessages) || 0),
    maxOther: 2,
    maxUserTs,
    excludeMsgId,
  });
  if (!list.length) return "";
  const text = list
    .map((m) => {
      if (m.role === "user") return `${m.name ? `用户(${m.name})` : "用户"}: ${truncate(m.text, 500)}`;
      return `助理: ${truncate(m.text, 500)}`;
    })
    .join("\n");
  return text.length > 3500 ? text.slice(-3500) : text;
}
const FOLLOWUP_ACK_RE = /^(哈+|嘿+|嘻+|呵+|嗯+|哦+|噢+|好的?|收到|明白|了解|行|可以|谢谢|感谢|辛苦了|ok+|okay|👍|🙏|\[?(?:表情|图片|动画表情)\]?)$/i;
function shouldSkipFollowup(text) {
  const clean = String(text || "")
    .trim()
    .replace(/[。！？!?.,，~～…\s]+$/g, "");
  return !clean || FOLLOWUP_ACK_RE.test(clean);
}
function applyTemplateVars(template, vars = {}) {
  return String(template ?? "").replace(/\{(\w+)\}/g, (match, key) => {
    const value = vars[key];
    return value === undefined || value === null || value === "" ? match : String(value);
  });
}
function pickPhrase(category, vars = {}) {
  const fallback = PHRASE_DEFAULTS[category] || [""];
  const configured =
    runtimeCfg.phrases && Array.isArray(runtimeCfg.phrases[category]) && runtimeCfg.phrases[category].length
      ? runtimeCfg.phrases[category]
      : null;
  const list = configured || fallback;
  const template = list[Math.floor(Math.random() * list.length)] || "";
  return applyTemplateVars(template, vars);
}
function getEnabledLocalCommands() {
  const list = Array.isArray(runtimeCfg.commands) ? runtimeCfg.commands : DEFAULT_LOCAL_COMMANDS;
  return list.filter((cmd) => cmd && cmd.enabled !== false && String(cmd.trigger || "").trim());
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
// 把规范化后的 QQBot 事件转发到 Orca webhook（网络错误/5xx 最多重试 2 次，4xx 不重试）
// 返回 status：Orca 过滤条件未匹配时为 "ignored"
async function forwardToOrca(payload) {
  let lastError = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(cfg.orcaWebhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-QQBot-Connector": "1" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });
      const text = await res.text().catch(() => "");
      if (res.ok) {
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          /* 非 JSON 响应按已接受处理 */
        }
        return { ok: true, status: data?.status || "ok", callId: data?.callId || "", data };
      }
      lastError = `HTTP ${res.status}：${text.slice(0, 200)}`;
      if (res.status < 500 && res.status !== 429) return { ok: false, error: lastError };
    } catch (e) {
      lastError = e.message;
    }
    if (attempt < 3) {
      log("warn", `转发 Orca webhook 第 ${attempt} 次失败（${lastError}），稍后重试`);
      await sleep(attempt * 1000);
    }
  }
  return { ok: false, error: lastError };
}

async function handleMessage(chatType, d, opts = {}) {
  const receivedAt = Date.now();
  const msgId = d?.id ? String(d.id) : "";
  let userOpenid = "";
  let groupOpenid = "";
  let target = "";
  let chatKey = "";
  if (chatType === "c2c") {
    userOpenid = String(d?.author?.user_openid || "");
    target = userOpenid;
    chatKey = `c2c:${userOpenid}`;
  } else {
    groupOpenid = String(d?.group_openid || "");
    userOpenid = String(d?.author?.member_openid || "");
    target = groupOpenid;
    chatKey = `group:${groupOpenid}`;
  }
  if (!msgId || !target) {
    log("warn", `事件缺少 msg_id 或 openid，忽略（${chatType}）`);
    return;
  }
  expireIdleLocalContext(chatKey, receivedAt);

  let userName = String(opts.userName ?? d?.author?.member_nickname ?? d?.author?.username ?? "");
  if (chatType === "group" && userOpenid) {
    userName = effectiveGroupNickname(userOpenid, userName);
  }
  const wakeReason = opts.wakeReason || (chatType === "c2c" ? "direct" : "mention");
  const eventType =
    opts.eventType || (chatType === "c2c" ? "C2C_MESSAGE_CREATE" : "GROUP_AT_MESSAGE_CREATE");
  const analysis =
    opts.analysis ||
    analyzeMessage(d, {
      // GROUP_AT_MESSAGE_CREATE 事件本身即表示 @ 机器人
      forceSelfMention: chatType === "group" && eventType === "GROUP_AT_MESSAGE_CREATE",
    });

  let content = opts.content !== undefined ? String(opts.content) : analysis.displayContent;
  let matchText = opts.matchText !== undefined ? String(opts.matchText) : analysis.matchText;
  const rawUserText = analysis.matchText;
  const attachments = Array.isArray(d?.attachments) ? d.attachments : [];
  const quotedAttachments = extractQuotedAttachments(d);
  if (attachments.length) {
    const names = attachments.map((a) => a?.filename || a?.content_type || "未命名附件").join("、");
    const suffix = `[附件: ${names}]`;
    content = `${content}${content ? "\n" : ""}${suffix}`.trim();
    matchText = `${matchText}${matchText ? "\n" : ""}${suffix}`.trim();
  }
  // 引用消息原文只给 Orca 做上下文，不参与唤醒词匹配/任务分类
  const quotedText = extractQuotedContent(d);
  if (quotedText && !content.includes(quotedText)) {
    content = `[引用消息: ${quotedText}]${content ? `\n${content}` : ""}`;
  }
  if (!content) content = "(空消息)";

  const quoteLog = detectQuoteTarget(d, state.botRefs?.[chatKey] || []);
  const userRole = opts.userRole || resolveUserRole(chatType, d, userOpenid);
  const memberRole = chatType === "group" ? String(d?.author?.member_role || "").toLowerCase() : "";
  const wakeKeywords = effectiveWakeKeywords(chatType, groupOpenid);
  const decisionBase = {
    msgId,
    chatType,
    chatKey,
    userName,
    userOpenid,
    userRole,
    content,
    eventType,
    wakeReason,
    keywordMatched: matchWakeKeyword(analysis.matchText, wakeKeywords) || "",
    selfMentioned: analysis.selfMentioned || quoteLog.quotedBot,
    mentionedOther: analysis.mentionedOther || quoteLog.quotedOther,
    quoted: quoteLog.quotedBot ? "bot" : quoteLog.quotedOther ? "other" : "",
  };

  if (
    await tryHandlePairingCode({
      chatType,
      target,
      chatKey,
      userOpenid,
      userName,
      msgId,
      rawText: rawUserText || analysis.matchText,
      eventType,
      decisionBase,
    })
  ) {
    return;
  }
  if (
    await tryAnswerPendingAsk({
      chatType,
      target,
      chatKey,
      userOpenid,
      userName,
      msgId,
      rawText: rawUserText || analysis.matchText,
      eventType,
      decisionBase,
    })
  ) {
    return;
  }
  if (!isChatAllowed(chatKey)) {
    const accessMode = getAccessPolicy(chatKey).mode;
    if (accessMode === "disabled") {
      pushDecision({ ...decisionBase, outcome: "ignored", reason: "当前会话类型接入已关闭" });
      log("debug", `会话类型接入已关闭，忽略消息：chat_key=${chatKey}`);
      return;
    }
    recordBlockedChat(chatKey, { target, userOpenid, userName, content, eventType, wakeReason });
    pushDecision({ ...decisionBase, outcome: "ignored", reason: "白名单拦截" });
    log("info", `消息被白名单拦截：chat_key=${chatKey}（如要允许，请在 Xhai QQBot 面板把它加入白名单）`);
    return;
  }
  if (state.seen[msgId]) {
    pushDecision({ ...decisionBase, outcome: "ignored", reason: "重复事件" });
    log("info", `忽略重复的 QQ ${chatType} 事件：msg_id=${msgId}`);
    return;
  }
  if (chatType === "group" && getGroupRule(groupOpenid).enabled === false) {
    const now = Date.now();
    state.seen[msgId] = now;
    pruneState(now);
    saveState();
    pushDecision({ ...decisionBase, outcome: "ignored", reason: "该群已停用（分群配置）" });
    log("info", `群已停用，忽略消息：msg_id=${msgId} group_openid=${groupOpenid}`);
    return;
  }
  if (chatType === "group" && !allowGroupMessageRate(groupOpenid)) {
    const now = Date.now();
    state.seen[msgId] = now;
    pruneState(now);
    saveState();
    pushDecision({
      ...decisionBase,
      outcome: "ignored",
      reason: `触发群聊限流（${Math.trunc(Number(cfg.groupRateLimitPerMinute) || 0)} 条/分钟）`,
    });
    log("info", `群聊触发限流，忽略消息：msg_id=${msgId} group_openid=${groupOpenid}`);
    return;
  }

  if (!opts.localCommandChecked && runtimeCfg.commandAccessMode !== "disabled") {
    const localCmd = detectLocalCommand(analysis, {
      commands: runtimeCfg.commands,
      wakeKeywords,
      requireWake: false,
    });
    if (localCmd) {
      const now = Date.now();
      state.seen[msgId] = now;
      if (!commandAccessAllowed(userRole, userOpenid, localCmd.command?.permission)) {
        pruneState(now);
        saveState();
        pushDecision({
          ...decisionBase,
          lane: "local",
          outcome: "ignored",
          reason: `固定指令无权限（commandAccessMode=${runtimeCfg.commandAccessMode}，permission=${localCmd.command?.permission || "all"}，role=${userRole}）`,
        });
        await sendCommandReply(
          chatType,
          target,
          msgId,
          pickPhrase("command_denied", { owner: cfg.ownerTitle || "主人", user: userName || "朋友" }),
          { mentionOpenid: userOpenid, userName: userName || "" },
        );
        return;
      }
      if (
        chatType === "group" &&
        (wakeReason === "mention" ||
          wakeReason === "keyword" ||
          analysis.selfMentioned ||
          Boolean(matchWakeKeyword(analysis.matchText, wakeKeywords)))
      ) {
        state.groupWindows[groupOpenid] = now;
      }
      pruneState(now);
      saveState();
      pushDecision({ ...decisionBase, lane: "local", outcome: "local_command", reason: `固定指令 action=${localCmd.action}` });
      await handleLocalCommand(localCmd, {
        chatType,
        target,
        chatKey,
        msgId,
        userOpenid,
        userName,
        userRole,
        memberRole,
        receivedAt,
        eventTimestamp: d?.timestamp || "",
      });
      return;
    }
  }

  // 催促/进度类消息：当前会话有进行中或排队任务时本地直接回复进度，不转发 Orca、不入队
  const hasActiveWork =
    Boolean(state.activeTasks[chatKey]) ||
    (Array.isArray(state.queues[chatKey]) && state.queues[chatKey].length > 0);
  if (hasActiveWork && isStatusQuery(matchText, wakeKeywords)) {
    const now = Date.now();
    state.seen[msgId] = now;
    if (chatType === "group" && isRealGroupWakeReason(wakeReason)) state.groupWindows[groupOpenid] = now;
    pruneState(now);
    saveState();
    pushDecision({ ...decisionBase, lane: "local", outcome: "status_query", reason: "催促/进度查询，直接回复进度" });
    log("info", `收到 QQ ${chatType} 状态查询（唤醒=${wakeReason}），直接回复任务进度：msg_id=${msgId}`);
    await sendCommandReply(chatType, target, msgId, await formatTaskProgress(chatKey), {
      mentionOpenid: userOpenid,
      userName: userName || "",
    });
    return;
  }

  // 记忆/规则修改防护：只检查用户自写正文（不含附件名/引用内容）
  const memoryRequest = isMemoryRuleRequest(rawUserText);
  const memoryDenied = isMemoryChangeDenied(chatType, userRole);
  if (memoryDenied && memoryRequest) {
    const now = Date.now();
    state.seen[msgId] = now;
    pruneState(now);
    saveState();
    pushDecision({
      ...decisionBase,
      outcome: "ignored",
      reason:
        chatType === "group"
          ? `非管理员请求修改记忆/规则（角色=${userRole}，策略=${cfg.groupMemoryPolicy}）`
          : `非主人私聊请求修改记忆/规则（角色=${userRole}）`,
    });
    log("info", `拦截非授权修改记忆/规则请求：msg_id=${msgId} chat=${chatType} role=${userRole} policy=${cfg.groupMemoryPolicy}`);
    if (wakeReason === "mention" || wakeReason === "keyword" || wakeReason === "retry" || wakeReason === "direct") {
      const phraseId = chatType === "c2c" ? "memory_denied_c2c" : "memory_denied";
      await sendCommandReply(
        chatType,
        target,
        msgId,
        pickPhrase(phraseId, { owner: cfg.ownerTitle || "主人", user: userName || "朋友" }),
        {
          mentionOpenid: userOpenid,
          userName: userName || "",
        },
      );
    }
    return;
  }

  let classification = classifyMessage(matchText, { wakeKeywords, wakeReason });
  if (memoryRequest && classification.lane === "task") {
    // 记忆/规则类请求不进入任务队列，立即通道处理，避免排队期间权限变化带来的绕过
    classification = {
      ...classification,
      lane: "chat",
      reason: `${classification.reason}（记忆/规则请求即时通道）`,
    };
  }
  let duplicateTask = false;
  if (classification.lane === "task") {
    const dedupKey = taskDedupKey(matchText, wakeKeywords);
    classification.dedupKey = dedupKey;
    const existing = [
      state.activeTasks[chatKey]?.task,
      ...(Array.isArray(state.queues[chatKey]) ? state.queues[chatKey] : []),
    ].filter(Boolean);
    duplicateTask = existing.some(
      (t) => t.userOpenid === userOpenid && isDuplicateTaskRequest(t.dedupKey, dedupKey),
    );
  }

  // 重复任务不再下载附件，直接交给 enqueueTask 回复「已在排队/处理中」
  if (!duplicateTask && (attachments.length || quotedAttachments.length)) {
    const notes = [];
    if (attachments.length) {
      notes.push(...(await buildInboundAttachmentNotes(attachments, { msgId })));
    }
    if (quotedAttachments.length) {
      notes.push(
        ...(await buildInboundAttachmentNotes(quotedAttachments, { msgId: `${msgId}:quote`, label: "引用附件" })),
      );
    }
    if (notes.length) content = `${content}${content ? "\n" : ""}${notes.join("\n")}`.trim();
  }
  pushDecision({
    ...decisionBase,
    content,
    lane: classification.lane,
    outcome: classification.lane === "task" ? (duplicateTask ? "duplicate" : "task") : "chat",
    reason: duplicateTask ? `重复任务（${classification.reason}）` : classification.reason,
  });

  const norm = {
    msgId,
    chatType,
    target,
    chatKey,
    userOpenid,
    groupOpenid,
    userName,
    userRole,
    memberRole,
    rawUserText,
    wakeReason,
    eventType,
    content,
    timestamp: d?.timestamp ? String(d.timestamp) : new Date().toISOString(),
  };
  if (classification.lane === "task") {
    norm.dedupKey = classification.dedupKey || "";
    await enqueueTask(norm, classification);
  } else {
    await dispatchImmediate(norm, classification);
  }
}

function queueSnapshot(chatKey, override = null) {
  if (override) return override;
  const activeTask = state.activeTasks?.[chatKey]?.task || null;
  const waiting = Array.isArray(state.queues?.[chatKey]) ? state.queues[chatKey].length : 0;
  return {
    active: activeTask ? 1 : 0,
    waiting,
    active_task: activeTask ? previewText(activeTask.content || "", 80) : "",
    active_user: activeTask?.userName || "",
  };
}
function buildPayload(norm, lane, contextText, queue = null) {
  const q = queueSnapshot(norm.chatKey, queue);
  return {
    connector: "qqbot",
    source: "qq",
    event_type: norm.eventType,
    chat_type: norm.chatType,
    chat_key: norm.chatKey,
    user_openid: norm.userOpenid,
    group_openid: norm.groupOpenid,
    user_name: norm.userName,
    user_role: norm.userRole || "",
    wake_reason: norm.wakeReason,
    lane,
    msg_id: norm.msgId,
    content: norm.content,
    timestamp: norm.timestamp,
    context: contextText,
    queue_state: `active=${q.active} waiting=${q.waiting} active_task=${q.active_task || ""} active_user=${q.active_user || ""}`,
  };
}

// ---------- C2C 输入状态指示（QQ 仅支持私聊） ----------
const typingStates = new Map();
const TYPING_REFRESH_MS = 50000;
const TYPING_MAX_MS = 5 * 60 * 1000;
function stopTyping(chatKey) {
  const entry = typingStates.get(chatKey);
  if (!entry) return;
  if (entry.timer) clearInterval(entry.timer);
  typingStates.delete(chatKey);
}
async function sendTypingNotify(target, msgId) {
  try {
    await qqApi(
      "POST",
      qqMessageApiPath("c2c", target),
      {
        msg_type: 6,
        input_notify: { input_type: 1, input_second: 60 },
        msg_id: msgId,
        msg_seq: crypto.randomInt(0, 65536),
      },
      { timeoutMs: 5000 },
    );
  } catch (e) {
    log("debug", `发送 C2C 输入状态失败：${e.message}`);
  }
}
function startTyping(chatType, target, msgId, chatKey) {
  if (chatType !== "c2c" || !target || !msgId) return;
  stopTyping(chatKey);
  const startedAt = Date.now();
  const tick = () => {
    if (Date.now() - startedAt > TYPING_MAX_MS) {
      stopTyping(chatKey);
      return;
    }
    void sendTypingNotify(target, msgId);
  };
  const timer = setInterval(tick, TYPING_REFRESH_MS);
  if (timer.unref) timer.unref();
  typingStates.set(chatKey, { timer, startedAt });
  tick();
}
function stopAllTyping() {
  for (const key of [...typingStates.keys()]) stopTyping(key);
}

async function dispatchImmediate(norm, classification) {
  const now = Date.now();
  const contextText = buildContextText(norm.chatKey, { speaker: norm.userName || "" });
  state.pending[norm.msgId] = {
    chat_type: norm.chatType,
    target: norm.target,
    chat_key: norm.chatKey,
    next_seq: 1,
    wake_reason: norm.wakeReason || "",
    user_openid: norm.userOpenid || "",
    user_name: norm.userName || "",
    created_at: now,
    expires_at: now + replyWindowMs,
  };
  const ctxList = state.contexts[norm.chatKey] || [];
  const ctxBefore = state.contexts[norm.chatKey] ? ctxList.slice() : null;
  ctxList.push({
    role: "user",
    text: truncate(norm.content, 1000),
    name: norm.userName || undefined,
    msgId: norm.msgId,
    ts: now,
  });
  state.contexts[norm.chatKey] = ctxList.slice(-40);
  pruneState(now);
  saveState();

  log(
    "info",
    `收到 QQ ${norm.chatType} 消息（唤醒=${norm.wakeReason}，通道=chat，${classification.reason}）：msg_id=${norm.msgId} ${norm.chatType === "c2c" ? `user_openid=${norm.userOpenid}` : `group_openid=${norm.groupOpenid} member_openid=${norm.userOpenid}`}`,
  );

  const payload = buildPayload(norm, "chat", contextText);
  startTyping(norm.chatType, norm.target, norm.msgId, norm.chatKey);
  const result = await forwardToOrca(payload);
  if (!result.ok) {
    stopTyping(norm.chatKey);
    log("error", `转发 Orca webhook 失败：${result.error}（msg_id=${norm.msgId}）`);
    return;
  }
  state.seen[norm.msgId] = Date.now();
  if (result.status === "ignored") {
    stopTyping(norm.chatKey);
    if (ctxBefore && ctxBefore.length) state.contexts[norm.chatKey] = ctxBefore;
    else delete state.contexts[norm.chatKey];
    delete state.pending[norm.msgId];
    pruneState();
    saveState();
    log("info", `Orca 过滤器忽略（chat_key=${norm.chatKey} 不在「QQ 消息」卡片允许列表）：msg_id=${norm.msgId}`);
    return;
  }
  // 只有真实唤醒（mention/keyword）才刷新续聊窗口；followup 不续期
  if (norm.chatType === "group" && isRealGroupWakeReason(norm.wakeReason)) {
    state.groupWindows[norm.groupOpenid] = Date.now();
  }
  pruneState();
  saveState();
  log("info", `已转发到 Orca：msg_id=${norm.msgId} chat_key=${norm.chatKey} 通道=chat`);
}

const TERMINAL_CALL_STATES = new Set([
  "completed",
  "failed",
  "missed",
  "cancelled",
  "refused",
  "unverifiable",
  "unavailable",
]);
const pollTimers = new Map();

function qqMessageApiPath(chatType, target) {
  return chatType === "c2c"
    ? `/v2/users/${encodeURIComponent(target)}/messages`
    : `/v2/groups/${encodeURIComponent(target)}/messages`;
}
function qqMediaFilesApiPath(chatType, target) {
  return chatType === "c2c"
    ? `/v2/users/${encodeURIComponent(target)}/files`
    : `/v2/groups/${encodeURIComponent(target)}/files`;
}
function qqMediaUploadPreparePath(chatType, target) {
  return chatType === "c2c"
    ? `/v2/users/${encodeURIComponent(target)}/upload_prepare`
    : `/v2/groups/${encodeURIComponent(target)}/upload_prepare`;
}
function qqMediaUploadPartFinishPath(chatType, target) {
  return chatType === "c2c"
    ? `/v2/users/${encodeURIComponent(target)}/upload_part_finish`
    : `/v2/groups/${encodeURIComponent(target)}/upload_part_finish`;
}

// ---------- 富媒体文件上传 / 发送（QQ Bot v2） ----------
const MEDIA_HTTP_LIMIT = 200 * 1024 * 1024; // 200MB 硬限制
const MEDIA_DIRECT_LIMIT = 5 * 1024 * 1024; // 二进制直传上限 5MB
const MEDIA_MD5_10M_BYTES = 10002432;

function md5Hex(buf) {
  return crypto.createHash("md5").update(buf).digest("hex");
}
function hashFileHex(filePath, algorithm) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash(algorithm);
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}
async function md5HeadFile(filePath, size) {
  const len = Math.min(size, MEDIA_MD5_10M_BYTES);
  const buf = Buffer.alloc(len);
  const fh = await fs.promises.open(filePath, "r");
  try {
    await fh.read(buf, 0, len, 0);
  } finally {
    await fh.close().catch(() => {});
  }
  return md5Hex(buf);
}
async function putChunkWithRetry(url, chunk) {
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: chunk,
        signal: AbortSignal.timeout(120000),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status}${text ? `：${text.slice(0, 120)}` : ""}`);
      }
      return;
    } catch (e) {
      lastError = e;
      if (attempt < 3) await sleep(attempt * 800);
    }
  }
  throw lastError || new Error("分片上传失败");
}

function expandHomePath(input) {
  const s = String(input || "").trim();
  if (!s) return "";
  if (s === "~") return os.homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) return path.join(os.homedir(), s.slice(2));
  return s;
}
function resolveSendAllowedRoots() {
  const roots = [INBOUND_ATTACHMENTS_DIR];
  for (const line of String(cfg.sendFileExtraRoots || "").split(/[\r\n]+/)) {
    const expanded = expandHomePath(line);
    if (expanded) roots.push(path.resolve(expanded));
  }
  return [...new Set(roots)];
}
function realishPath(inputPath) {
  try {
    return fs.realpathSync(inputPath);
  } catch {
    const abs = path.resolve(inputPath);
    const root = path.parse(abs).root;
    const parts = abs.slice(root.length).split(path.sep).filter(Boolean);
    for (let i = parts.length; i > 0; i--) {
      const prefix = path.join(root, ...parts.slice(0, i));
      try {
        return path.join(fs.realpathSync(prefix), ...parts.slice(i));
      } catch {
        continue;
      }
    }
    return abs;
  }
}
function isSendPathAllowed(absPath) {
  if (!cfg.sendFileRestrictPaths) return true;
  const target = realishPath(absPath);
  for (const root of resolveSendAllowedRoots()) {
    let realRoot;
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      continue;
    }
    const rel = path.relative(realRoot, target);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) return true;
  }
  return false;
}

async function uploadQQMediaFile(chatType, target, file) {
  const abs = path.resolve(String(file?.path || ""));
  let stat;
  try {
    stat = await fs.promises.stat(abs);
  } catch {
    throw new Error(`文件不存在或无法读取：${abs}`);
  }
  if (!stat.isFile()) throw new Error(`不是文件：${abs}`);
  if (!stat.size) throw new Error(`文件为空：${abs}`);
  if (!isSendPathAllowed(abs)) {
    throw new Error(`文件路径不在允许发送的目录范围内（可在高级设置添加额外允许目录）：${abs}`);
  }
  if (stat.size > MEDIA_HTTP_LIMIT) throw new Error(`文件超过 QQ 200MB 上限：${path.basename(abs)}`);
  const fileName = String(file?.name || path.basename(abs)).trim() || path.basename(abs);
  const fileType = classifyOutboundFileType(fileName, stat.size);

  // ≤5MB：二进制直传（file_data 传 base64）
  if (stat.size <= MEDIA_DIRECT_LIMIT) {
    const buf = await fs.promises.readFile(abs);
    const data = await qqApi(
      "POST",
      qqMediaFilesApiPath(chatType, target),
      {
        file_type: fileType,
        file_name: fileName,
        file_data: buf.toString("base64"),
        srv_send_msg: false,
      },
      { timeoutMs: 120000 },
    );
    const fileInfo = String(data?.file_info || "");
    if (!fileInfo) throw new Error(`上传文件失败：响应缺少 file_info（${fileName}）`);
    log("info", `已上传文件到 QQ（直传 ${stat.size} 字节）：${fileName}`);
    return { fileInfo, fileName, size: stat.size };
  }

  // >5MB：分片上传（upload_prepare -> 分片 PUT -> upload_part_finish -> 合并）
  const [fullMd5, fullSha1, headMd5] = await Promise.all([
    hashFileHex(abs, "md5"),
    hashFileHex(abs, "sha1"),
    md5HeadFile(abs, stat.size),
  ]);
  const prep = await qqApi(
    "POST",
    qqMediaUploadPreparePath(chatType, target),
    {
      file_type: fileType,
      file_size: String(stat.size),
      file_name: fileName,
      md5: fullMd5,
      sha1: fullSha1,
      md5_10m: headMd5,
    },
    { timeoutMs: 60000 },
  );
  const uploadId = String(prep?.upload_id || "");
  const parts = Array.isArray(prep?.parts) ? prep.parts.filter(Boolean) : [];
  if (!uploadId || !parts.length) throw new Error(`预上传失败：响应缺少 upload_id/parts（${fileName}）`);
  parts.sort((a, b) => Number(a.index) - Number(b.index));
  const defaultBlock = Number(prep.block_size) || 0;
  let offset = 0;
  const fh = await fs.promises.open(abs, "r");
  try {
    for (const part of parts) {
      const partIndex = Number(part.index);
      const partSize = Number(part.block_size) || defaultBlock || stat.size - offset;
      const len = Math.max(0, Math.min(partSize, stat.size - offset));
      if (!len) continue;
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, offset);
      const chunk = bytesRead === len ? buf : buf.subarray(0, bytesRead);
      await putChunkWithRetry(String(part.presigned_url || ""), chunk);
      await qqApi(
        "POST",
        qqMediaUploadPartFinishPath(chatType, target),
        {
          upload_id: uploadId,
          part_index: partIndex,
          block_size: String(chunk.length),
          md5: md5Hex(chunk),
        },
        { timeoutMs: 60000 },
      );
      offset += chunk.length;
    }
  } finally {
    await fh.close().catch(() => {});
  }
  const merged = await qqApi(
    "POST",
    qqMediaFilesApiPath(chatType, target),
    {
      file_type: fileType,
      file_name: fileName,
      upload_id: uploadId,
      srv_send_msg: false,
    },
    { timeoutMs: 120000 },
  );
  const fileInfo = String(merged?.file_info || "");
  if (!fileInfo) throw new Error(`合并分片失败：响应缺少 file_info（${fileName}）`);
  log("info", `已上传文件到 QQ（分片 ${stat.size} 字节）：${fileName}`);
  return { fileInfo, fileName, size: stat.size };
}

// 记录机器人发出消息的 ref_idx / id，用于识别用户「引用机器人消息」
function recordBotRef(chatType, target, data) {
  const ref = String(data?.ext_info?.ref_idx || data?.ref_idx || "").trim();
  const id = String(data?.id || "").trim();
  if (!ref && !id) return;
  const chatKey = chatType === "c2c" ? `c2c:${target}` : `group:${target}`;
  if (!state.botRefs || typeof state.botRefs !== "object" || Array.isArray(state.botRefs)) {
    state.botRefs = {};
  }
  const list = Array.isArray(state.botRefs[chatKey]) ? state.botRefs[chatKey] : [];
  if (ref) list.push(ref);
  if (id) list.push(id);
  state.botRefs[chatKey] = [...new Set(list)].slice(-200);
  saveState();
}

function isQQDuplicateMsgSeqError(err) {
  const msg = String(err?.message || err || "");
  return /40054005|消息被去重|duplicate.*msg.?seq/i.test(msg);
}
async function sendQQMediaPassive(chatType, target, msgId, seq, fileInfo) {
  try {
    const data = await qqApi(
      "POST",
      qqMessageApiPath(chatType, target),
      {
        msg_type: 7,
        media: { file_info: fileInfo },
        msg_id: msgId,
        msg_seq: seq,
      },
      { timeoutMs: 120000 },
    );
    recordBotRef(chatType, target, data);
    return data;
  } catch (e) {
    if (isQQDuplicateMsgSeqError(e)) {
      log("warn", `QQ 被动媒体回复命中 msg_id+msg_seq 去重（可能已发送过），跳过重复发送：msg_id=${msgId} msg_seq=${seq}`);
      return { id: "", duplicate: true };
    }
    throw e;
  }
}
// ---------- 群成员昵称映射 / 群聊回复称呼 ----------
let groupNicknameCache = { raw: null, map: new Map() };
function getGroupNicknameMap() {
  const raw = String(cfg.groupMemberNicknames || "");
  if (groupNicknameCache.raw === raw) return groupNicknameCache.map;
  const map = new Map();
  for (const entry of parseWhitelistEntries(raw)) {
    if (!entry.message && entry.openid && entry.nickname) map.set(entry.openid, entry.nickname);
  }
  groupNicknameCache = { raw, map };
  return map;
}
function effectiveGroupNickname(openid, fallback = "") {
  const id = String(openid || "").trim();
  const mapped = getGroupNicknameMap().get(id);
  if (mapped) return mapped;
  // 其次使用白名单成员资料中的昵称（panel 成员列表改名/配对码认领时记录）
  loadPairingChallenges();
  const profileName = pairingFileCache.profiles?.[id]?.nickname;
  if (profileName) return profileName;
  return String(fallback || "");
}
function groupReplyMentionMode() {
  const mode = String(cfg.groupReplyMentionMode || "mention").trim().toLowerCase();
  return ["mention", "nickname", "none"].includes(mode) ? mode : "mention";
}
function buildReplyPrefix(chatType, opts = {}, { plain = false } = {}) {
  if (chatType !== "group" || opts.includeMention === false) return "";
  const mode = groupReplyMentionMode();
  if (mode === "none") return "";
  const name = String(opts.userName || "").replace(/[<>]/g, "").trim().slice(0, 30);
  if (mode === "nickname") return name ? `@${name} ` : "";
  // mention 模式：Markdown 用 QQ 原生 @；纯文本兜底用 @昵称
  if (!plain && opts.mentionOpenid) return `<qqbot-at-user id="${opts.mentionOpenid}" /> `;
  return name ? `@${name} ` : "";
}
function logOutboundText(kind, chatType, target, msgId, seq, msgType, content, extra = "") {
  const mode = msgType === 2 ? "Markdown" : "纯文本";
  const anchor = msgId ? ` msg_id=${msgId} msg_seq=${seq}` : "";
  log(
    "info",
    `发送文本消息：方式=${kind} chat=${chatType} target=${target}${anchor} 最终msg_type=${msgType}（${mode}）长度=${content.length}${extra ? ` ${extra}` : ""}`,
  );
}
async function sendQQPassive(chatType, target, msgId, seq, content, opts = {}) {
  const markdownPrefix = buildReplyPrefix(chatType, opts, { plain: false });
  const markdownContent = markdownPrefix ? `${markdownPrefix}${content}` : content;
  const keyboard = opts.keyboard && typeof opts.keyboard === "object" ? opts.keyboard : null;
  try {
    const body = {
      msg_type: 2,
      markdown: { content: markdownContent },
      msg_id: msgId,
      msg_seq: seq,
    };
    if (keyboard) body.keyboard = keyboard;
    const data = await qqApi("POST", qqMessageApiPath(chatType, target), body);
    recordBotRef(chatType, target, data);
    logOutboundText("被动", chatType, target, msgId, seq, 2, markdownContent, keyboard ? "keyboard=1" : "");
    return data;
  } catch (e) {
    if (isQQDuplicateMsgSeqError(e)) {
      // 同一 msg_id+msg_seq 已被 QQ 判定重复：说明这条回复很可能已经发送成功（例如写状态前进程重启/Orca 重试），
      // 此时再降级纯文本或主动消息会产生重复回复，直接视为已发送。
      log(
        "warn",
        `QQ 被动回复命中 msg_id+msg_seq 去重（可能已发送过），跳过重复发送：msg_id=${msgId} msg_seq=${seq}`,
      );
      return { id: "", duplicate: true };
    }
    if (keyboard) {
      // 带按钮的消息不能降级为纯文本，否则按钮会静默丢失（确认流程 fail-closed）
      log("error", `带内联按钮的 Markdown 消息发送失败：${e.message}`);
      throw e;
    }
    log("warn", `Markdown 消息发送失败，改用纯文本：${e.message}`);
    const plainPrefix = buildReplyPrefix(chatType, opts, { plain: true });
    const plainContent = plainPrefix + content;
    try {
      const data = await qqApi("POST", qqMessageApiPath(chatType, target), {
        msg_type: 0,
        content: plainContent,
        msg_id: msgId,
        msg_seq: seq,
      });
      recordBotRef(chatType, target, data);
      logOutboundText("被动（降级纯文本）", chatType, target, msgId, seq, 0, plainContent);
      return data;
    } catch (plainErr) {
      if (isQQDuplicateMsgSeqError(plainErr)) {
        log(
          "warn",
          `QQ 被动纯文本回复命中 msg_id+msg_seq 去重（可能已发送过），跳过重复发送：msg_id=${msgId} msg_seq=${seq}`,
        );
        return { id: "", duplicate: true };
      }
      throw plainErr;
    }
  }
}
async function sendQQActive(chatType, target, content, opts = {}) {
  const markdownPrefix = buildReplyPrefix(chatType, opts, { plain: false });
  const markdownContent = markdownPrefix ? `${markdownPrefix}${content}` : content;
  const keyboard = opts.keyboard && typeof opts.keyboard === "object" ? opts.keyboard : null;
  try {
    const body = {
      msg_type: 2,
      markdown: { content: markdownContent },
    };
    if (keyboard) body.keyboard = keyboard;
    const data = await qqApi("POST", qqMessageApiPath(chatType, target), body);
    recordBotRef(chatType, target, data);
    logOutboundText("主动", chatType, target, "", "", 2, markdownContent, keyboard ? "keyboard=1" : "");
    return data;
  } catch (e) {
    if (isQQDuplicateMsgSeqError(e)) {
      log("warn", `QQ 主动回复命中去重（可能已发送过），跳过重复发送：chat=${chatType} target=${target}`);
      return { id: "", duplicate: true };
    }
    if (keyboard) {
      log("error", `带内联按钮的 Markdown 主动消息发送失败：${e.message}`);
      throw e;
    }
    log("warn", `Markdown 主动消息发送失败，改用纯文本：${e.message}`);
    const plainPrefix = buildReplyPrefix(chatType, opts, { plain: true });
    const plainContent = plainPrefix + content;
    try {
      const data = await qqApi("POST", qqMessageApiPath(chatType, target), { msg_type: 0, content: plainContent });
      recordBotRef(chatType, target, data);
      logOutboundText("主动（降级纯文本）", chatType, target, "", "", 0, plainContent);
      return data;
    } catch (plainErr) {
      if (isQQDuplicateMsgSeqError(plainErr)) {
        log("warn", `QQ 主动纯文本回复命中去重（可能已发送过），跳过重复发送：chat=${chatType} target=${target}`);
        return { id: "", duplicate: true };
      }
      throw plainErr;
    }
  }
}
async function sendQQMediaActive(chatType, target, fileInfo) {
  const data = await qqApi(
    "POST",
    qqMessageApiPath(chatType, target),
    {
      msg_type: 7,
      media: { file_info: fileInfo },
    },
    { timeoutMs: 120000 },
  );
  recordBotRef(chatType, target, data);
  return data;
}
async function sendCommandReply(chatType, target, msgId, content, opts = {}) {
  const maxLen = Math.max(100, Number(cfg.maxReplyChars) || 4000);
  const maxParts = Math.min(chatType === "c2c" ? 4 : 5, Math.max(1, Number(cfg.maxRepliesPerMessage) || 5));
  const parts = splitReply(content, maxLen).slice(0, maxParts);
  if (!parts.length) return;
  try {
    for (let i = 0; i < parts.length; i++) {
      await sendQQPassive(chatType, target, msgId, i + 1, parts[i], { ...opts, includeMention: i === 0 });
    }
    log("info", `已回复指令：${parts[0].slice(0, 50)}`);
  } catch (e) {
    log("error", `回复指令失败：${e.message}`);
  }
}
function getOrcaHookId() {
  const m = /\/hooks\/(wh_[A-Za-z0-9]+)\//.exec(cfg.orcaWebhookUrl || "");
  return m ? m[1] : "";
}
function getWebhookCallStates() {
  return new Promise((resolve, reject) => {
    const hookId = getOrcaHookId();
    if (!hookId) return reject(new Error("无法从 orcaWebhookUrl 解析 hook id"));
    execFile(
      cfg.orcaCliPath || "orca",
      ["webhooks", "calls", "--hook", hookId, "--json"],
      { timeout: 10000, maxBuffer: 2 * 1024 * 1024, encoding: "utf8", windowsHide: true },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`${err.message}${stderr ? `：${String(stderr).slice(0, 120)}` : ""}`));
        try {
          const data = JSON.parse(stdout);
          if (!data?.ok) throw new Error(data?.error?.message || "orca webhooks calls 失败");
          const calls = data?.result?.calls || [];
          const map = new Map();
          for (const c of calls) {
            if (c?.callId) map.set(c.callId, { state: c.state || "", runId: c.runId || "" });
          }
          resolve(map);
        } catch (e) {
          reject(e);
        }
      },
    );
  });
}

// 请求 Orca 取消一次自动化运行（仅标记该 run 结束；agent 若仍在工作由连接器拦截其后续回复）
function cancelOrcaRun(runId) {
  return new Promise((resolve) => {
    if (!runId) return resolve({ ok: false, skipped: true, error: "缺少 runId" });
    if (!cfg.orcaAutomationId) return resolve({ ok: false, skipped: true, error: "缺少 automationId" });
    execFile(
      cfg.orcaCliPath || "orca",
      ["automations", "cancel-run", cfg.orcaAutomationId, "--run", runId, "--json"],
      { timeout: 15000, maxBuffer: 2 * 1024 * 1024, encoding: "utf8", windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          return resolve({
            ok: false,
            error: `${err.message}${stderr ? `：${String(stderr).slice(0, 200)}` : ""}`,
          });
        }
        try {
          const data = JSON.parse(stdout);
          if (!data?.ok) return resolve({ ok: false, error: data?.error?.message || "cancel-run 失败" });
          resolve({ ok: true, data });
        } catch {
          resolve({ ok: false, error: "cancel-run 输出不是 JSON" });
        }
      },
    );
  });
}

// ---------- 任务队列快照（供插件面板「任务队列」页签展示） ----------
const RUNNING_CALL_STATES = new Set(["running", "in_progress", "executing", "started"]);
const ACTIVE_CLASSIFY_TTL_MS = 800;
let activeClassifyCache = { at: 0, promise: null };
function shortId(id, head = 4, tail = 4) {
  const s = String(id || "");
  if (!s) return "";
  if (s.length <= head + tail + 1) return s;
  return `${s.slice(0, head)}…${s.slice(-tail)}`;
}
function chatIdFromKey(chatKey) {
  return String(chatKey || "").replace(/^(?:c2c|group):/, "");
}
function getWebhookCallStatesCached() {
  const now = Date.now();
  if (activeClassifyCache.promise && now - activeClassifyCache.at < ACTIVE_CLASSIFY_TTL_MS) {
    return activeClassifyCache.promise;
  }
  activeClassifyCache = { at: now, promise: getWebhookCallStates() };
  return activeClassifyCache.promise;
}
function taskBaseView(task, chatKey, now) {
  const ct = task?.chatType === "c2c" ? "c2c" : "group";
  const target = task?.target || chatIdFromKey(chatKey);
  return {
    msgId: task?.msgId || "",
    chatKey,
    chatType: ct,
    chatLabel: ct === "c2c" ? "私聊" : "群聊",
    chatIdShort: shortId(target),
    userName: task?.userName || "",
    userOpenidShort: shortId(task?.userOpenid || ""),
    content: truncate(task?.content || "", 300),
    wakeReason: task?.wakeReason || "",
    enqueuedAt: task?.enqueuedAt || 0,
    waitedMs: Math.max(0, now - (task?.enqueuedAt || now)),
  };
}
async function buildTasksSnapshot() {
  const now = Date.now();
  const timeoutMs = Math.max(1, Number(cfg.taskTimeoutMinutes) || 15) * 60 * 1000;
  const activeEntries = Object.entries(state.activeTasks || {}).filter(([, a]) => a && a.task);
  let callStates = new Map();
  if (activeEntries.some(([, a]) => a.callId)) {
    try {
      callStates = await getWebhookCallStatesCached();
    } catch {
      /* Orca 状态暂时取不到时按等待中展示 */
    }
  }
  const running = [];
  const waiting = [];
  for (const [chatKey, active] of activeEntries) {
    const task = active.task || {};
    const callInfo = callStates.get(active.callId);
    const callState = String(callInfo?.state || active.callState || "").toLowerCase();
    const fallbackState = String(active.status || "").toLowerCase();
    const category = RUNNING_CALL_STATES.has(callState || fallbackState) ? "running" : "waiting";
    const startedAt = active.startedAt || task.enqueuedAt || now;
    const view = {
      ...taskBaseView(task, chatKey, now),
      state: category,
      startedAt,
      runMs: Math.max(0, now - startedAt),
      timeoutAt: startedAt + timeoutMs,
      remainingMs: Math.max(0, startedAt + timeoutMs - now),
      callId: active.callId || "",
      orcaState: callState || fallbackState || "queued",
    };
    (category === "running" ? running : waiting).push(view);
  }
  running.sort((a, b) => a.startedAt - b.startedAt);
  waiting.sort((a, b) => a.startedAt - b.startedAt);

  const pending = [];
  for (const [chatKey, list] of Object.entries(state.queues || {})) {
    if (!Array.isArray(list) || !list.length) continue;
    const hasActive = Boolean(state.activeTasks?.[chatKey]);
    list.forEach((task, i) => {
      if (!task) return;
      pending.push({
        ...taskBaseView(task, chatKey, now),
        state: "pending",
        position: i + 1,
        ahead: (hasActive ? 1 : 0) + i,
        startedAt: 0,
        timeoutAt: 0,
        remainingMs: 0,
        callId: "",
        orcaState: "",
      });
    });
  }
  pending.sort((a, b) => (a.enqueuedAt || 0) - (b.enqueuedAt || 0));

  const recent = (Array.isArray(state.recentTasks) ? state.recentTasks : []).slice(0, 20).map((r) => {
    const ct = r.chatType === "c2c" ? "c2c" : "group";
    const target = r.target || chatIdFromKey(r.chatKey);
    return {
      msgId: r.msgId || "",
      chatKey: r.chatKey || "",
      chatType: ct,
      chatLabel: ct === "c2c" ? "私聊" : "群聊",
      chatIdShort: shortId(target),
      userName: r.userName || "",
      content: truncate(r.content || "", 300),
      status: r.status || "",
      enqueuedAt: r.enqueuedAt || 0,
      startedAt: r.startedAt || 0,
      finishedAt: r.finishedAt || 0,
    };
  });

  return {
    generatedAt: now,
    timeoutMinutes: Math.round(timeoutMs / 60000),
    counts: {
      running: running.length,
      waiting: waiting.length,
      pending: pending.length,
      total: running.length + waiting.length + pending.length,
    },
    tasks: { running, waiting, pending },
    recent,
  };
}
function previewText(text, max = 28) {
  return truncate(String(text || "").replace(/\s+/g, " ").trim(), max);
}
function formatDurationShort(ms) {
  let s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  const h = Math.floor(m / 60);
  return `${h} 小时 ${m % 60} 分`;
}
function formatRelativeTime(ts) {
  const n = Number(ts) || 0;
  if (!n) return "刚刚";
  const diff = Math.max(0, Date.now() - n);
  if (diff < 60 * 1000) return "刚刚";
  if (diff < 3600 * 1000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 24 * 3600 * 1000) return `${Math.floor(diff / 3600000)} 小时前`;
  return `${Math.floor(diff / 86400000)} 天前`;
}
function getCancelTriggerLabel() {
  const cmd = getEnabledLocalCommands().find((c) => c.action === "cancel");
  if (!cmd) return "取消排队";
  const triggers = String(cmd.trigger || "")
    .split(/[,，、]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return triggers[0] || "取消排队";
}
function formatQueueStatus(chatKey) {
  const active = state.activeTasks[chatKey];
  const waiting = Array.isArray(state.queues[chatKey]) ? state.queues[chatKey] : [];
  if (!active && !waiting.length) return pickPhrase("queue_empty");
  const lines = [pickPhrase("queue_title")];
  let pos = 1;
  if (active?.task) {
    lines.push(`进行中：${pos}. ${active.task.userName || "群友"}：${previewText(active.task.content)}`);
    pos += 1;
  }
  const shown = waiting.slice(0, 10);
  shown.forEach((task, i) => {
    const ahead = (active ? 1 : 0) + i;
    lines.push(`排队中：${pos + i}. ${task.userName || "群友"}：${previewText(task.content)}（前面还有 ${ahead} 条）`);
  });
  if (waiting.length > shown.length) lines.push(`…还有 ${waiting.length - shown.length} 条排在后面`);
  if (waiting.length) {
    const trig = getCancelTriggerLabel();
    lines.push(`想取消自己的排队任务，发「${trig}」或「${trig} 序号」就行～`);
  }
  return lines.join("\n");
}
async function formatTaskProgress(chatKey) {
  const snap = await buildTasksSnapshot();
  const running = snap.tasks.running.filter((t) => t.chatKey === chatKey);
  const waiting = snap.tasks.waiting.filter((t) => t.chatKey === chatKey);
  const pending = snap.tasks.pending.filter((t) => t.chatKey === chatKey);
  const recent = snap.recent.filter((r) => r.chatKey === chatKey).slice(0, 3);
  if (!running.length && !waiting.length && !pending.length && !recent.length) return pickPhrase("progress_empty");
  const lines = [pickPhrase("progress_title")];
  let pos = 1;
  for (const task of running) {
    lines.push(
      `执行中：${pos++}. ${task.userName || "群友"}：${previewText(task.content, 24)}（已执行 ${formatDurationShort(task.runMs)}，剩余 ${formatDurationShort(task.remainingMs)}）`,
    );
  }
  for (const task of waiting) {
    lines.push(
      `等待中：${pos++}. ${task.userName || "群友"}：${previewText(task.content, 24)}（已交给 Orca ${formatDurationShort(task.runMs)}）`,
    );
  }
  for (const task of pending) {
    lines.push(
      `排队中：${pos++}. ${task.userName || "群友"}：${previewText(task.content, 24)}（${task.ahead > 0 ? `前面还有 ${task.ahead} 条` : "马上轮到"}）`,
    );
  }
  if (recent.length) {
    const statusText = {
      completed: "已完成",
      failed: "失败",
      timeout: "超时",
      ignored: "已忽略",
      cancelled: "已取消",
      missed: "未响应",
      refused: "被拒绝",
      unverifiable: "未确认",
      unavailable: "不可用",
    };
    lines.push("最近完成：");
    for (const record of recent) {
      lines.push(
        `- ${statusText[record.status] || record.status || "已结束"}｜${record.userName || "群友"}：${previewText(record.content, 20)}（${formatRelativeTime(record.finishedAt)}）`,
      );
    }
  }
  return lines.join("\n");
}
function formatHelpText(userRole = "") {
  const lines = [pickPhrase("help_title")];
  const commands = getEnabledLocalCommands().filter(
    (cmd) => cmd.permission !== "admin" || isAdminRole(userRole),
  );
  if (!commands.length) {
    lines.push("（现在没有可用的固定指令）");
  } else {
    for (const cmd of commands) {
      const triggers = String(cmd.trigger || "")
        .split(/[,，、]/)
        .map((s) => s.trim())
        .filter(Boolean);
      let label = triggers.join(" / ");
      if (cmd.action === "cancel") label += " [序号]";
      if (cmd.permission === "admin") label += "（仅管理员）";
      const desc = String(cmd.description || "").trim();
      lines.push(`· ${label}${desc ? `：${desc}` : ""}`);
    }
  }
  lines.push(pickPhrase("help_footer"));
  return lines.join("\n");
}
async function cancelActiveTask({ chatType, target, chatKey, msgId, userOpenid, userName }, active) {
  const mentionOpts = { mentionOpenid: userOpenid, userName: userName || "" };
  const task = active?.task || {};
  let runId = String(active?.runId || "");
  if (!runId && active?.callId) {
    try {
      const states = await getWebhookCallStates();
      runId = String(states.get(active.callId)?.runId || "");
    } catch (e) {
      log("warn", `查询 Orca runId 失败：${e.message}`);
    }
  }
  if (runId) {
    const result = await cancelOrcaRun(runId);
    if (result.ok) {
      log("info", `已请求 Orca cancel-run：run=${runId} msg_id=${task.msgId}`);
    } else {
      log("warn", `Orca cancel-run 失败（仍本地取消）：${result.error}`);
    }
  } else if (active?.callId) {
    log("warn", `未找到 Orca runId，仅本地取消任务：msg_id=${task.msgId} callId=${active.callId}`);
  }
  if (task.msgId) state.cancelled[task.msgId] = Date.now();
  pruneState();
  saveState();
  await sendCommandReply(chatType, target, msgId, pickPhrase("cancel_active_success"), mentionOpts);
  await finishTask(chatKey, "cancelled");
}

async function handleLocalCommand(match, info) {
  const { chatType, target, chatKey, msgId, userOpenid, userName } = info;
  const userRole = info.userRole || resolveUserRole(chatType, null, userOpenid);
  const memberRole = info.memberRole || "";
  const mentionOpts = { mentionOpenid: userOpenid, userName: userName || "" };
  if (match.action === "queue") {
    await sendCommandReply(chatType, target, msgId, formatQueueStatus(chatKey), mentionOpts);
    return;
  }
  if (match.action === "progress") {
    await sendCommandReply(chatType, target, msgId, await formatTaskProgress(chatKey), mentionOpts);
    return;
  }
  if (match.action === "help") {
    await sendCommandReply(chatType, target, msgId, formatHelpText(userRole), mentionOpts);
    return;
  }
  if (match.action === "reset") {
    state.contexts[chatKey] = [];
    pruneState();
    saveState();
    log("info", `重置对话：清空当前会话上下文 chat_key=${chatKey}`);
    await sendCommandReply(
      chatType,
      target,
      msgId,
      pickPhrase("reset_success", { user: userName || "朋友" }),
      mentionOpts,
    );
    return;
  }
  if (match.action === "ping") {
    const now = Date.now();
    const receivedAt = Number(info.receivedAt) || now;
    const pluginProcess = Math.max(0, now - receivedAt);
    const eventTime = info.eventTimestamp ? new Date(info.eventTimestamp).getTime() : NaN;
    const lines = ["🏓 pong！"];
    if (Number.isFinite(eventTime)) {
      const total = Math.max(0, now - eventTime);
      const network = Math.max(0, receivedAt - eventTime);
      lines.push(`⏱ 延迟: ${total}ms`);
      lines.push(`  ├ 网络传输: ${network}ms`);
      lines.push(`  └ 插件处理: ${pluginProcess}ms`);
    } else {
      lines.push(`⏱ 本地处理: ${pluginProcess}ms`);
    }
    lines.push(`QQ 网关：${wsConnected ? "已连接" : "未连接"}`);
    await sendCommandReply(chatType, target, msgId, lines.join("\n"), mentionOpts);
    return;
  }
  if (match.action === "version") {
    await sendCommandReply(chatType, target, msgId, `Xhai QQBot v${PLUGIN_VERSION || "unknown"}`, mentionOpts);
    return;
  }
  if (match.action === "status") {
    const active = state.activeTasks[chatKey];
    const waiting = Array.isArray(state.queues[chatKey]) ? state.queues[chatKey].length : 0;
    const ctxList = Array.isArray(state.contexts[chatKey]) ? state.contexts[chatKey] : [];
    const contextCount = ctxList.length;
    const lastActivityTs = ctxList.reduce((max, m) => Math.max(max, Number(m?.ts) || 0), 0);
    const groupId = chatType === "group" ? target : "";
    const keywords = effectiveWakeKeywords(chatType, groupId);
    const winMinutes = effectiveWakeWindowMinutes(chatType, groupId);
    await sendCommandReply(
      chatType,
      target,
      msgId,
      [
        "📊 会话状态",
        `会话：${chatType === "c2c" ? "私聊" : "群聊"}（${shortId(target)}）`,
        `进行中任务：${active?.task ? 1 : 0} 条 / 排队：${waiting} 条`,
        `上下文消息：${contextCount} 条${lastActivityTs ? `（最近活动 ${formatRelativeTime(lastActivityTs)}）` : ""}`,
        `唤醒词：${keywords.length ? keywords.join("、") : "无"}`,
        `续聊窗口：${winMinutes} 分钟`,
        `访问模式：私聊 ${runtimeCfg.c2cAccessMode} / 群 ${runtimeCfg.groupAccessMode}`,
        `固定指令权限：${runtimeCfg.commandAccessMode}${runtimeCfg.commandAccessMode === "allowlist" ? `（${(runtimeCfg.commandOpenids || []).length} 人）` : ""}`,
        `消息处理：${runtimeCfg.messageHandlingMode === "interrupt" ? "插话（打断当前任务）" : "排队"}`,
        `QQ 网关：${wsConnected ? "已连接" : "未连接"}`,
      ].join("\n"),
      mentionOpts,
    );
    return;
  }
  if (match.action === "me") {
    const lines = [`你的 openid：${userOpenid || "—"}`];
    if (chatType === "group") lines.push(`群 group_openid：${target}`);
    if (userName) lines.push(`昵称：${userName}`);
    await sendCommandReply(chatType, target, msgId, lines.join("\n"), mentionOpts);
    return;
  }
  if (match.action === "text") {
    const variants = Array.isArray(match.command?.replies) ? match.command.replies.filter(Boolean) : [];
    if (!variants.length) {
      log("warn", `固定指令没有可用回复：trigger=${match.command?.trigger || ""}`);
      return;
    }
    const picked = variants[Math.floor(Math.random() * variants.length)];
    const rendered = applyTemplateVars(picked, { user: userName || "朋友", bot: botUsername || "机器人" });
    await sendCommandReply(chatType, target, msgId, rendered, mentionOpts);
    log("info", `已回复固定指令（随机文案）：${previewText(rendered, 30)}`);
    return;
  }
  if (match.action === "retry") {
    const retryable = new Set(["failed", "timeout", "missed", "refused", "unverifiable", "unavailable"]);
    const recent = Array.isArray(state.recentTasks) ? state.recentTasks : [];
    const failed = recent.find(
      (r) =>
        r &&
        !r.retried &&
        r.chatKey === chatKey &&
        r.userOpenid === userOpenid &&
        retryable.has(String(r.status || "")) &&
        String(r.retryContent || "").trim(),
    );
    if (!failed) {
      await sendCommandReply(chatType, target, msgId, pickPhrase("retry_none"), mentionOpts);
      return;
    }
    const retryContent = String(failed.retryContent || "").trim();
    const retryRawText = String(failed.rawUserText || retryContent).trim();
    if (isMemoryChangeDenied(chatType, userRole) && isMemoryRuleRequest(retryRawText)) {
      failed.retried = true;
      pushDecision({
        msgId,
        chatType,
        chatKey,
        userName,
        userOpenid,
        userRole,
        content: retryContent,
        eventType: chatType === "c2c" ? "C2C_MESSAGE_CREATE" : "GROUP_MESSAGE_CREATE",
        wakeReason: "retry",
        outcome: "ignored",
        reason: "重试请求涉及记忆/规则修改，当前权限不允许",
      });
      await sendCommandReply(
        chatType,
        target,
        msgId,
        pickPhrase(chatType === "c2c" ? "memory_denied_c2c" : "memory_denied", {
          owner: cfg.ownerTitle || "主人",
          user: userName || "朋友",
        }),
        mentionOpts,
      );
      return;
    }
    failed.retried = true;
    log("info", `重试失败任务：原 msg_id=${failed.msgId}（${failed.status}）→ 新 msg_id=${msgId}`);
    await enqueueTask(
      {
        msgId,
        chatType,
        target,
        chatKey,
        userOpenid,
        groupOpenid: chatType === "group" ? target : "",
        userName,
        userRole,
        memberRole,
        rawUserText: retryRawText,
        wakeReason: "retry",
        eventType: chatType === "c2c" ? "C2C_MESSAGE_CREATE" : "GROUP_AT_MESSAGE_CREATE",
        content: retryContent,
        timestamp: new Date().toISOString(),
      },
      { lane: "task", reason: `retry:${failed.status}` },
    );
    return;
  }
  if (match.action === "cancel") {
    const waiting = Array.isArray(state.queues[chatKey]) ? state.queues[chatKey] : [];
    const active = state.activeTasks[chatKey];
    const offset = active ? 1 : 0;
    const cancelQueuedAt = async (idx) => {
      const [removed] = waiting.splice(idx, 1);
      if (waiting.length) state.queues[chatKey] = waiting;
      else delete state.queues[chatKey];
      removeContextEntry(chatKey, removed.msgId);
      delete state.pending[removed.msgId];
      recordRecent(removed, "cancelled");
      pruneState();
      saveState();
      log("info", `已取消排队任务：msg_id=${removed.msgId} chat_key=${chatKey}`);
      await sendCommandReply(chatType, target, msgId, pickPhrase("cancel_success"), mentionOpts);
    };
    const canManageOthers = isAdminRole(userRole);
    const cancelActive = async () => {
      if (active?.task?.userOpenid !== userOpenid && !canManageOthers) {
        await sendCommandReply(chatType, target, msgId, pickPhrase("cancel_not_mine"), mentionOpts);
        return;
      }
      await cancelActiveTask({ chatType, target, chatKey, msgId, userOpenid, userName }, active);
    };
    if (match.index === null) {
      let idx = -1;
      for (let i = waiting.length - 1; i >= 0; i--) {
        if (waiting[i].userOpenid === userOpenid) {
          idx = i;
          break;
        }
      }
      if (idx < 0) {
        if (active && (active.task?.userOpenid === userOpenid || canManageOthers)) {
          await cancelActive();
          return;
        }
        if (canManageOthers && waiting.length) {
          await cancelQueuedAt(waiting.length - 1);
          return;
        }
        await sendCommandReply(chatType, target, msgId, pickPhrase("cancel_none"), mentionOpts);
        return;
      }
      await cancelQueuedAt(idx);
      return;
    }
    const pos = match.index;
    if (pos <= 0 || pos > offset + waiting.length) {
      await sendCommandReply(chatType, target, msgId, pickPhrase("cancel_out_of_range", { pos }), mentionOpts);
      return;
    }
    if (active && pos === 1) {
      await cancelActive();
      return;
    }
    const idx = pos - offset - 1;
    if (idx < 0 || idx >= waiting.length) {
      await sendCommandReply(chatType, target, msgId, pickPhrase("cancel_out_of_range", { pos }), mentionOpts);
      return;
    }
    if (waiting[idx].userOpenid !== userOpenid && !canManageOthers) {
      await sendCommandReply(chatType, target, msgId, pickPhrase("cancel_not_mine"), mentionOpts);
      return;
    }
    await cancelQueuedAt(idx);
  }
}

async function interruptActiveTask(chatKey) {
  const active = state.activeTasks[chatKey];
  if (!active) return true;
  const task = active?.task || {};
  let runId = String(active.runId || "");
  if (!runId && active.callId) {
    try {
      const states = await getWebhookCallStates();
      runId = String(states.get(active.callId)?.runId || "");
    } catch (e) {
      log("warn", `插话模式：查询 Orca runId 失败：${e.message}`);
    }
  }
  if (runId) {
    const result = await cancelOrcaRun(runId);
    if (!result.ok) {
      // 取消失败时保持当前任务继续运行，新消息退回排队，避免两个任务并发执行
      log("warn", `插话模式：取消当前 Orca 任务失败（${result.error}），新消息改为排队`);
      return false;
    }
  } else if (active.callId) {
    log("warn", `插话模式：未找到当前任务 runId（callId=${active.callId}），新消息改为排队`);
    return false;
  }
  if (task.msgId) state.cancelled[task.msgId] = Date.now();
  stopTyping(chatKey);
  clearTaskPoll(chatKey);
  delete state.activeTasks[chatKey];
  if (task.msgId) {
    removeContextEntry(chatKey, task.msgId);
    delete state.pending[task.msgId];
    recordRecent(task, "cancelled", active.startedAt || 0);
  }
  pruneState();
  saveState();
  log("info", `插话模式：已中断当前任务：msg_id=${task.msgId || "?"} chat_key=${chatKey}`);
  return true;
}

async function enqueueTask(norm, classification, opts = {}) {
  const now = Date.now();
  const chatKey = norm.chatKey;
  const waiting = Array.isArray(state.queues[chatKey]) ? state.queues[chatKey] : [];
  const active = state.activeTasks[chatKey];
  const taskSummary = summarizeTaskForAck(norm.content);
  // 同一用户重复发送相同/近似请求：不重复占用队列，回复一条提醒即可
  if (norm.dedupKey) {
    const existing = [active?.task, ...waiting].filter(Boolean);
    const dup = existing.find(
      (t) => t.userOpenid === norm.userOpenid && isDuplicateTaskRequest(t.dedupKey, norm.dedupKey),
    );
    if (dup) {
      state.seen[norm.msgId] = now;
      pruneState(now);
      saveState();
      log("info", `忽略重复任务：msg_id=${norm.msgId}（与 msg_id=${dup.msgId} 重复）`);
      try {
        await sendQQPassive(norm.chatType, norm.target, norm.msgId, 1, pickPhrase("ack_duplicate", { user: norm.userName || "朋友", task: taskSummary }), {
          mentionOpenid: norm.userOpenid,
          userName: norm.userName || "",
        });
      } catch (e) {
        log("error", `发送重复任务提示失败：msg_id=${norm.msgId}：${e.message}`);
      }
      return;
    }
  }
  const maxQueue = Math.max(1, Number(cfg.maxQueueLength) || 20);
  if (waiting.length >= maxQueue) {
    log("warn", `任务队列已满（${waiting.length}/${maxQueue}），拒绝：msg_id=${norm.msgId} chat_key=${chatKey}`);
    state.seen[norm.msgId] = now;
    saveState();
    await sendCommandReply(
      norm.chatType,
      norm.target,
      norm.msgId,
      pickPhrase("queue_full", { limit: maxQueue, user: norm.userName || "朋友" }),
      {
        mentionOpenid: norm.userOpenid,
        userName: norm.userName || "",
      },
    );
    return;
  }
  let interrupted = false;
  if (runtimeCfg.messageHandlingMode === "interrupt" && active) {
    interrupted = await interruptActiveTask(chatKey);
  }
  const ahead = interrupted ? 0 : (active && !interrupted ? 1 : 0) + waiting.length;
  const task = {
    msgId: norm.msgId,
    chatType: norm.chatType,
    chatKey,
    target: norm.target,
    userOpenid: norm.userOpenid,
    userName: norm.userName,
    userRole: norm.userRole || "",
    memberRole: norm.memberRole || "",
    wakeReason: norm.wakeReason,
    eventType: norm.eventType,
    content: norm.content,
    rawUserText: norm.rawUserText || "",
    dedupKey: norm.dedupKey || "",
    timestamp: norm.timestamp,
    enqueuedAt: now,
    ackSent: false,
    replied: false,
  };
  state.pending[norm.msgId] = {
    chat_type: norm.chatType,
    target: norm.target,
    chat_key: chatKey,
    next_seq: opts.skipAck ? 1 : 2, // 回执占用 msg_seq=1
    wake_reason: norm.wakeReason || "",
    user_openid: norm.userOpenid || "",
    user_name: norm.userName || "",
    created_at: now,
    expires_at: now + replyWindowMs,
  };
  const ctxList = state.contexts[chatKey] || [];
  ctxList.push({
    role: "user",
    text: truncate(norm.content, 1000),
    name: norm.userName || undefined,
    msgId: norm.msgId,
    ts: now,
  });
  state.contexts[chatKey] = ctxList.slice(-40);
  if (interrupted) state.queues[chatKey] = [task, ...waiting];
  else state.queues[chatKey] = [...waiting, task];
  state.seen[norm.msgId] = now;
  pruneState(now);
  saveState();
  log(
    "info",
    `收到 QQ ${norm.chatType} 消息（唤醒=${norm.wakeReason}，通道=task，${classification.reason}${interrupted ? "，插话打断" : ""}）：msg_id=${norm.msgId} ${norm.chatType === "c2c" ? `user_openid=${norm.userOpenid}` : `group_openid=${norm.groupOpenid} member_openid=${norm.userOpenid}`}`,
  );
  const ackText = interrupted
    ? pickPhrase("ack_interrupt", { user: norm.userName || "朋友", task: taskSummary })
    : ahead > 0
      ? pickPhrase("ack_queued", { ahead, user: norm.userName || "朋友", task: taskSummary })
      : pickPhrase("ack_immediate", { ahead: 0, user: norm.userName || "朋友", task: taskSummary });
  if (opts.skipAck) {
    task.ackSent = true;
    log("info", `跳过被动回执（面板重试）：msg_id=${norm.msgId}`);
  } else {
    try {
      await sendQQPassive(norm.chatType, norm.target, norm.msgId, 1, ackText, {
        mentionOpenid: norm.userOpenid,
        userName: norm.userName || "",
      });
      task.ackSent = true;
      log("info", `已发送任务回执：msg_id=${norm.msgId}（前面 ${ahead} 条）`);
    } catch (e) {
      log("error", `发送任务回执失败：msg_id=${norm.msgId}：${e.message}`);
    }
  }
  saveState();
  await dispatchNext(chatKey);
}

async function sendNoticeToChat(task, text) {
  const now = Date.now();
  const pending = state.pending[task.msgId];
  const maxReplies =
    task.chatType === "c2c"
      ? Math.min(4, Math.max(1, Number(cfg.maxRepliesPerMessage) || 5))
      : Math.max(1, Number(cfg.maxRepliesPerMessage) || 5);
  const canPassive = pending && now <= pending.expires_at && (Number(pending.next_seq) || 1) <= maxReplies;
  if (canPassive) {
    try {
      const seq = Number(pending.next_seq) || 1;
      await sendQQPassive(task.chatType, task.target, task.msgId, seq, text, {
        mentionOpenid: task.userOpenid,
        userName: task.userName || "",
      });
      pending.next_seq = seq + 1;
      log("info", `已发送任务通知：msg_id=${task.msgId}`);
      return;
    } catch (e) {
      log("warn", `被动发送任务通知失败，改发主动消息：${e.message}`);
    }
  }
  try {
    await sendQQActive(task.chatType, task.target, text, {
      mentionOpenid: task.userOpenid,
      userName: task.userName || "",
    });
    log("info", `已用主动消息发送任务通知：msg_id=${task.msgId}`);
  } catch (e) {
    log("error", `发送任务通知失败：msg_id=${task.msgId}：${e.message}`);
  }
}

function clearTaskPoll(chatKey) {
  const t = pollTimers.get(chatKey);
  if (t) {
    clearTimeout(t);
    pollTimers.delete(chatKey);
  }
}
function scheduleTaskPoll(chatKey, delay = 2500) {
  clearTaskPoll(chatKey);
  const t = setTimeout(() => {
    pollTimers.delete(chatKey);
    pollActiveTask(chatKey).catch((e) => {
      log("error", `轮询任务状态异常：${e.message}`);
      scheduleTaskPoll(chatKey, 5000);
    });
  }, delay);
  if (t.unref) t.unref();
  pollTimers.set(chatKey, t);
}

async function dispatchNext(chatKey) {
  if (state.activeTasks[chatKey]) return;
  const waiting = Array.isArray(state.queues[chatKey]) ? state.queues[chatKey] : [];
  if (!waiting.length) return;
  const task = waiting.shift();
  if (waiting.length) state.queues[chatKey] = waiting;
  else delete state.queues[chatKey];
  // 派发前按当前配置复核角色与记忆/规则权限，防止排队期间权限收紧后被绕过
  const storedMemberRole =
    task.memberRole ||
    (task.userRole === "owner" || task.userRole === "admin" ? task.userRole : "");
  const currentRole = resolveUserRole(
    task.chatType,
    { author: { member_role: storedMemberRole } },
    task.userOpenid,
  );
  const taskRawText = String(task.rawUserText || task.content || "").trim();
  if (isMemoryChangeDenied(task.chatType, currentRole) && isMemoryRuleRequest(taskRawText)) {
    log(
      "warn",
      `任务派发前复核拦截记忆/规则修改：msg_id=${task.msgId} chat=${task.chatType} role=${currentRole} policy=${cfg.groupMemoryPolicy}`,
    );
    await sendNoticeToChat(
      task,
      pickPhrase(task.chatType === "c2c" ? "memory_denied_c2c" : "memory_denied", {
        owner: cfg.ownerTitle || "主人",
        user: task.userName || "朋友",
      }),
    );
    state.cancelled[task.msgId] = Date.now();
    removeContextEntry(chatKey, task.msgId);
    delete state.pending[task.msgId];
    recordRecent(task, "cancelled", task.startedAt || 0);
    pushDecision({
      msgId: task.msgId,
      chatType: task.chatType,
      chatKey,
      userName: task.userName,
      userOpenid: task.userOpenid,
      userRole: currentRole,
      content: truncate(task.content || "", 140),
      eventType: task.eventType,
      wakeReason: task.wakeReason,
      lane: "task",
      outcome: "ignored",
      reason: "任务派发前复核：当前权限不允许修改记忆/规则",
    });
    pruneState();
    saveState();
    await dispatchNext(chatKey);
    return;
  }
  const contextText = buildContextText(chatKey, {
    maxUserTs: task.enqueuedAt,
    excludeMsgId: task.msgId,
    speaker: task.userName || "",
  });
  const norm = {
    msgId: task.msgId,
    chatType: task.chatType,
    chatKey,
    target: task.target,
    userOpenid: task.userOpenid,
    groupOpenid: chatKey.startsWith("group:") ? task.target : "",
    userName: task.userName,
    userRole: currentRole,
    wakeReason: task.wakeReason,
    eventType: task.eventType,
    content: task.content,
    timestamp: task.timestamp,
  };
  const payload = buildPayload(norm, "task", contextText, {
    active: 1,
    waiting: Array.isArray(waiting) ? waiting.length : 0,
    active_task: previewText(task.content || "", 80),
    active_user: task.userName || "",
  });
  state.activeTasks[chatKey] = { task, callId: "", startedAt: Date.now() };
  pruneState();
  saveState();
  log("info", `开始处理排队任务：msg_id=${task.msgId} chat_key=${chatKey}`);
  startTyping(task.chatType, task.target, task.msgId, chatKey);
  const result = await forwardToOrca(payload);
  if (!result.ok) {
    log("error", `转发排队任务失败：${result.error}（msg_id=${task.msgId}）`);
    await finishTask(chatKey, "failed");
    return;
  }
  if (result.status === "ignored") {
    log("info", `排队任务被 Orca 过滤器忽略：msg_id=${task.msgId} chat_key=${chatKey}`);
    await finishTask(chatKey, "ignored");
    return;
  }
  const active = state.activeTasks[chatKey];
  if (active && active.task?.msgId === task.msgId) {
    active.callId = result.callId || "";
    active.status = result.status || "queued";
    if (chatKey.startsWith("group:") && isRealGroupWakeReason(task.wakeReason)) {
      state.groupWindows[task.target] = Date.now();
    }
    pruneState();
    saveState();
  }
  log("info", `已派发排队任务到 Orca：msg_id=${task.msgId} callId=${result.callId || "?"} chat_key=${chatKey}`);
  scheduleTaskPoll(chatKey, 2000);
}

async function finishTask(chatKey, status) {
  stopTyping(chatKey);
  const active = state.activeTasks[chatKey];
  if (!active) {
    await dispatchNext(chatKey);
    return;
  }
  const task = active.task || { msgId: "", chatKey, chatType: "group", target: "", userName: "" };
  clearTaskPoll(chatKey);
  delete state.activeTasks[chatKey];
  if (active.task) recordRecent(task, status, active.startedAt || 0);
  if (status === "completed") {
    log("info", `排队任务完成：msg_id=${task.msgId} chat_key=${chatKey}`);
    if (!task.replied) {
      await sendNoticeToChat(task, pickPhrase("task_reply_missing"));
    }
  } else if (status === "ignored") {
    removeContextEntry(chatKey, task.msgId);
    delete state.pending[task.msgId];
    log("warn", `排队任务被忽略：msg_id=${task.msgId} chat_key=${chatKey}`);
  } else if (status === "cancelled") {
    state.cancelled[task.msgId] = Date.now();
    removeContextEntry(chatKey, task.msgId);
    delete state.pending[task.msgId];
    log("info", `任务已取消：msg_id=${task.msgId} chat_key=${chatKey}`);
  } else if (status === "timeout") {
    state.cancelled[task.msgId] = Date.now();
    log("warn", `排队任务超时：msg_id=${task.msgId} chat_key=${chatKey}`);
    await sendNoticeToChat(task, pickPhrase("task_timeout"));
    delete state.pending[task.msgId];
  } else {
    state.cancelled[task.msgId] = Date.now();
    log("warn", `排队任务未成功完成（${status}）：msg_id=${task.msgId} chat_key=${chatKey}`);
    await sendNoticeToChat(task, pickPhrase("task_failed"));
    delete state.pending[task.msgId];
  }
  pruneState();
  saveState();
  await dispatchNext(chatKey);
}

async function pollActiveTask(chatKey) {
  const active = state.activeTasks[chatKey];
  if (!active) return;
  const timeoutMs = Math.max(1, Number(cfg.taskTimeoutMinutes) || 15) * 60 * 1000;
  if (Date.now() - active.startedAt > timeoutMs) {
    await finishTask(chatKey, "timeout");
    return;
  }
  if (!active.callId) {
    if (active.task?.replied) {
      await finishTask(chatKey, "completed");
      return;
    }
    scheduleTaskPoll(chatKey, 3000);
    return;
  }
  let callState = "";
  let callRunId = "";
  try {
    const states = await getWebhookCallStates();
    const info = states.get(active.callId);
    callState = String(info?.state || "");
    callRunId = String(info?.runId || "");
    if (callRunId && active.runId !== callRunId) {
      active.runId = callRunId;
      saveState();
    }
  } catch (e) {
    log("warn", `查询 Orca 任务状态失败：${e.message}`);
    scheduleTaskPoll(chatKey, 5000);
    return;
  }
  if (callState === "ignored") {
    await finishTask(chatKey, "ignored");
    return;
  }
  if (TERMINAL_CALL_STATES.has(callState)) {
    await finishTask(chatKey, callState === "completed" ? "completed" : callState);
    return;
  }
  const notifyMinutes = Math.min(60, Math.max(0, Number(cfg.taskProgressNotifyMinutes) || 0));
  if (notifyMinutes > 0 && !active.progressNotified) {
    const elapsed = Date.now() - (active.startedAt || 0);
    if (elapsed >= notifyMinutes * 60 * 1000) {
      active.progressNotified = true;
      saveState();
      const minutes = Math.max(1, Math.round(elapsed / 60000));
      log("info", `发送长任务进度提醒：msg_id=${active.task?.msgId} 已运行约 ${minutes} 分钟`);
      await sendNoticeToChat(
        active.task,
        pickPhrase("task_progress_notice", { minutes, user: active.task?.userName || "朋友" }),
      );
    }
  }
  scheduleTaskPoll(chatKey, 2500);
}

function resumeTaskQueues() {
  for (const chatKey of Object.keys(state.activeTasks)) {
    const active = state.activeTasks[chatKey];
    if (!active || !active.task) {
      delete state.activeTasks[chatKey];
      continue;
    }
    if (!active.callId) {
      const waiting = Array.isArray(state.queues[chatKey]) ? state.queues[chatKey] : [];
      state.queues[chatKey] = [active.task, ...waiting];
      delete state.activeTasks[chatKey];
      log("info", `恢复未派发任务：msg_id=${active.task.msgId} chat_key=${chatKey}`);
    } else {
      log("info", `恢复轮询未完成任务：msg_id=${active.task.msgId} call_id=${active.callId} chat_key=${chatKey}`);
      scheduleTaskPoll(chatKey, 2000);
    }
  }
  saveState();
  for (const chatKey of Object.keys(state.queues)) {
    if (!state.activeTasks[chatKey]) {
      dispatchNext(chatKey).catch((e) => log("error", `恢复队列派发失败：${e.message}`));
    }
  }
}

async function handleGroupFullMessage(d) {
  const groupOpenid = String(d?.group_openid || "");
  const msgId = d?.id ? String(d.id) : "";
  if (!groupOpenid || !msgId) {
    log("warn", "群全量消息缺少 group_openid 或 id，忽略");
    return;
  }
  const author = d?.author || {};
  if (author.bot === true) return;
  const chatKey = `group:${groupOpenid}`;
  expireIdleLocalContext(chatKey, Date.now());
  const userOpenid = String(author.member_openid || "");
  let userName = String(author.member_nickname || author.username || "");
  if (userOpenid) userName = effectiveGroupNickname(userOpenid, userName);
  const preAnalysis = analyzeMessage(d);
  const content = preAnalysis.displayContent;
  if (
    await tryHandlePairingCode({
      chatType: "group",
      target: groupOpenid,
      chatKey,
      userOpenid,
      userName,
      msgId,
      rawText: preAnalysis.matchText || content,
      eventType: "GROUP_MESSAGE_CREATE",
      decisionBase: {
        msgId,
        chatType: "group",
        chatKey,
        userName,
        userOpenid,
        content: content || "(空消息)",
        eventType: "GROUP_MESSAGE_CREATE",
      },
    })
  ) {
    return;
  }
  if (
    await tryAnswerPendingAsk({
      chatType: "group",
      target: groupOpenid,
      chatKey,
      userOpenid,
      userName,
      msgId,
      rawText: preAnalysis.matchText || content,
      eventType: "GROUP_MESSAGE_CREATE",
      decisionBase: {
        msgId,
        chatType: "group",
        chatKey,
        userName,
        userOpenid,
        content: content || "(空消息)",
        eventType: "GROUP_MESSAGE_CREATE",
      },
    })
  ) {
    return;
  }
  if (!isChatAllowed(chatKey)) {
    const accessMode = getAccessPolicy(chatKey).mode;
    if (accessMode === "disabled") {
      pushDecision({
        msgId,
        chatType: "group",
        chatKey,
        userName,
        userOpenid,
        content: content || "(空消息)",
        eventType: "GROUP_MESSAGE_CREATE",
        outcome: "ignored",
        reason: "当前会话类型接入已关闭",
      });
      log("debug", `群聊接入已关闭，忽略消息：chat_key=${chatKey}`);
      return;
    }
    recordBlockedChat(chatKey, {
      target: groupOpenid,
      userOpenid,
      userName,
      content: content || "(空消息)",
      eventType: "GROUP_MESSAGE_CREATE",
      wakeReason: "",
    });
    pushDecision({
      msgId,
      chatType: "group",
      chatKey,
      userName,
      userOpenid,
      content: content || "(空消息)",
      eventType: "GROUP_MESSAGE_CREATE",
      outcome: "ignored",
      reason: "白名单拦截",
    });
    log("info", `消息被白名单拦截：chat_key=${chatKey}（如要允许，请在 Xhai QQBot 面板把它加入白名单）`);
    return;
  }
  if (state.seen[msgId]) {
    pushDecision({
      msgId,
      chatType: "group",
      chatKey,
      userName,
      userOpenid,
      content: content || "(空消息)",
      eventType: "GROUP_MESSAGE_CREATE",
      outcome: "ignored",
      reason: "重复事件",
    });
    log("debug", `忽略重复的群消息：msg_id=${msgId}`);
    return;
  }

  const now = Date.now();
  const memberRole = String(d?.author?.member_role || "").toLowerCase();
  const userRole = resolveUserRole("group", d, userOpenid);
  if (getGroupRule(groupOpenid).enabled === false) {
    state.seen[msgId] = now;
    pruneState(now);
    saveState();
    pushDecision({
      msgId,
      chatType: "group",
      chatKey,
      userName,
      userOpenid,
      userRole,
      content: content || "(空消息)",
      eventType: "GROUP_MESSAGE_CREATE",
      outcome: "ignored",
      reason: "该群已停用（分群配置）",
    });
    log("debug", `群已停用，忽略消息：msg_id=${msgId} group_openid=${groupOpenid}`);
    return;
  }
  const wakeKeywords = effectiveWakeKeywords("group", groupOpenid);
  const windowMinutes = effectiveWakeWindowMinutes("group", groupOpenid);
  const windowMs = Math.max(0, Number(windowMinutes) || 0) * 60 * 1000;
  const lastActive = Number(state.groupWindows[groupOpenid]) || 0;
  const decision = resolveGroupDecision(d, {
    wakeKeywords,
    selfNames: botUsername ? [botUsername] : [],
    botRefs: state.botRefs?.[chatKey] || [],
    lastWakeAt: lastActive,
    now,
    windowMs,
  });
  const { analysis, quote, matchedKeyword, keyword, selfMentioned, mentionedOther, wakeReason } = decision;
  const quoteLabel = quote.quotedBot ? "bot" : quote.quotedOther ? "other" : "";
  const decisionBase = {
    msgId,
    chatType: "group",
    chatKey,
    userName,
    userOpenid,
    userRole,
    content: content || "(空消息)",
    eventType: "GROUP_MESSAGE_CREATE",
    wakeReason,
    keywordMatched: matchedKeyword || "",
    selfMentioned,
    mentionedOther,
    quoted: quoteLabel,
  };
  if (quote.quotedBot) {
    log("info", `群消息引用了机器人消息：msg_id=${msgId} group_openid=${groupOpenid}${matchedKeyword ? `（同时命中唤醒词「${matchedKeyword}」）` : ""}`);
  } else if (quote.quotedOther) {
    log("debug", `群消息引用的是其他消息：msg_id=${msgId} group_openid=${groupOpenid} ref=${quote.refMsgIdx}`);
  }
  if (matchedKeyword) {
    log(
      "info",
      `群消息命中唤醒词「${matchedKeyword}」：msg_id=${msgId} group_openid=${groupOpenid}${selfMentioned ? "（同时 @ 机器人/引用机器人）" : ""}`,
    );
  }
  const hasAttachments = Array.isArray(d?.attachments) && d.attachments.length > 0;

  // 群全量消息中的本地固定指令：仅 @机器人/引用机器人 或命中唤醒词时触发，
  // 且只使用剔除 mention 占位后的用户自写正文（@张三 不会触发「帮助」「查看队列」等）。
  if ((selfMentioned || keyword) && runtimeCfg.commandAccessMode !== "disabled") {
    const localCmd = detectLocalCommand(
      selfMentioned === analysis.selfMentioned ? analysis : { ...analysis, selfMentioned },
      {
        commands: runtimeCfg.commands,
        wakeKeywords,
        requireWake: true,
      },
    );
    if (localCmd) {
      state.seen[msgId] = now;
      if (!commandAccessAllowed(userRole, userOpenid, localCmd.command?.permission)) {
        pruneState(now);
        saveState();
        pushDecision({
          ...decisionBase,
          lane: "local",
          outcome: "ignored",
          reason: `固定指令无权限（commandAccessMode=${runtimeCfg.commandAccessMode}，permission=${localCmd.command?.permission || "all"}，role=${userRole}）`,
        });
        await sendCommandReply(
          "group",
          groupOpenid,
          msgId,
          pickPhrase("command_denied", { owner: cfg.ownerTitle || "主人", user: userName || "朋友" }),
          { mentionOpenid: userOpenid, userName: userName || "" },
        );
        return;
      }
      if (isRealGroupWakeReason(wakeReason)) state.groupWindows[groupOpenid] = now;
      pruneState(now);
      saveState();
      pushDecision({ ...decisionBase, lane: "local", outcome: "local_command", reason: `固定指令 action=${localCmd.action}` });
      await handleLocalCommand(localCmd, {
        chatType: "group",
        target: groupOpenid,
        chatKey,
        msgId,
        userOpenid,
        userName,
        userRole,
        memberRole,
        receivedAt: now,
        eventTimestamp: d?.timestamp || "",
      });
      return;
    }
  }

  const quietBlocked = wakeReason === "followup" && isQuietHours(now, cfg.groupQuietHours);
  if (!wakeReason || quietBlocked || (wakeReason === "followup" && !hasAttachments && shouldSkipFollowup(analysis.matchText))) {
    let ignoreReason = "未命中唤醒条件";
    if (quote.quotedOther) ignoreReason = "引用他人消息，不续聊";
    else if (mentionedOther) ignoreReason = analysis.mentionAll ? "@全体成员，不续聊" : "@其他群友/机器人，不续聊";
    else if (quietBlocked) ignoreReason = `静默时段（${cfg.groupQuietHours}）忽略续聊消息`;
    else if (wakeReason === "followup") ignoreReason = "续聊附和/空消息已跳过";
    else if (windowMs <= 0) ignoreReason = "未命中唤醒词（续聊已关闭）";
    appendContext(chatKey, {
      role: "user",
      text: truncate(content || "(空消息)", 1000),
      name: userName || undefined,
      msgId,
      ts: now,
    });
    state.seen[msgId] = now;
    pruneState(now);
    saveState();
    pushDecision({ ...decisionBase, outcome: "ignored", reason: ignoreReason });
    log("debug", `未唤醒群消息已存入上下文：msg_id=${msgId} group_openid=${groupOpenid}（${ignoreReason}）`);
    return;
  }

  await handleMessage("group", d, {
    eventType: "GROUP_MESSAGE_CREATE",
    wakeReason,
    content,
    matchText: analysis.matchText,
    userName,
    analysis,
    localCommandChecked: true,
  });
}

async function handleEvent(t, d) {
  if (t === "C2C_MESSAGE_CREATE") {
    await handleMessage("c2c", d, { wakeReason: "direct" });
    return;
  }
  if (t === "GROUP_AT_MESSAGE_CREATE") {
    await handleMessage("group", d, { wakeReason: "mention" });
    return;
  }
  if (t === "GROUP_MESSAGE_CREATE") {
    await handleGroupFullMessage(d || {});
    return;
  }
  if (t === "INTERACTION_CREATE") {
    await handleInteractionEvent(d || {});
    return;
  }
  if (t === "GROUP_BOT_RECV_SCOPE_CHANGE") {
    log(
      "info",
      `群 ${d?.group_openid || ""} 消息接收范围变更：${d?.previous_recv_msg_setting || "?"} -> ${d?.recv_msg_setting || "?"}（all=可获取群内全部消息）`,
    );
    return;
  }
  if (t === "GROUP_BOT_PROACTIVE_MSG_CHANGE") {
    log("info", `群主动消息开关变更：${truncate(JSON.stringify(d), 300)}`);
    return;
  }
  if (t === "FRIEND_ADD" || t === "GROUP_ADD_ROBOT") {
    log("info", `机器人事件 ${t}：${truncate(JSON.stringify(d), 300)}`);
    return;
  }
  log("debug", `忽略事件 ${t}`);
}

// ---------- 出站：本地回复接口 -> QQ 发消息 API ----------
function splitReply(text, maxLen) {
  return chunkMarkdownText(text, maxLen);
}

async function handleReply(body) {
  const msgId = typeof body?.msg_id === "string" ? body.msg_id.trim() : "";
  const text = typeof body?.text === "string" ? body.text : "";
  const files = (Array.isArray(body?.files) ? body.files : [])
    .map((item) => {
      if (typeof item === "string") return { path: item.trim(), name: "" };
      if (item && typeof item.path === "string") {
        return { path: item.path.trim(), name: typeof item.name === "string" ? item.name.trim() : "" };
      }
      return null;
    })
    .filter((file) => file && file.path);
  if (!msgId) throw httpError(400, "缺少 msg_id");
  if (!text.trim() && !files.length) throw httpError(400, "text 和 files 不能同时为空");
  if (files.length > 10) throw httpError(400, "单次最多发送 10 个文件");

  const now = Date.now();
  pruneState(now);
  if (state.cancelled && state.cancelled[msgId]) {
    throw httpError(410, "这条任务已超时或取消，无法再回复");
  }
  let pending = state.pending[msgId];
  let chatType;
  let target;
  let chatKey;
  let seq;
  let activeOnly = false;

  if (pending) {
    if (now > pending.expires_at) {
      // 被动回复窗口已过期：降级为主动消息发送（与 dsh-qqbot ReplyLimiter 行为一致）
      delete state.pending[msgId];
      saveState();
      chatType = pending.chat_type;
      target = pending.target;
      chatKey = pending.chat_key;
      seq = 1;
      activeOnly = true;
    } else {
      if (body.chat_type && body.chat_type !== pending.chat_type) {
        throw httpError(400, `chat_type 与收到的消息不一致（应为 ${pending.chat_type}）`);
      }
      if (body.target && String(body.target) !== pending.target) {
        throw httpError(400, `target 与收到的消息不一致（应为 ${pending.target}）`);
      }
      chatType = pending.chat_type;
      target = pending.target;
      chatKey = pending.chat_key;
      seq = Number(pending.next_seq) || 1;
    }
  } else {
    // 桥接重启等导致内存映射丢失时，用事件字段兜底
    if (body.chat_type !== "c2c" && body.chat_type !== "group") {
      throw httpError(404, "未找到该 msg_id 对应的消息，且未提供有效的 chat_type");
    }
    if (!body.target) throw httpError(404, "未找到该 msg_id 对应的消息，且缺少 target");
    chatType = body.chat_type;
    target = String(body.target);
    chatKey = chatType === "c2c" ? `c2c:${target}` : `group:${target}`;
    seq = 1;
    // 允许的私聊/群由 Orca「QQ 消息」卡片的 Only when 过滤条件控制
    // 补建 pending，让后续分段和二次调用可用
    pending = {
      chat_type: chatType,
      target,
      chat_key: chatKey,
      next_seq: seq,
      wake_reason: "",
      user_openid: body.user_openid || "",
      user_name: body.user_name || "",
      created_at: now,
      expires_at: now + replyWindowMs,
    };
    state.pending[msgId] = pending;
  }

  const maxLen = Math.max(100, Number(cfg.maxReplyChars) || 4000);
  const configuredMax = Math.max(1, Number(cfg.maxRepliesPerMessage) || 5);
  const maxReplies = chatType === "c2c" ? Math.min(4, configuredMax) : configuredMax;
  const maxSlots = Math.max(1, maxReplies - (seq - 1));
  let parts = text.trim() ? splitReply(text, maxLen) : [];
  if (files.length > maxSlots) {
    throw httpError(400, `文件数量（${files.length}）超过同一 msg_id 剩余回复次数（${maxSlots}）`);
  }
  const textSlots = maxSlots - files.length;
  if (parts.length && textSlots <= 0) {
    throw httpError(400, `文本与文件合计超过同一 msg_id 最多 ${maxReplies} 条回复上限`);
  }
  if (parts.length > textSlots) {
    const kept = parts.slice(0, textSlots - 1);
    const tail = parts.slice(textSlots - 1).join("\n");
    const notice = "…（内容过长已截断）";
    kept.push(truncate(tail, Math.max(10, maxLen - notice.length)) + notice);
    parts = kept;
  }

  const mentionOpenid = chatType === "group" ? pending.user_openid || body.user_openid || "" : "";
  const mentionName = pending.user_name || body.user_name || "";
  const seqStart = seq;
  const sentIds = [];
  let partIndex = 0;
  for (const part of parts) {
    if (seq > maxReplies) {
      throw httpError(429, `同一 msg_id 最多回复 ${maxReplies} 条，已达上限`);
    }
    const partOpts = partIndex === 0 ? { mentionOpenid, userName: mentionName } : {};
    try {
      let data;
      let deliveredActive = activeOnly;
      if (!activeOnly) {
        try {
          data = await sendQQPassive(chatType, target, msgId, seq, part, partOpts);
        } catch (passiveErr) {
          log("warn", `被动回复失败（msg_id=${msgId} msg_seq=${seq}），降级主动消息：${passiveErr.message}`);
          data = await sendQQActive(chatType, target, part, partOpts);
          deliveredActive = true;
        }
      } else {
        data = await sendQQActive(chatType, target, part, partOpts);
      }
      sentIds.push(data?.id || "");
      log(
        "info",
        `已回复 QQ ${chatType}${deliveredActive ? "（主动消息）" : ""}：msg_id=${msgId} msg_seq=${seq} 长度=${part.length}`,
      );
      seq += 1;
      partIndex += 1;
      if (!activeOnly) {
        pending.next_seq = seq;
        saveState();
      }
    } catch (e) {
      log("error", `回复 QQ 失败（msg_id=${msgId} msg_seq=${seq}）：${e.message}`);
      // 避免下次重试撞上相同的 msg_id + msg_seq
      if (!activeOnly) {
        pending.next_seq = seq + 1;
        saveState();
      }
      const err = httpError(502, `发送到 QQ 失败：${e.message}`);
      err.sent = sentIds.length;
      throw err;
    }
  }

  const sentFileNames = [];
  for (const file of files) {
    if (seq > maxReplies) {
      throw httpError(429, `同一 msg_id 最多回复 ${maxReplies} 条，已达上限`);
    }
    let uploaded;
    try {
      uploaded = await uploadQQMediaFile(chatType, target, file);
    } catch (e) {
      log("error", `上传 QQ 文件失败（msg_id=${msgId}）：${file.path}：${e.message}`);
      const err = httpError(502, `上传文件到 QQ 失败（${path.basename(file.path)}）：${e.message}`);
      err.sent = sentIds.length;
      throw err;
    }
    try {
      let data;
      let deliveredActive = activeOnly;
      if (!activeOnly) {
        try {
          data = await sendQQMediaPassive(chatType, target, msgId, seq, uploaded.fileInfo);
        } catch (passiveErr) {
          log("warn", `被动发送文件失败（msg_id=${msgId} msg_seq=${seq}），降级主动消息：${passiveErr.message}`);
          data = await sendQQMediaActive(chatType, target, uploaded.fileInfo);
          deliveredActive = true;
        }
      } else {
        data = await sendQQMediaActive(chatType, target, uploaded.fileInfo);
      }
      sentIds.push(data?.id || "");
      sentFileNames.push(uploaded.fileName);
      log(
        "info",
        `已发送 QQ 文件${deliveredActive ? "（主动消息）" : ""}：msg_id=${msgId} msg_seq=${seq} 文件=${uploaded.fileName} 大小=${uploaded.size}`,
      );
      seq += 1;
      if (!activeOnly) {
        pending.next_seq = seq;
        saveState();
      }
    } catch (e) {
      log("error", `发送 QQ 文件消息失败（msg_id=${msgId} msg_seq=${seq}）：${e.message}`);
      if (!activeOnly) {
        pending.next_seq = seq + 1;
        saveState();
      }
      const err = httpError(502, `发送文件到 QQ 失败：${e.message}`);
      err.sent = sentIds.length;
      throw err;
    }
  }

  // 记录助理回复到会话上下文；只有回复的是真实唤醒消息（mention/keyword）才刷新续聊窗口，
  // 回复 followup 消息不再续期，避免闲聊→回复→再闲聊无限续聊。
  const contextEntry = [
    text.trim(),
    sentFileNames.length ? `[发送文件: ${sentFileNames.join("、")}]` : "",
  ]
    .filter(Boolean)
    .join("\n");
  // 收到回复后停止该会话的 C2C 输入状态提醒
  stopTyping(chatKey);
  const ctxList = state.contexts[chatKey] || [];
  ctxList.push({ role: "assistant", text: truncate(contextEntry || "(已回复)", 1000), ts: Date.now() });
  state.contexts[chatKey] = ctxList.slice(-40);
  if (chatType === "group" && isRealGroupWakeReason(pending.wake_reason)) {
    state.groupWindows[target] = Date.now();
  }
  const activeTask = state.activeTasks[chatKey];
  if (activeTask?.task?.msgId === msgId) activeTask.task.replied = true;
  const queuedTask = (state.queues[chatKey] || []).find((t) => t && t.msgId === msgId);
  if (queuedTask) queuedTask.replied = true;
  saveState();

  return {
    ok: true,
    sent: sentIds.length,
    msg_seq_start: seqStart,
    message_ids: sentIds,
    files: sentFileNames,
  };
}

// 主动消息：不带 msg_id 直接发送（QQ 官方群/单聊主动消息，受平台频控与用户「允许主动发送」设置限制）
async function handleActiveSend(body) {
  const chatType = body?.chat_type;
  const target = typeof body?.target === "string" ? body.target.trim() : "";
  const text = typeof body?.text === "string" ? body.text : "";
  const files = (Array.isArray(body?.files) ? body.files : [])
    .map((item) => {
      if (typeof item === "string") return { path: item.trim(), name: "" };
      if (item && typeof item.path === "string") {
        return { path: item.path.trim(), name: typeof item.name === "string" ? item.name.trim() : "" };
      }
      return null;
    })
    .filter((file) => file && file.path);
  if (chatType !== "c2c" && chatType !== "group") throw httpError(400, "chat_type 必须是 c2c 或 group");
  if (!target) throw httpError(400, "缺少 target（群聊为 group_openid，单聊为 user_openid）");
  if (!text.trim() && !files.length) throw httpError(400, "text 和 files 不能同时为空");
  if (files.length > 10) throw httpError(400, "单次最多发送 10 个文件");

  const maxLen = Math.max(100, Number(cfg.maxReplyChars) || 4000);
  const maxParts = 5;
  let parts = text.trim() ? splitReply(text, maxLen) : [];
  if (parts.length > maxParts) {
    const kept = parts.slice(0, maxParts - 1);
    const tail = parts.slice(maxParts - 1).join("\n");
    const notice = "…（内容过长已截断）";
    kept.push(truncate(tail, Math.max(10, maxLen - notice.length)) + notice);
    parts = kept;
  }

  const sentIds = [];
  for (const part of parts) {
    try {
      const data = await sendQQActive(chatType, target, part);
      sentIds.push(data?.id || "");
      log("info", `已主动发送 QQ ${chatType} 消息：target=${target} 长度=${part.length}`);
    } catch (e) {
      log("error", `主动发送 QQ ${chatType} 消息失败（target=${target}）：${e.message}`);
      const err = httpError(502, `主动发送到 QQ 失败：${e.message}`);
      err.sent = sentIds.length;
      throw err;
    }
  }
  const sentFileNames = [];
  for (const file of files) {
    let uploaded;
    try {
      uploaded = await uploadQQMediaFile(chatType, target, file);
    } catch (e) {
      log("error", `主动上传 QQ 文件失败：${file.path}：${e.message}`);
      const err = httpError(502, `上传文件到 QQ 失败（${path.basename(file.path)}）：${e.message}`);
      err.sent = sentIds.length;
      throw err;
    }
    try {
      const data = await sendQQMediaActive(chatType, target, uploaded.fileInfo);
      sentIds.push(data?.id || "");
      sentFileNames.push(uploaded.fileName);
      log("info", `已主动发送 QQ 文件：target=${target} 文件=${uploaded.fileName} 大小=${uploaded.size}`);
    } catch (e) {
      log("error", `主动发送 QQ 文件失败（target=${target}）：${e.message}`);
      const err = httpError(502, `主动发送文件到 QQ 失败：${e.message}`);
      err.sent = sentIds.length;
      throw err;
    }
  }

  const chatKey = chatType === "c2c" ? `c2c:${target}` : `group:${target}`;
  const contextEntry = [
    text.trim(),
    sentFileNames.length ? `[发送文件: ${sentFileNames.join("、")}]` : "",
  ]
    .filter(Boolean)
    .join("\n");
  appendContext(chatKey, { role: "assistant", text: truncate(contextEntry || "(已发送)", 1000), ts: Date.now() });
  if (chatType === "group") state.groupWindows[target] = Date.now();
  saveState();
  return { ok: true, sent: sentIds.length, message_ids: sentIds, files: sentFileNames };
}

// ---------- 面板任务操作（取消 / 重试 / 清空记录） ----------
async function cancelTaskFromPanel(body) {
  const chatKey = String(body?.chat_key || "").trim();
  const msgId = String(body?.msg_id || "").trim();
  if (!chatKey || !msgId) throw httpError(400, "缺少 chat_key 或 msg_id");
  const waiting = Array.isArray(state.queues[chatKey]) ? state.queues[chatKey] : [];
  const qIdx = waiting.findIndex((t) => t && t.msgId === msgId);
  if (qIdx >= 0) {
    const [removed] = waiting.splice(qIdx, 1);
    if (waiting.length) state.queues[chatKey] = waiting;
    else delete state.queues[chatKey];
    removeContextEntry(chatKey, msgId);
    delete state.pending[msgId];
    recordRecent(removed, "cancelled");
    pruneState();
    saveState();
    log("info", `面板取消排队任务：msg_id=${msgId} chat_key=${chatKey}`);
    return { ok: true, scope: "queued", msg_id: msgId };
  }
  const active = state.activeTasks[chatKey];
  if (active && active.task?.msgId === msgId) {
    let runId = String(active.runId || "");
    if (!runId && active.callId) {
      try {
        const states = await getWebhookCallStates();
        runId = String(states.get(active.callId)?.runId || "");
      } catch (e) {
        log("warn", `面板取消：查询 Orca runId 失败：${e.message}`);
      }
    }
    let orcaCancelled = false;
    if (runId) {
      const result = await cancelOrcaRun(runId);
      orcaCancelled = result.ok;
      if (!result.ok) log("warn", `面板取消：Orca cancel-run 失败（仍本地取消）：${result.error}`);
    }
    state.cancelled[msgId] = Date.now();
    stopTyping(chatKey);
    clearTaskPoll(chatKey);
    delete state.activeTasks[chatKey];
    removeContextEntry(chatKey, msgId);
    delete state.pending[msgId];
    recordRecent(active.task, "cancelled", active.startedAt || 0);
    pruneState();
    saveState();
    log("info", `面板取消进行中任务：msg_id=${msgId} chat_key=${chatKey}${orcaCancelled ? "（已请求 Orca cancel-run）" : ""}`);
    await dispatchNext(chatKey);
    return { ok: true, scope: "active", msg_id: msgId, orca_cancelled: orcaCancelled };
  }
  throw httpError(404, "未找到该任务（可能已完成或已取消）");
}

async function retryTaskFromPanel(body) {
  const chatKey = String(body?.chat_key || "").trim();
  const msgId = String(body?.msg_id || "").trim();
  if (!chatKey || !msgId) throw httpError(400, "缺少 chat_key 或 msg_id");
  const recent = Array.isArray(state.recentTasks) ? state.recentTasks : [];
  const record = recent.find((r) => r && r.chatKey === chatKey && r.msgId === msgId);
  if (!record) throw httpError(404, "未找到该历史任务记录");
  const retryable = new Set(["failed", "timeout", "missed", "refused", "unverifiable", "unavailable", "cancelled"]);
  if (!retryable.has(String(record.status || ""))) {
    throw httpError(400, "只有失败、超时或已取消的任务可以从面板重试");
  }
  const content = String(record.retryContent || record.content || "").trim();
  if (!content) throw httpError(400, "该任务内容已丢失，无法重试");
  const chatType = record.chatType === "c2c" ? "c2c" : "group";
  if (isMemoryChangeDenied(chatType, record.userRole) && isMemoryRuleRequest(record.rawUserText || content)) {
    throw httpError(403, "当前权限不允许重试涉及记忆/规则修改的任务");
  }
  const target = String(record.target || chatIdFromKey(chatKey));
  const newMsgId = `panel-retry-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  const norm = {
    msgId: newMsgId,
    chatType,
    target,
    chatKey,
    userOpenid: record.userOpenid || "",
    groupOpenid: chatType === "group" ? target : "",
    userName: record.userName || "",
    userRole: record.userRole || "",
    memberRole: record.memberRole || "",
    rawUserText: record.rawUserText || content,
    wakeReason: "retry",
    eventType: chatType === "c2c" ? "C2C_MESSAGE_CREATE" : "GROUP_AT_MESSAGE_CREATE",
    content,
    timestamp: new Date().toISOString(),
    dedupKey: "",
  };
  record.retried = true;
  await enqueueTask(norm, { lane: "task", reason: `panel-retry:${record.status}` }, { skipAck: true });
  log("info", `面板重试任务：原 msg_id=${msgId} -> 新 msg_id=${newMsgId} chat_key=${chatKey}`);
  return { ok: true, msg_id: newMsgId, original_msg_id: msgId };
}

function clearRecentTasksFromPanel() {
  state.recentTasks = [];
  saveState();
  log("info", "面板清空最近完成记录");
  return { ok: true };
}

// ---------- 内联按钮确认 / 审批提问 ----------
const pendingAsks = new Map(); // nonce -> pending
const pendingAskByChat = new Map(); // chatKey -> nonce（同会话同时只保留一个待确认请求）

function buildAskTerminalResult(mode, decision, reason = "") {
  const out = {
    ok: true,
    mode,
    decision,
    value: "",
    label: "",
    index: -1,
    clicked_by: "",
    selected_values: [],
    selected_labels: [],
    custom: "",
  };
  if (mode === "approval") out.approved = false;
  if (reason) out.reason = reason;
  return out;
}
function buildAskClickResult(pending, check) {
  const option = check.option;
  const out = {
    ok: true,
    mode: pending.mode,
    decision: option.value,
    value: option.value,
    label: option.label,
    index: check.index,
    clicked_by: check.clickerOpenid,
    selected_values: [option.value],
    selected_labels: [option.label],
    custom: "",
  };
  if (pending.mode === "approval") out.approved = option.value === "allow";
  return out;
}
function buildAskTextResult(pending, parsed, answererOpenid) {
  const values = parsed.selected_values || [];
  const labels = parsed.selected_labels || [];
  const custom = parsed.custom || "";
  let decision = "custom";
  let value = custom;
  let label = custom;
  let index = -1;
  if (values.length === 1) {
    decision = values[0];
    value = values[0];
    label = labels[0] || values[0];
    index = parsed.indices[0];
  } else if (values.length > 1) {
    decision = values.join(",");
    value = values.join(",");
    label = labels.join("、");
  }
  return {
    ok: true,
    mode: "question",
    decision,
    value,
    label,
    index,
    clicked_by: answererOpenid,
    selected_values: values,
    selected_labels: labels,
    custom,
    multi_select: Boolean(pending.multiSelect),
    answered_by_text: true,
  };
}
function finishAskPending(pending, result) {
  if (!pending || pending.settled) return;
  pending.settled = true;
  if (pending.timer) clearTimeout(pending.timer);
  pending.timer = null;
  pendingAsks.delete(pending.nonce);
  if (pendingAskByChat.get(pending.chatKey) === pending.nonce) pendingAskByChat.delete(pending.chatKey);
  if (pending.abortHandler && pending.signal) {
    try {
      pending.signal.removeEventListener("abort", pending.abortHandler);
    } catch {
      /* ignore */
    }
  }
  pending.abortHandler = null;
  pending.resolve(result);
}
function cancelAllPendingAsks(reason = "shutdown") {
  for (const pending of [...pendingAsks.values()]) {
    finishAskPending(pending, buildAskTerminalResult(pending.mode, "cancelled", reason));
  }
}

async function sendAskMessage(pending) {
  const mentionOpts = {
    mentionOpenid: pending.chatType === "group" ? pending.requesterOpenid : "",
    userName: pending.userName || "",
  };
  const content = formatAskText({
    mode: pending.mode,
    title: pending.title,
    detail: pending.detail,
    question: pending.question,
    options: pending.options,
    timeoutMs: pending.timeoutMs,
    multiSelect: Boolean(pending.multiSelect),
    hasButtons: pending.mode !== "question" || (!pending.multiSelect && pending.options.length > 0),
  });
  const keyboard =
    pending.mode === "question" && (pending.multiSelect || pending.options.length === 0)
      ? null
      : buildAskKeyboard(pending.nonce, pending.options, pending.mode);
  const pendingReply = state.pending[pending.msgId];
  if (pendingReply && Date.now() <= (pendingReply.expires_at || 0)) {
    const seq = Number(pendingReply.next_seq) || 1;
    const configuredMax = Math.max(1, Number(cfg.maxRepliesPerMessage) || 5);
    const maxReplies = pending.chatType === "c2c" ? Math.min(4, configuredMax) : configuredMax;
    if (seq <= maxReplies) {
      try {
        const data = await sendQQPassive(pending.chatType, pending.target, pending.msgId, seq, content, {
          ...mentionOpts,
          keyboard,
        });
        pendingReply.next_seq = seq + 1;
        saveState();
        return data;
      } catch (e) {
        pendingReply.next_seq = seq + 1;
        saveState();
        log(
          "warn",
          `带按钮消息被动发送失败（msg_id=${pending.msgId} msg_seq=${seq}），改试主动消息：${e.message}`,
        );
      }
    }
  }
  return await sendQQActive(pending.chatType, pending.target, content, { ...mentionOpts, keyboard });
}

async function handleAsk(body, mode, signal) {
  const msgId = typeof body?.msg_id === "string" ? body.msg_id.trim() : "";
  if (!msgId) throw httpError(400, "缺少 msg_id");
  const now = Date.now();
  let pendingReply = state.pending[msgId];
  if (pendingReply && now > (pendingReply.expires_at || 0)) pendingReply = null;
  let chatType = body?.chat_type;
  let target = typeof body?.target === "string" ? body.target.trim() : "";
  if (pendingReply) {
    if (chatType && chatType !== pendingReply.chat_type) {
      throw httpError(400, `chat_type 与收到的消息不一致（应为 ${pendingReply.chat_type}）`);
    }
    if (target && target !== pendingReply.target) {
      throw httpError(400, `target 与收到的消息不一致（应为 ${pendingReply.target}）`);
    }
    chatType = pendingReply.chat_type;
    target = pendingReply.target;
  }
  if (chatType !== "c2c" && chatType !== "group") {
    throw httpError(400, "chat_type 必须是 c2c 或 group");
  }
  if (!target) throw httpError(400, "缺少 target（群聊为 group_openid，单聊为 user_openid）");
  const chatKey = chatType === "c2c" ? `c2c:${target}` : `group:${target}`;
  if (!isChatAllowed(chatKey)) {
    throw httpError(403, "该会话不在白名单内，无法发送确认消息");
  }
  let requesterOpenid = String(pendingReply?.user_openid || body?.user_openid || "").trim();
  if (chatType === "c2c" && !requesterOpenid) requesterOpenid = target;
  if (!requesterOpenid) {
    throw httpError(400, "缺少发起人 openid（请通过待回复的 msg_id 调用，或显式提供 user_openid）");
  }
  const userName = String(pendingReply?.user_name || body?.user_name || "").trim();
  const timeoutRaw = Number(body?.timeout_ms);
  const timeoutMs =
    Number.isFinite(timeoutRaw) && timeoutRaw > 0
      ? Math.min(600000, Math.max(5000, Math.trunc(timeoutRaw)))
      : 300000;

  let title = "";
  let detail = "";
  let question = "";
  let options = [];
  let multiSelect = false;
  if (mode === "approval") {
    detail = String(body?.detail ?? body?.text ?? "").trim();
    if (!detail) throw httpError(400, "缺少确认内容 detail");
    title = truncate(String(body?.title || "操作确认").trim() || "操作确认", 60);
    options = defaultApprovalOptions();
  } else {
    question = String(body?.question ?? body?.text ?? "").trim();
    if (!question) throw httpError(400, "缺少问题内容 question");
    title = truncate(String(body?.title || "").trim(), 60);
    detail = String(body?.detail || "").trim();
    multiSelect = body?.multi_select === true || body?.multiSelect === true || body?.multi_select === "true";
    if (body?.options !== undefined && !Array.isArray(body.options)) {
      throw httpError(400, "options 必须是数组");
    }
    const rawOptions = Array.isArray(body?.options) ? body.options : [];
    if (multiSelect && rawOptions.length === 0) {
      throw httpError(400, "多选提问至少需要 1 个选项");
    }
    if (rawOptions.length === 0) {
      options = [];
    } else {
      const normalized = normalizeAskOptions(rawOptions);
      if (!normalized.ok) throw httpError(400, normalized.error);
      options = normalized.options;
    }
  }

  // 同会话旧的待确认请求直接取消（旧卡片的 nonce 随之失效，点击会被忽略）
  const prevNonce = pendingAskByChat.get(chatKey);
  if (prevNonce) {
    const prev = pendingAsks.get(prevNonce);
    if (prev && !prev.settled) {
      finishAskPending(prev, buildAskTerminalResult(prev.mode, "cancelled", "superseded"));
      log("info", `新确认请求覆盖旧的待确认请求：chat_key=${chatKey} old_nonce=${prevNonce}`);
    }
  }

  const nonce = crypto.randomBytes(8).toString("hex");
  const pending = {
    nonce,
    mode,
    chatType,
    target,
    chatKey,
    msgId,
    requesterOpenid,
    userName,
    title,
    detail,
    question,
    options,
    multiSelect,
    timeoutMs,
    createdAt: now,
    expiresAt: now + timeoutMs,
    timer: null,
    resolve: null,
    settled: false,
    messageId: "",
    signal: null,
    abortHandler: null,
  };
  const resultPromise = new Promise((resolve) => {
    pending.resolve = resolve;
  });
  pendingAsks.set(nonce, pending);
  pendingAskByChat.set(chatKey, nonce);
  if (signal) {
    pending.signal = signal;
    pending.abortHandler = () => {
      if (pending.settled) return;
      log("warn", `确认请求等待被调用方中止：nonce=${nonce} chat_key=${chatKey}`);
      finishAskPending(pending, buildAskTerminalResult(mode, "cancelled", "client_aborted"));
    };
    if (signal.aborted) pending.abortHandler();
    else signal.addEventListener("abort", pending.abortHandler, { once: true });
  }
  if (pending.settled) return await resultPromise;

  pending.timer = setTimeout(() => {
    if (pending.settled) return;
    finishAskPending(pending, buildAskTerminalResult(pending.mode, "timeout"));
    log("warn", `等待按钮${pending.mode === "approval" ? "确认" : "选择"}超时：nonce=${nonce} chat_key=${chatKey}`);
    pushDecision({
      msgId,
      chatType,
      chatKey,
      userName,
      userOpenid: requesterOpenid,
      content: truncate(`[按钮超时] ${title || question}`, 140),
      eventType: "INTERACTION_CREATE",
      outcome: "approval_timeout",
      reason: `${Math.round(timeoutMs / 1000)} 秒内未点击按钮`,
    });
  }, timeoutMs);

  try {
    const data = await sendAskMessage(pending);
    pending.messageId = String(data?.id || "");
    log(
      "info",
      `已发送内联按钮${mode === "approval" ? "确认" : "提问"}：nonce=${nonce} chat_key=${chatKey} msg_id=${msgId}`,
    );
  } catch (e) {
    finishAskPending(pending, buildAskTerminalResult(mode, "cancelled", "send_failed"));
    log("error", `发送内联按钮消息失败：nonce=${nonce} chat_key=${chatKey}：${e.message}`);
    throw httpError(502, `发送内联按钮消息失败：${e.message}`);
  }
  return await resultPromise;
}

async function ackInteraction(interactionId) {
  if (!interactionId) return;
  try {
    await qqApi("PUT", `/interactions/${encodeURIComponent(interactionId)}`, { code: 0 });
  } catch (e) {
    log("warn", `回应互动事件失败（id=${interactionId}）：${e.message}`);
  }
}

async function handleInteractionEvent(d) {
  const parsed = parseInteractionEvent(d);
  if (parsed.kind === "menu") {
    await ackInteraction(parsed.id);
    log("info", `收到 QQ 快捷菜单互动（暂未配置菜单动作）：feature=${parsed.featureId || ""}`);
    return;
  }
  if (parsed.kind !== "button") {
    log("debug", `忽略无需回应的互动事件 type=${parsed.rawType}`);
    return;
  }
  // 先回应平台，避免客户端一直 loading；业务处理放在回应之后
  await ackInteraction(parsed.id);
  if (!parsed.decoded) {
    log(
      "warn",
      `收到无法识别的按钮互动：button_data=${truncate(parsed.buttonData, 120)} clicker=${parsed.clickerOpenid || "?"}`,
    );
    return;
  }
  const pending = pendingAsks.get(parsed.decoded.n) || null;
  const check = validateAskClick(parsed, pending, { adminOpenids: parseOpenidList(cfg.adminOpenids) });
  if (check.ok && !isChatAllowed(pending.chatKey)) {
    check.ok = false;
    check.reason = "会话已不在白名单";
  }
  if (!check.ok) {
    log(
      "warn",
      `拒绝按钮点击：${check.reason}（id=${parsed.id || "?"} scene=${parsed.scene || "?"} clicker=${parsed.clickerOpenid || "missing"}）`,
    );
    if (pending) {
      pushDecision({
        msgId: pending.msgId,
        chatType: pending.chatType,
        chatKey: pending.chatKey,
        userName: pending.userName,
        userOpenid: pending.requesterOpenid,
        content: truncate(`[按钮点击被拒] ${pending.title || pending.question}`, 140),
        eventType: "INTERACTION_CREATE",
        outcome: "approval_rejected",
        reason: `${check.reason}（点击者 ${parsed.clickerOpenid || "未知"}）`,
      });
    }
    return;
  }
  const result = buildAskClickResult(pending, check);
  finishAskPending(pending, result);
  log(
    "info",
    `收到按钮${pending.mode === "approval" ? "确认" : "选择"}：nonce=${pending.nonce} chat_key=${pending.chatKey} value=${result.value} clicker=${check.clickerOpenid}`,
  );
  pushDecision({
    msgId: pending.msgId,
    chatType: pending.chatType,
    chatKey: pending.chatKey,
    userName: pending.userName,
    userOpenid: pending.requesterOpenid,
    content: truncate(
      `[按钮${pending.mode === "approval" ? "确认" : "选择"}] ${pending.title || pending.question} → ${result.label || result.value}`,
      140,
    ),
    eventType: "INTERACTION_CREATE",
    outcome:
      pending.mode === "approval"
        ? result.approved
          ? "approval_allow"
          : "approval_deny"
        : "question_selected",
    reason: `点击者 ${check.clickerOpenid}`,
  });
}

// ---------- 本地 HTTP 回复接口 ----------
const server = http.createServer(async (req, res) => {
  const send = (statusCode, obj) => {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(obj));
  };
  try {
    const urlPath = (req.url || "/").split("?")[0];
    if (req.method === "GET" && urlPath === "/health") {
      return send(200, {
        ok: true,
        ws_connected: wsConnected,
        has_token: Boolean(tokenState.token),
        bot_username: botUsername,
        bot_avatar: botAvatar,
        queues_waiting: Object.values(state.queues || {}).reduce((a, l) => a + (Array.isArray(l) ? l.length : 0), 0),
        queues_active: Object.keys(state.activeTasks || {}).length,
      });
    }
    if (req.method === "POST" && urlPath === "/shutdown") {
      const auth = req.headers["authorization"] || "";
      if (auth !== `Bearer ${cfg.replyToken}`) return send(401, { ok: false, error: "unauthorized" });
      send(200, { ok: true });
      setTimeout(() => process.exit(0), 100);
      return;
    }
    if (req.method === "GET" && urlPath === "/tasks") {
      const auth = req.headers["authorization"] || "";
      if (auth !== `Bearer ${cfg.replyToken}`) return send(401, { ok: false, error: "unauthorized" });
      const snapshot = await buildTasksSnapshot();
      return send(200, { ok: true, ...snapshot });
    }
    if (req.method === "GET" && urlPath === "/blocked-chats") {
      const auth = req.headers["authorization"] || "";
      if (auth !== `Bearer ${cfg.replyToken}`) return send(401, { ok: false, error: "unauthorized" });
      return send(200, { ok: true, ...buildBlockedChatsSnapshot() });
    }
    if (req.method === "GET" && urlPath === "/decisions") {
      const auth = req.headers["authorization"] || "";
      if (auth !== `Bearer ${cfg.replyToken}`) return send(401, { ok: false, error: "unauthorized" });
      return send(200, { ok: true, ...buildDecisionsSnapshot() });
    }
    if (req.method === "POST" && urlPath === "/pairing/claims/consume") {
      const auth = req.headers["authorization"] || "";
      if (auth !== `Bearer ${cfg.replyToken}`) return send(401, { ok: false, error: "unauthorized" });
      const claims = Array.isArray(state.pairingClaims) ? state.pairingClaims : [];
      state.pairingClaims = [];
      if (claims.length) saveState();
      return send(200, { ok: true, claims });
    }
    if (
      req.method === "POST" &&
      (urlPath === "/tasks/cancel" || urlPath === "/tasks/retry" || urlPath === "/tasks/clear-recent")
    ) {
      const auth = req.headers["authorization"] || "";
      if (auth !== `Bearer ${cfg.replyToken}`) return send(401, { ok: false, error: "unauthorized" });
      const body = await readJsonBody(req);
      if (urlPath === "/tasks/cancel") return send(200, await cancelTaskFromPanel(body));
      if (urlPath === "/tasks/retry") return send(200, await retryTaskFromPanel(body));
      return send(200, clearRecentTasksFromPanel());
    }
    if (req.method === "POST" && urlPath === "/refresh-config") {
      const auth = req.headers["authorization"] || "";
      if (auth !== `Bearer ${cfg.replyToken}`) return send(401, { ok: false, error: "unauthorized" });
      await refreshRuntimeConfig();
      return send(200, {
        ok: true,
        allowed_chats: Array.isArray(runtimeCfg.allowedChatKeys) ? runtimeCfg.allowedChatKeys.length : null,
        access: {
          c2c: runtimeCfg.c2cAccessMode,
          group: runtimeCfg.groupAccessMode,
          command: runtimeCfg.commandAccessMode,
          messageHandling: runtimeCfg.messageHandlingMode,
        },
      });
    }
    const isAskRoute = urlPath === "/approval" || urlPath === "/ask";
    if (req.method !== "POST" || (urlPath !== "/reply" && urlPath !== "/send" && !isAskRoute)) {
      return send(404, { ok: false, error: "not found" });
    }
    const auth = req.headers["authorization"] || "";
    if (auth !== `Bearer ${cfg.replyToken}`) return send(401, { ok: false, error: "unauthorized" });
    const body = await readJsonBody(req);
    if (isAskRoute) {
      const ac = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) ac.abort();
      });
      const result = await handleAsk(body, urlPath === "/approval" ? "approval" : "question", ac.signal);
      return send(200, result);
    }
    const result = urlPath === "/reply" ? await handleReply(body) : await handleActiveSend(body);
    return send(200, result);
  } catch (e) {
    const code = e.statusCode || 500;
    log("error", `本地回复接口错误：${e.message}`);
    return send(code, { ok: false, error: e.message, sent: e.sent || 0 });
  }
});
// 确认请求会阻塞等待用户点击（最长 10 分钟），放宽 Node 默认 5 分钟的请求超时
server.requestTimeout = 660000;
server.headersTimeout = 65000;

// ---------- QQ WebSocket 网关 ----------
let ws = null;
let wsConnected = false;
let botUsername = "";
let botAvatar = "";
let sessionId = "";
let lastSeq = 0;
async function refreshBotProfile() {
  try {
    const data = await qqApi("GET", "/users/@me");
    if (!data || typeof data !== "object") return;
    if (data.username) botUsername = String(data.username);
    if (data.avatar) {
      // Orca HTML 面板的 CSP 只允许 img-src 'self' data:，远程图片会被拦截；
      // 这里把头像下载为 data URL（s=100 约 5KB）再交给面板展示。
      const avatarUrl = String(data.avatar)
        .replace(/^http:\/\//i, "https://")
        .replace(/([?&])s=\d+/, "$1s=100");
      try {
        const res = await fetch(avatarUrl, { signal: AbortSignal.timeout(10000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length) throw new Error("empty image");
        if (buf.length > 512 * 1024) throw new Error("image too large");
        const contentType = (res.headers.get("content-type") || "image/jpeg").split(";")[0].trim() || "image/jpeg";
        botAvatar = `data:${contentType};base64,${buf.toString("base64")}`;
      } catch (e) {
        log("warn", `下载机器人头像失败：${e.message}`);
      }
    }
    log("info", `已获取机器人资料：${botUsername || "unknown"}${botAvatar ? "（含头像）" : "（无头像）"}`);
  } catch (e) {
    log("warn", `获取机器人资料失败（头像稍后重试）：${e.message}`);
  }
}
let heartbeatTimer = null;
let heartbeatAwaitingAck = false;
let reconnectTimer = null;
let reconnectAttempts = 0;
let shuttingDown = false;
let queue = Promise.resolve();

function enqueue(task) {
  queue = queue.then(task).catch((e) => log("error", `事件处理异常：${e.message}`));
  return queue;
}
function clearHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  heartbeatAwaitingAck = false;
}
function sendHeartbeat() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (heartbeatAwaitingAck) {
    log("warn", "心跳超时未收到 ACK，主动重连");
    try {
      ws.close();
    } catch {
      /* ignore */
    }
    return;
  }
  heartbeatAwaitingAck = true;
  try {
    ws.send(JSON.stringify({ op: 1, d: lastSeq }));
  } catch (e) {
    log("warn", `发送心跳失败：${e.message}`);
  }
}
function startHeartbeat(intervalMs) {
  clearHeartbeat();
  const interval = Math.max(5000, Number(intervalMs) || 30000);
  heartbeatTimer = setInterval(sendHeartbeat, interval);
}

async function sendIdentify() {
  try {
    const token = await getAccessToken();
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(
      JSON.stringify({
        op: 2,
        d: { token: `QQBot ${token}`, intents: (1 << 25) | (1 << 26), shard: [0, 1] },
      }),
    );
    log("info", "已发送 Identify（订阅群聊、C2C 消息与按钮互动）");
  } catch (e) {
    log("error", `Identify 失败：${e.message}`);
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
  }
}
async function sendResume() {
  try {
    const token = await getAccessToken();
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(
      JSON.stringify({
        op: 6,
        d: { token: `QQBot ${token}`, session_id: sessionId, seq: lastSeq },
      }),
    );
    log("info", `已发送 Resume（seq=${lastSeq}）`);
  } catch (e) {
    log("error", `Resume 失败：${e.message}，改为 Identify`);
    sessionId = "";
    lastSeq = 0;
    await sendIdentify();
  }
}

async function handleGatewayMessage(msg) {
  const op = msg?.op;
  if (op === 10) {
    // Hello
    startHeartbeat(msg?.d?.heartbeat_interval);
    if (sessionId && lastSeq > 0) await sendResume();
    else await sendIdentify();
    return;
  }
  if (op === 0) {
    if (typeof msg.s === "number" && msg.s > 0) lastSeq = msg.s;
    const t = msg.t;
    if (t === "READY") {
      sessionId = String(msg?.d?.session_id || "");
      wsConnected = true;
      reconnectAttempts = 0;
      botUsername = String(msg?.d?.user?.username || msg?.d?.user?.id || "");
      log("info", `QQ 机器人已就绪：${botUsername || "unknown"}（session 已保存）`);
      void refreshBotProfile();
      return;
    }
    if (t === "RESUMED") {
      wsConnected = true;
      reconnectAttempts = 0;
      log("info", "QQ 网关会话已恢复（RESUMED）");
      return;
    }
    await handleEvent(t, msg.d || {});
    return;
  }
  if (op === 1) {
    sendHeartbeat();
    return;
  }
  if (op === 11) {
    heartbeatAwaitingAck = false;
    return;
  }
  if (op === 7) {
    log("info", "网关要求重连（OP 7）");
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
    return;
  }
  if (op === 9) {
    log("warn", "网关会话无效（OP 9），重新 Identify");
    sessionId = "";
    lastSeq = 0;
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
    return;
  }
  log("debug", `未知 op=${op}`);
}

function scheduleReconnect() {
  if (shuttingDown || reconnectTimer) return;
  const delay = Math.min(30000, 1000 * 2 ** Math.min(reconnectAttempts, 5));
  reconnectAttempts += 1;
  log("info", `${Math.round(delay / 1000)} 秒后重连 QQ 网关`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectGateway();
  }, delay);
}

async function connectGateway() {
  if (shuttingDown) return;
  clearHeartbeat();
  let url;
  try {
    url = await resolveGatewayUrl();
  } catch (e) {
    log("error", `解析 QQ 网关地址失败：${e.message}`);
    scheduleReconnect();
    return;
  }
  log("info", `连接 QQ 网关：${url}`);
  let socket;
  try {
    socket = new WebSocket(url);
  } catch (e) {
    log("error", `创建 WebSocket 失败：${e.message}`);
    scheduleReconnect();
    return;
  }
  ws = socket;
  socket.addEventListener("open", () => log("info", "WebSocket 已连接，等待 Hello"));
  socket.addEventListener("message", (ev) => {
    enqueue(async () => {
      let raw = ev.data;
      if (typeof raw !== "string") {
        if (raw instanceof ArrayBuffer) raw = Buffer.from(raw).toString("utf8");
        else if (typeof raw?.text === "function") raw = await raw.text();
        else raw = String(raw);
      }
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        log("debug", "收到非 JSON 帧，忽略");
        return;
      }
      await handleGatewayMessage(msg);
    });
  });
  socket.addEventListener("close", (ev) => {
    if (ws === socket) ws = null;
    wsConnected = false;
    clearHeartbeat();
    log("warn", `WebSocket 已关闭：code=${ev.code} reason=${ev.reason || ""}`);
    if (ev.code === 4004) {
      log("warn", "鉴权失败（4004），刷新 access_token");
      tokenState.token = "";
      tokenState.expiresAt = 0;
    }
    if (ev.code === 9001 || ev.code === 9005) {
      sessionId = "";
      lastSeq = 0;
    }
    scheduleReconnect();
  });
  socket.addEventListener("error", (ev) => {
    log("warn", `WebSocket 错误：${ev?.message || ev?.error?.message || "unknown"}`);
  });
}

// ---------- 启动与退出 ----------
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  log("info", "收到退出信号，正在停止桥接");
  cancelAllPendingAsks("shutdown");
  stopAllTyping();
  clearHeartbeat();
  if (reconnectTimer) clearTimeout(reconnectTimer);
  try {
    ws?.close();
  } catch {
    /* ignore */
  }
  try {
    server.close();
  } catch {
    /* ignore */
  }
  saveState();
  setTimeout(() => process.exit(0), 300).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("uncaughtException", (e) => log("error", `未捕获异常：${e.stack || e.message}`));
process.on("unhandledRejection", (e) => log("error", `未处理的 Promise 拒绝：${e?.stack || e}`));

loadState();
cleanupOldAttachments();
setInterval(cleanupOldAttachments, 6 * 60 * 60 * 1000).unref();
server.on("error", (e) => {
  log("error", `本地回复接口启动失败（端口 ${cfg.replyPort}）：${e.message}`);
  process.exit(1);
});
server.listen(cfg.replyPort, "127.0.0.1", async () => {
  log("info", "QQBot 连接器启动（只对接 QQ 官方机器人）");
  log("info", `本地回复接口已监听 127.0.0.1:${cfg.replyPort}`);
  log("info", "允许的私聊/群由 Orca「QQ 消息」卡片的 Only when 过滤条件（body.chat_key in ...）控制");
  // 先等待首次读取「QQ 消息」卡片配置（最多 2 秒），避免启动瞬间绕过白名单
  try {
    await Promise.race([
      refreshRuntimeConfig(),
      new Promise((resolve) => {
        const t = setTimeout(resolve, 2000);
        if (t.unref) t.unref();
      }),
    ]);
  } catch {
    /* ignore */
  }
  setInterval(refreshRuntimeConfig, 20000).unref();
  if (state.activeTasks || state.queues) {
    try {
      resumeTaskQueues();
    } catch (e) {
      log("warn", `恢复任务队列失败：${e.message}`);
    }
  }
  connectGateway();
});
