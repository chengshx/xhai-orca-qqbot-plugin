// 纯逻辑：解析 Orca「QQ 消息」自动化 prompt 中的 [qqbot-config] 块。
// 启动/读取失败时 fail closed：初始唤醒词为空、续聊窗口为 0，不硬编码默认唤醒词兜底。
import { parseWakeKeywordList } from "./matching.mjs";

export const DEFAULT_WAKE_WINDOW_MINUTES = 10;
export const DEFAULT_LOCAL_COMMANDS = [
  { trigger: "查看队列,队列状态,队列", action: "queue", replies: [], description: "查看当前会话的任务队列", enabled: true },
  { trigger: "任务进度,进度", action: "progress", replies: [], description: "查看当前会话的任务进度与最近完成", enabled: true },
  { trigger: "取消排队", action: "cancel", replies: [], description: "取消自己排队或正在处理的任务（可加序号：取消排队 2）", enabled: true },
  { trigger: "重试,重试上次", action: "retry", replies: [], description: "重试最近失败/超时的任务", enabled: true },
  { trigger: "重置对话,新对话,清空上下文,new,reset,clear", action: "reset", replies: [], description: "清空当前会话上下文，开始新对话", enabled: true },
  { trigger: "ping,bot-ping,延迟", action: "ping", replies: [], description: "检测机器人响应延迟", enabled: true },
  { trigger: "版本,bot-version,version", action: "version", replies: [], description: "查看插件版本", enabled: true },
  { trigger: "状态,bot-status,status,会话状态", action: "status", replies: [], description: "查看当前会话状态", enabled: true },
  { trigger: "我是谁,bot-me,me,我的openid", action: "me", replies: [], description: "查看当前用户与群 OpenID", enabled: true },
  { trigger: "帮助,指令", action: "help", replies: [], description: "查看可用固定指令", enabled: true },
];
const RUNTIME_ACTIONS = new Set(["queue", "progress", "cancel", "retry", "reset", "ping", "version", "status", "me", "help", "text"]);

export function defaultRuntimeCommands() {
  return DEFAULT_LOCAL_COMMANDS.map((c) => ({ ...c, replies: [...c.replies] }));
}

export function sanitizeRuntimeCommands(raw) {
  if (!Array.isArray(raw)) return defaultRuntimeCommands();
  const out = [];
  for (const item of raw.slice(0, 30)) {
    if (!item || typeof item !== "object") continue;
    out.push({
      trigger: String(item.trigger || "").trim(),
      action: RUNTIME_ACTIONS.has(item.action) ? item.action : "text",
      replies: Array.isArray(item.replies) ? item.replies.map((r) => String(r ?? "")).filter(Boolean) : [],
      description: String(item.description || "").trim(),
      enabled: item.enabled !== false,
    });
  }
  return out;
}

export function sanitizeRuntimePhrases(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, val] of Object.entries(raw)) {
    if (!Array.isArray(val)) continue;
    const list = val.map((x) => String(x ?? "").trim()).filter(Boolean);
    if (list.length) out[key] = list;
  }
  return out;
}

export function decodePromptJson(map, key) {
  if (!map || !map[key]) return null;
  try {
    return JSON.parse(Buffer.from(map[key], "base64").toString("utf8"));
  } catch {
    return null;
  }
}

export function parsePromptConfig(prompt) {
  const block = /\[qqbot-config\]([\s\S]*?)\[\/qqbot-config\]/.exec(String(prompt || ""));
  if (!block) return null;
  const out = {};
  for (const line of block[1].split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

// 桥接启动时的初始运行时配置（fail closed：未成功读取到卡片配置前不启用任何唤醒词/续聊）
export function createInitialRuntimeConfig() {
  return {
    wakeKeywords: [],
    wakeWindowMinutes: 0,
    allowedChatKeys: null,
    commands: defaultRuntimeCommands(),
    phrases: {},
  };
}

// 解析 prompt 中的运行时配置；
// - 没有 [qqbot-config] 块返回 null（调用方沿用当前已加载配置）
// - prompt 缺少 wakeKeywords 字段时不回退硬编码默认，而是沿用已加载配置（没有则为空）
export function runtimeCfgFromPrompt(prompt, previous = {}) {
  const map = parsePromptConfig(prompt);
  if (!map) return null;
  let wakeKeywords;
  if (Object.prototype.hasOwnProperty.call(map, "wakeKeywords")) {
    wakeKeywords = parseWakeKeywordList(map.wakeKeywords);
  } else {
    wakeKeywords = Array.isArray(previous?.wakeKeywords) ? parseWakeKeywordList(previous.wakeKeywords) : [];
  }
  let wakeWindowMinutes;
  if (Object.prototype.hasOwnProperty.call(map, "wakeWindowMinutes")) {
    const n = Number(map.wakeWindowMinutes);
    wakeWindowMinutes =
      Number.isFinite(n) && n >= 0 && n <= 1440 ? n : DEFAULT_WAKE_WINDOW_MINUTES;
  } else if (
    previous &&
    Number.isFinite(Number(previous.wakeWindowMinutes)) &&
    Number(previous.wakeWindowMinutes) >= 0 &&
    Number(previous.wakeWindowMinutes) <= 1440
  ) {
    wakeWindowMinutes = Number(previous.wakeWindowMinutes);
  } else {
    wakeWindowMinutes = DEFAULT_WAKE_WINDOW_MINUTES;
  }
  const rawCommands = decodePromptJson(map, "commandsBase64");
  const rawPhrases = decodePromptJson(map, "phrasesBase64");
  const commands = rawCommands === null ? defaultRuntimeCommands() : sanitizeRuntimeCommands(rawCommands);
  const phrases = sanitizeRuntimePhrases(rawPhrases);
  return { wakeKeywords, wakeWindowMinutes, commands, phrases };
}
