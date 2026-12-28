// 纯逻辑：唤醒词归一化/边界匹配、mention 解析、本地固定指令、续聊窗口判定。
// 无文件/网络/进程依赖，供 assets/bridge.mjs、src/worker.mjs 与 node:test 复用。

const ZERO_WIDTH_RE = /[\u200B-\u200F\u2060\uFEFF\u180E\u00AD]/g;
const ASCII_WORD_CHAR_RE = /^[A-Za-z0-9_]$/;
const HAN_CHAR_RE = /^\p{Script=Han}$/u;
const HAS_HAN_RE = /\p{Script=Han}/u;
const LETTER_OR_NUMBER_RE = /[\p{L}\p{N}]/u;
const MENTION_TOKEN_RE = /<@(!?)([^<>\s]+)>/g;
const ANY_MENTION_TOKEN_RE = /<@!?[^<>\s]+>/g;

// 统一归一化：NFKC（全角转半角等）、去零宽/软连字符、trim、小写
export function normalizeText(input) {
  return String(input ?? "")
    .normalize("NFKC")
    .replace(ZERO_WIDTH_RE, "")
    .trim()
    .toLowerCase();
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function boundaryClass(ch) {
  if (ASCII_WORD_CHAR_RE.test(ch)) return "[A-Za-z0-9_]";
  if (HAN_CHAR_RE.test(ch)) return "\\p{Script=Han}";
  return "";
}

// ---------- 唤醒词配置解析 / 校验 ----------
export function splitTriggerList(trigger) {
  return String(trigger ?? "")
    .split(/[\n\r,，、]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function splitKeywordList(raw) {
  const text = Array.isArray(raw) ? raw.join("\n") : String(raw ?? "");
  return text
    .split(/[\n\r,，、]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// 解析并去重（按归一化结果去重，保留首次出现的写法）
export function parseWakeKeywordList(raw) {
  const out = [];
  const seen = new Set();
  for (const item of splitKeywordList(raw)) {
    const keyword = String(item ?? "")
      .normalize("NFKC")
      .replace(ZERO_WIDTH_RE, "")
      .trim();
    const key = normalizeText(keyword);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(keyword);
  }
  return out;
}

export function collectCommandTriggers(commands) {
  const out = [];
  for (const cmd of Array.isArray(commands) ? commands : []) {
    if (!cmd) continue;
    for (const part of splitTriggerList(cmd.trigger)) out.push(part);
  }
  return out;
}

// 校验唤醒词配置：
// - 空值忽略（允许清空唤醒词，仅保留 @ 与续聊）
// - 重复词自动去重并在 duplicates 返回
// - 中文至少 2 字、英文/数字至少 3 个字符，否则报错
// - 与固定指令触发词完全相同时给出 warning（不阻止保存）
export function validateWakeKeywords(raw, { commandTriggers = [] } = {}) {
  const keywords = [];
  const errors = [];
  const warnings = [];
  const duplicates = [];
  const seen = new Set();
  const triggerByNorm = new Map();
  for (const item of Array.isArray(commandTriggers) ? commandTriggers : []) {
    for (const part of splitTriggerList(item)) {
      const norm = normalizeText(part);
      if (norm && !triggerByNorm.has(norm)) triggerByNorm.set(norm, part);
    }
  }
  for (const item of splitKeywordList(raw)) {
    const cleaned = String(item ?? "")
      .normalize("NFKC")
      .replace(ZERO_WIDTH_RE, "")
      .trim();
    const norm = normalizeText(cleaned);
    if (!norm) continue;
    if (!LETTER_OR_NUMBER_RE.test(norm)) {
      errors.push(`唤醒词「${cleaned}」需要包含中文、字母或数字`);
      continue;
    }
    if (seen.has(norm)) {
      duplicates.push(cleaned);
      continue;
    }
    const len = Array.from(norm).length;
    const minLen = HAS_HAN_RE.test(norm) ? 2 : 3;
    if (len < minLen) {
      errors.push(
        `唤醒词「${cleaned}」太短（中文至少 2 个字，英文/数字至少 3 个字符），容易误唤醒`,
      );
      continue;
    }
    seen.add(norm);
    keywords.push(cleaned);
    for (const triggerText of triggerByNorm.values()) {
      if (matchWakeKeyword(triggerText, [cleaned])) {
        warnings.push(`唤醒词「${cleaned}」与固定指令触发词「${triggerText}」冲突，可能被固定指令优先响应`);
        break;
      }
    }
  }
  return { ok: errors.length === 0, keywords, errors, warnings, duplicates };
}

// ---------- 唤醒词匹配 ----------
function sortedKeywords(keywords) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(keywords) ? keywords : []) {
    const original = String(raw ?? "").trim();
    const norm = normalizeText(original);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push({ original, norm, length: Array.from(norm).length });
  }
  out.sort((a, b) => b.length - a.length);
  return out;
}

// 词边界规则：
// - 英文/数字/下划线边界：关键词首尾若是 [A-Za-z0-9_]，相邻字符不能是 [A-Za-z0-9_]
// - 中文边界：关键词首尾若是汉字，相邻字符不能是汉字（避免「小助理」命中「小助理员」「我的小助理朋友」）
export function buildKeywordPattern(keyword, { global = false } = {}) {
  const norm = normalizeText(keyword);
  if (!norm) return null;
  const chars = Array.from(norm);
  const leftClass = boundaryClass(chars[0]);
  const rightClass = boundaryClass(chars[chars.length - 1]);
  let pattern = escapeRegExp(norm);
  if (leftClass) pattern = `(?<!${leftClass})${pattern}`;
  if (rightClass) pattern = `${pattern}(?!${rightClass})`;
  return new RegExp(pattern, global ? "gu" : "u");
}

// 返回实际命中的关键词（保留配置中的原始写法），未命中返回 null
export function matchWakeKeyword(text, keywords) {
  const normalized = normalizeText(text);
  if (!normalized) return null;
  for (const kw of sortedKeywords(keywords)) {
    const re = buildKeywordPattern(kw.original);
    if (re && re.test(normalized)) return kw.original;
  }
  return null;
}

// 最长词优先剥离唤醒词；返回归一化后的文本
export function stripWakeKeywords(text, keywords) {
  let s = normalizeText(text);
  if (!s) return "";
  for (const kw of sortedKeywords(keywords)) {
    const re = buildKeywordPattern(kw.original, { global: true });
    if (!re) continue;
    s = s.replace(re, " ");
  }
  return s.replace(/\s+/g, " ").trim();
}

export function normalizeCommandText(text, wakeKeywords = []) {
  return stripWakeKeywords(text, wakeKeywords)
    .replace(/^[\s,，。.!！?？~～、:：;；]+/, "")
    .replace(/[\s,，。.!！?？~～]+$/g, "")
    .trim();
}

// ---------- mention 解析 ----------
export function isSelfMention(mention) {
  return Boolean(mention && (mention.is_you === true || mention.bot === true));
}

function mentionNickname(mention) {
  return String(mention?.member_nickname || mention?.username || "").trim();
}

// 分析入站消息：
// - displayContent：展示/上下文用，保留 @群友昵称 / @全体成员
// - matchText：匹配/指令用，仅保留用户自写正文（所有 mention 占位与结构化昵称均被剔除）
// - selfMentioned / mentionAll / mentionedOther：结构化 mention 判定结果
export function analyzeMessage(d, opts = {}) {
  const rawContent = String(d?.content ?? "");
  const mentions = Array.isArray(d?.mentions) ? d.mentions.filter(Boolean) : [];
  const forceSelfMention = opts.forceSelfMention === true;

  const mentionById = new Map();
  for (const m of mentions) {
    if (m.scope === "all") continue;
    const id = String(m.member_openid || m.id || m.user_openid || "").trim();
    if (id && !mentionById.has(id)) mentionById.set(id, m);
  }

  let selfMentioned = forceSelfMention;
  let mentionAll = false;
  let unknownTokenSeen = false;
  const selfMentions = [];
  const otherMentions = [];
  for (const m of mentions) {
    if (m.scope === "all") {
      mentionAll = true;
      continue;
    }
    if (isSelfMention(m)) {
      selfMentioned = true;
      selfMentions.push(m);
    } else {
      otherMentions.push(m);
    }
  }

  const displayContent = rawContent
    .replace(MENTION_TOKEN_RE, (token, bang, id) => {
      if (/^all$/i.test(id)) {
        mentionAll = true;
        return "@全体成员";
      }
      const mention = mentionById.get(id);
      if (!mention) {
        if (!forceSelfMention) unknownTokenSeen = true;
        return "";
      }
      const nickname = mentionNickname(mention);
      if (isSelfMention(mention)) {
        selfMentioned = true;
        return nickname ? `@${nickname}` : "@机器人";
      }
      return nickname ? `@${nickname}` : "@群友";
    })
    .trim();

  // 匹配文本：先去掉所有 <@id>/<@!id>/<@all> 占位
  let matchText = rawContent.replace(ANY_MENTION_TOKEN_RE, " ");
  // 兼容事件直接给出 @昵称 而非 token 的情况：仅剔除结构化 mentions 中的昵称（最长优先）
  const nicknames = mentions
    .filter((m) => m.scope !== "all")
    .map((m) => mentionNickname(m))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  for (const nickname of nicknames) {
    const chars = Array.from(nickname);
    const rightClass = boundaryClass(chars[chars.length - 1]);
    const pattern = new RegExp(`@${escapeRegExp(nickname)}${rightClass ? `(?!${rightClass})` : ""}`, "gu");
    matchText = matchText.replace(pattern, " ");
  }
  matchText = matchText.trim();

  // 本地指令文本：只剥离 @机器人 mention（以及 GROUP_AT 事件隐含的机器人 mention），
  // 其他群友 mention 占位保留，避免 @张三 被当成空/被剥离后误触发指令
  let commandText = rawContent.replace(MENTION_TOKEN_RE, (token, bang, id) => {
    if (/^all$/i.test(id)) return token;
    const mention = mentionById.get(id);
    if (mention && isSelfMention(mention)) return " ";
    if (!mention && forceSelfMention) return " ";
    return token;
  });
  const selfNicknames = selfMentions
    .map((m) => mentionNickname(m))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  for (const nickname of selfNicknames) {
    const chars = Array.from(nickname);
    const rightClass = boundaryClass(chars[chars.length - 1]);
    const pattern = new RegExp(`@${escapeRegExp(nickname)}${rightClass ? `(?!${rightClass})` : ""}`, "gu");
    commandText = commandText.replace(pattern, " ");
  }
  commandText = commandText.replace(/[ \t]+/g, " ").trim();

  const mentionedOther = otherMentions.length > 0 || unknownTokenSeen || mentionAll;
  return {
    rawContent,
    displayContent,
    matchText,
    commandText,
    selfMentioned,
    mentionAll,
    mentionedOther,
    selfMentions,
    otherMentions,
  };
}

// 兼容旧调用：仅返回展示用 content
export function formatIncomingContent(d) {
  return analyzeMessage(d).displayContent;
}

// ---------- 本地固定指令 ----------
// text 可以是纯文本（不会剥离任何 @xxx），也可以是 analyzeMessage 的结果；
// requireWake=true 时要求 selfMentioned 或 matchText 命中唤醒词（用于群全量消息）。
export function detectLocalCommand(input, options = {}) {
  const commands = Array.isArray(options.commands) ? options.commands : [];
  const wakeKeywords = Array.isArray(options.wakeKeywords) ? options.wakeKeywords : [];
  const requireWake = options.requireWake === true;
  let text = "";
  if (input && typeof input === "object") {
    const matchText = String(input.matchText ?? "");
    const keywordMatched = Boolean(matchWakeKeyword(matchText, wakeKeywords));
    if (requireWake && !input.selfMentioned && !keywordMatched) return null;
    // 命中唤醒词时用剔除全部 mention 的自写正文；否则只剥离 @机器人 mention
    text = keywordMatched ? matchText : String(input.commandText ?? matchText);
  } else {
    text = String(input ?? "");
  }
  const cmdText = normalizeCommandText(text, wakeKeywords);
  if (!cmdText) return null;
  for (const cmd of commands) {
    if (!cmd || cmd.enabled === false) continue;
    for (const trigger of splitTriggerList(cmd.trigger)) {
      const t = normalizeText(trigger);
      if (!t) continue;
      if (cmd.action === "cancel") {
        const m = new RegExp(`^${escapeRegExp(t)}(?:\\s*第?\\s*(\\d+)\\s*条?)?$`, "u").exec(cmdText);
        if (m) return { action: "cancel", index: m[1] ? Number(m[1]) : null, command: cmd };
      } else if (cmdText === t) {
        return { action: cmd.action || "text", command: cmd };
      }
    }
  }
  return null;
}

// ---------- 续聊窗口 ----------
export function isRealGroupWakeReason(reason) {
  return reason === "mention" || reason === "keyword";
}

// 窗口从上次真实唤醒（或机器人明确回复）起算 N 分钟，固定过期
export function isWithinWakeWindow(lastWakeAt, now, windowMs) {
  const last = Number(lastWakeAt) || 0;
  const current = Number(now) || 0;
  const span = Math.max(0, Number(windowMs) || 0);
  if (!last || span <= 0) return false;
  return current >= last && current - last <= span;
}

export function resolveGroupWakeReason(options = {}) {
  const {
    selfMentioned = false,
    keywordMatched = false,
    mentionedOther = false,
    lastWakeAt = 0,
    now = Date.now(),
    windowMs = 0,
  } = options;
  if (selfMentioned) return "mention";
  if (keywordMatched) return "keyword";
  // followup 中 @其他群友且未 @机器人：不续聊、不转发
  if (mentionedOther) return "";
  if (isWithinWakeWindow(lastWakeAt, now, windowMs)) return "followup";
  return "";
}
