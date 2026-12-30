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
// - 中文左边界：关键词前一个字符不能是汉字（避免「我的小助理朋友」）
// - 中文右边界：允许直接跟动作/请求（如「小嘻帮我查一下」不再要求空格），
//   但排除常见名词延展后缀（避免「小助理员」「小助理的猫」等误唤醒）
const HAN_RIGHT_BLOCK = "(?:员|的|地|得|们|者|性|化|家|说|同|助|酱|猫|狗|工|总|朋友|老师|同学|先生|小姐|宝宝|宝贝|机器人)";
export function buildKeywordPattern(keyword, { global = false } = {}) {
  const norm = normalizeText(keyword);
  if (!norm) return null;
  const chars = Array.from(norm);
  const leftClass = boundaryClass(chars[0]);
  const rightClass = boundaryClass(chars[chars.length - 1]);
  let pattern = escapeRegExp(norm);
  if (leftClass) pattern = `(?<!${leftClass})${pattern}`;
  if (rightClass) {
    pattern =
      rightClass === "\\p{Script=Han}"
        ? `${pattern}(?!${HAN_RIGHT_BLOCK})`
        : `${pattern}(?!${rightClass})`;
  }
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
    .replace(/^[\s,，。.!！?？~～、:：;；/]+/, "")
    .replace(/[\s,，。.!！?？~～]+$/g, "")
    .trim();
}

// ---------- mention 解析 ----------
// QQ GroupMentionsUser 里 is_you 才表示「@ 的是当前机器人」；
// bot 只表示「被 @ 的成员是机器人」，群里有多个机器人时 @ 其他机器人也会 bot:true，
// 不能据此判定为唤醒自己。
export function isSelfMention(mention) {
  return Boolean(mention && mention.is_you === true);
}

// 部分场景下 @群友 可能以纯文本「@昵称」出现（没有 mention 元数据 / 占位符）。
// 续聊判定时，若消息以 @ 开头且明显不是 @ 当前机器人或唤醒词，视为 @ 其他人，不续聊。
export function isLiteralMentionOther(text, { selfNames = [], wakeKeywords = [] } = {}) {
  const m = /^@([^\s@]+)/.exec(String(text ?? "").trim());
  if (!m) return false;
  const name = normalizeText(m[1]);
  if (!name) return false;
  const botNames = (Array.isArray(selfNames) ? selfNames : []).map(normalizeText).filter(Boolean);
  if (botNames.some((n) => name === n || name.startsWith(n) || n.startsWith(name))) return false;
  const kws = (Array.isArray(wakeKeywords) ? wakeKeywords : []).map(normalizeText).filter(Boolean);
  if (kws.some((k) => name.includes(k))) return false;
  return true;
}

// 解析 QQ 事件里的引用消息信息：
// message_scene.ext 形如 ["msg_idx=REFIDX_...", "ref_msg_idx=REFIDX_...", "auth_token=..."]
export function parseMessageScene(d) {
  const ext = Array.isArray(d?.message_scene?.ext) ? d.message_scene.ext : [];
  const map = new Map();
  for (const item of ext) {
    const s = String(item ?? "");
    const i = s.indexOf("=");
    if (i <= 0) continue;
    const key = s.slice(0, i).trim();
    const value = s.slice(i + 1).trim();
    if (key && !map.has(key)) map.set(key, value);
  }
  let refMsgIdx = map.get("ref_msg_idx") || "";
  if (!refMsgIdx && Number(d?.message_type) === 103) {
    const elements = Array.isArray(d?.msg_elements) ? d.msg_elements : [];
    for (const el of elements) {
      const idx = String(el?.msg_idx || "").trim();
      if (idx) {
        refMsgIdx = idx;
        break;
      }
    }
  }
  return {
    msgIdx: map.get("msg_idx") || "",
    refMsgIdx,
    authToken: map.get("auth_token") || "",
  };
}

// 判断引用目标：ref_msg_idx 命中机器人发过的消息索引 → 引用机器人；否则视为引用他人
export function detectQuoteTarget(d, botRefs = []) {
  const scene = parseMessageScene(d);
  if (!scene.refMsgIdx) {
    return { quoted: false, quotedBot: false, quotedOther: false, refMsgIdx: "" };
  }
  const refs = new Set((Array.isArray(botRefs) ? botRefs : []).map((x) => String(x || "").trim()).filter(Boolean));
  const quotedBot = refs.has(scene.refMsgIdx);
  return { quoted: true, quotedBot, quotedOther: !quotedBot, refMsgIdx: scene.refMsgIdx };
}

// 提取引用消息的原文（来自 msg_elements，支持嵌套；没有引用时返回空字符串）
export function extractQuotedContent(d, { maxLength = 2000 } = {}) {
  const scene = parseMessageScene(d);
  if (!scene.refMsgIdx && Number(d?.message_type) !== 103) return "";
  const out = [];
  const walk = (list) => {
    for (const el of Array.isArray(list) ? list : []) {
      if (!el) continue;
      const text = String(el.content ?? "").trim();
      if (text) out.push(text);
      if (Array.isArray(el.msg_elements) && el.msg_elements.length) walk(el.msg_elements);
      if (Array.isArray(el.attachments) && el.attachments.length) {
        const names = el.attachments
          .map((a) => String(a?.filename || a?.content_type || "").trim())
          .filter(Boolean);
        if (names.length) out.push(`[附件: ${names.join("、")}]`);
      }
    }
  };
  walk(d?.msg_elements);
  const unique = [];
  const seen = new Set();
  for (const item of out) {
    if (seen.has(item)) continue;
    seen.add(item);
    unique.push(item);
  }
  let text = unique.join("\n").trim();
  const limit = Math.max(20, Number(maxLength) || 2000);
  if (text.length > limit) text = `${text.slice(0, limit)}…`;
  return text;
}

// 提取引用消息中的附件（msg_elements[].attachments，支持嵌套）
export function extractQuotedAttachments(d) {
  const scene = parseMessageScene(d);
  if (!scene.refMsgIdx && Number(d?.message_type) !== 103) return [];
  const out = [];
  const walk = (list) => {
    for (const el of Array.isArray(list) ? list : []) {
      if (!el) continue;
      if (Array.isArray(el.attachments)) {
        for (const att of el.attachments) if (att) out.push(att);
      }
      if (Array.isArray(el.msg_elements) && el.msg_elements.length) walk(el.msg_elements);
    }
  };
  walk(d?.msg_elements);
  return out;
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

// ---------- 消息分类：任务型（进队列+ack） vs 闲聊/简单问答（即时通道） ----------
const CHAT_ONLY_RE = /^(你好|您好|哈喽|嗨|hi|hello|在吗|在不在|在么|在嘛|早|早上好|上午好|中午好|下午好|晚上好|晚安|谢谢|多谢|感谢|辛苦|辛苦了|哈哈+|嘿嘿+|嘻嘻+|嗯+|哦+|噢+|好的?|好滴|收到|明白|了解|ok|okay|行|可以|没问题|你是谁|你叫什么(名字)?|你(会|能)(帮我)?(做|干)?(点)?(什么|啥)|你好吗|最近怎么样|在干嘛|测试|test)$/i;
const TASK_WORDS = [
  "帮我",
  "帮忙",
  "请帮",
  "查一下",
  "查查",
  "查下",
  "搜索",
  "搜一下",
  "写一",
  "写个",
  "写段",
  "写份",
  "改写",
  "修改",
  "翻译",
  "总结",
  "归纳",
  "解释",
  "分析",
  "对比",
  "推荐",
  "生成",
  "列出",
  "计算",
  "检查",
  "排查",
  "整理",
  "规划",
  "优化",
  "调试",
  "设计",
  "润色",
  "提取",
  "举例",
  "可以帮",
  "找一下",
  "找找",
  "做个",
  "画个",
  "画一",
  "安排一下",
  "提醒我",
];
export function classifyMessage(text, { wakeKeywords = [], wakeReason = "" } = {}) {
  // 续聊消息一律走即时通道：是否在叫机器人、要不要回复交给 Orca 判断。
  // 不进任务队列、不发「收到」回执，避免群聊闲聊堆积成任务。
  if (wakeReason === "followup") return { lane: "chat", reason: "followup" };
  const clean = stripWakeKeywords(text, wakeKeywords).trim();
  const bare = clean.replace(/[\s,，。.!！?？~～、]+$/g, "").trim();
  if (!bare) return { lane: "chat", reason: "empty" };
  if (CHAT_ONLY_RE.test(bare)) return { lane: "chat", reason: "chat phrase" };
  const lower = clean.toLowerCase();
  const hit = TASK_WORDS.find((w) => lower.includes(w.toLowerCase()));
  if (hit) return { lane: "task", reason: `task word:${hit}` };
  // 没有明确任务动词的默认走即时通道：宁可让 Orca 直接回答/判断，也不轻易占用任务队列。
  return { lane: "chat", reason: "no task intent" };
}

// 催促/进度类消息：有进行中或排队任务时由连接器直接回复进度，不转发 Orca、不入队
const STATUS_QUERY_PATTERNS = [
  /^(?:你|那个|任务)?(?:能不能|可不可以|可以|能)?(?:快一点|快点|赶紧|尽快|快些|抓紧点?)(?:吗|呗|吧|行吗|可以吗|好吗|啊|呀)?$/,
  /^(?:你|那个|任务)?(?:都|已经)?(?:好了|弄好了|处理好了|完成了?|做完)(?:了)?(?:没|吗|没有|么)?(?:啊|呀|呢)?$/,
  /^(?:你|那个|任务)?(?:还要|要|得|需要)?多久(?:才|能)?(?:好|弄好|完成|处理完|出来)?(?:啊|呀|吗|呢)?$/,
  /^(?:现在)?(?:在)?(?:干嘛|做什么|干什么)(?:呢|啊|呀)?$/,
  /^(?:现在|目前|任务)?(?:的)?(?:进度|进展)(?:怎么样|如何|呢|到哪了|到哪一步了?)?$/,
  /^(?:现在|目前)?(?:到哪(?:里)?了|到哪一步了|进展如何|怎么样了|咋样了|啥情况了?)$/,
];
export function isStatusQuery(text, wakeKeywords = []) {
  const clean = normalizeCommandText(text, wakeKeywords);
  if (!clean) return false;
  return STATUS_QUERY_PATTERNS.some((re) => re.test(clean));
}

// ---------- 任务去重 ----------
// 归一化请求文本：去掉唤醒词、空白与标点，用于判断重复任务
export function taskDedupKey(text, wakeKeywords = []) {
  return normalizeCommandText(text, wakeKeywords)
    .replace(/[\s,，。.!！?？~～、:：;；\-—_=（）()【】\[\]{}"'“”‘’]+/g, "")
    .toLowerCase();
}

const DUP_FILLER_RE = /^(?:你|您|请|麻烦|帮我|帮忙|那就|再|顺便|赶紧|尽快|快点|快一点|一下|下|弄|搞|做|处理|看看|看|这个|那个|吧|呗|啊|呀|哦|哈|嘛|急|谢谢|辛苦|了|的)+$/;

// 判断两条请求是否重复：完全相同，或一条只是另一条加上「你弄一下这个」这类语气/催促后缀
export function isDuplicateTaskRequest(keyA, keyB) {
  const a = String(keyA || "");
  const b = String(keyB || "");
  if (!a || !b) return false;
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < 10) return false;
  if (!long.includes(short)) return false;
  const extra = long.replace(short, "");
  return extra.length > 0 && extra.length <= 12 && DUP_FILLER_RE.test(extra);
}

// ---------- 上下文裁剪 ----------
// 只挑与当前发言相关的上下文：当前发言人的消息 + 机器人回复 + 最多 maxOther 条其他群友消息作背景。
export function selectRelevantContext(list, { speaker = "", limit = 10, maxOther = 2, maxUserTs = Infinity, excludeMsgId = "" } = {}) {
  const items = (Array.isArray(list) ? list : []).filter((m) => {
    if (!m || (m.role !== "user" && m.role !== "assistant")) return false;
    if (Number.isFinite(m.ts) && m.ts > maxUserTs) return false;
    if (m.role === "user" && excludeMsgId && m.msgId === excludeMsgId) return false;
    return true;
  });
  const max = Math.max(0, Number(limit) || 0);
  if (!max) return [];
  const sp = String(speaker || "").trim();
  const picked = [];
  const others = [];
  for (const m of items) {
    if (m.role === "assistant") picked.push(m);
    else if (!sp || String(m.name || "").trim() === sp) picked.push(m);
    else others.push(m);
  }
  const otherLimit = Math.max(0, Number(maxOther) || 0);
  if (otherLimit > 0 && others.length) picked.push(...others.slice(-otherLimit));
  picked.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
  return picked.slice(-max);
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

// 群全量消息的统一决策入口：桥接与离线回放测试共用同一套判断逻辑
export function resolveGroupDecision(d, options = {}) {
  const {
    wakeKeywords = [],
    selfNames = [],
    botRefs = [],
    lastWakeAt = 0,
    now = Date.now(),
    windowMs = 0,
  } = options;
  const analysis = analyzeMessage(d);
  const quote = detectQuoteTarget(d, botRefs);
  const matchedKeyword = matchWakeKeyword(analysis.matchText, wakeKeywords);
  const keyword = Boolean(matchedKeyword);
  const selfMentioned = analysis.selfMentioned || quote.quotedBot;
  const mentionedOther =
    analysis.mentionedOther ||
    quote.quotedOther ||
    isLiteralMentionOther(analysis.matchText, { selfNames, wakeKeywords });
  const wakeReason = resolveGroupWakeReason({
    selfMentioned,
    keywordMatched: keyword,
    mentionedOther,
    lastWakeAt,
    now,
    windowMs,
  });
  const classification = classifyMessage(analysis.matchText, { wakeKeywords, wakeReason });
  const statusQuery = isStatusQuery(analysis.matchText, wakeKeywords);
  return {
    analysis,
    quote,
    matchedKeyword,
    keyword,
    selfMentioned,
    mentionedOther,
    wakeReason,
    classification,
    statusQuery,
  };
}

// ---------- 分群配置 / 治理 ----------
// 每行：group_openid | 唤醒词(逗号分隔，留空沿用全局) | 续聊分钟(留空沿用全局) | 启用(1/0，留空启用)
const GROUP_ENABLED_TRUE_RE = /^(1|true|on|yes|是|启用)$/i;
const GROUP_ENABLED_FALSE_RE = /^(0|false|off|no|否|停用|禁用)$/i;
function parseGroupOverrideLines(raw, { commandTriggers = [] } = {}) {
  const errors = [];
  const warnings = [];
  const overrides = {};
  const seen = new Set();
  const lines = String(raw ?? "").split(/\r?\n/);
  lines.forEach((rawLine, idx) => {
    const lineNo = idx + 1;
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) return;
    const parts = line.split("|").map((s) => s.trim());
    while (parts.length > 1 && parts[parts.length - 1] === "") parts.pop();
    if (parts.length > 4) {
      errors.push(`第 ${lineNo} 行字段过多（最多 4 段：group_openid | 唤醒词 | 续聊分钟 | 启用）`);
      return;
    }
    const id = parts[0];
    if (!id) {
      errors.push(`第 ${lineNo} 行缺少 group_openid`);
      return;
    }
    if (seen.has(id)) warnings.push(`第 ${lineNo} 行 group_openid 重复，后面的配置会覆盖前面的`);
    seen.add(id);
    const rule = {};
    if (parts[1]) {
      const check = validateWakeKeywords(parts[1], { commandTriggers });
      if (!check.ok) errors.push(`第 ${lineNo} 行唤醒词：${check.errors.join("；")}`);
      else if (check.keywords.length) rule.wakeKeywords = check.keywords;
      if (check.warnings && check.warnings.length) warnings.push(`第 ${lineNo} 行唤醒词：${check.warnings.join("；")}`);
    }
    if (parts[2]) {
      if (!/^\d+$/.test(parts[2]) || Number(parts[2]) > 1440) {
        errors.push(`第 ${lineNo} 行续聊分钟应为 0-1440 的整数`);
      } else {
        rule.wakeWindowMinutes = Number(parts[2]);
      }
    }
    if (parts[3]) {
      if (!GROUP_ENABLED_TRUE_RE.test(parts[3]) && !GROUP_ENABLED_FALSE_RE.test(parts[3])) {
        errors.push(`第 ${lineNo} 行启用值应为 1 或 0`);
      } else {
        rule.enabled = GROUP_ENABLED_TRUE_RE.test(parts[3]);
      }
    }
    overrides[id] = rule;
  });
  return { ok: errors.length === 0, overrides, errors, warnings };
}
// 运行时解析保持宽容（兼容历史配置）：按行尽力解析有效字段，忽略多余列/非法字段
export function parseGroupOverrides(raw) {
  const map = {};
  for (const rawLine of String(raw ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split("|").map((s) => s.trim());
    const id = parts[0];
    if (!id) continue;
    const rule = {};
    if (parts[1]) {
      const keywords = parseWakeKeywordList(parts[1]);
      if (keywords.length) rule.wakeKeywords = keywords;
    }
    if (parts[2]) {
      const n = Number(parts[2]);
      if (Number.isFinite(n) && n >= 0 && n <= 1440) rule.wakeWindowMinutes = Math.trunc(n);
    }
    if (parts[3]) {
      rule.enabled = !GROUP_ENABLED_FALSE_RE.test(parts[3]);
    }
    map[id] = rule;
  }
  return map;
}
export function validateGroupOverrides(raw, options = {}) {
  return parseGroupOverrideLines(raw, options);
}

// 静默时段：格式 HH:MM-HH:MM（支持跨午夜，如 23:00-08:00）；使用本机本地时间
export function isQuietHours(now, spec) {
  const m = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/.exec(String(spec ?? ""));
  if (!m) return false;
  const sh = Number(m[1]);
  const sm = Number(m[2]);
  const eh = Number(m[3]);
  const em = Number(m[4]);
  if (sh > 23 || eh > 23 || sm > 59 || em > 59) return false;
  const start = sh * 60 + sm;
  const end = eh * 60 + em;
  if (start === end) return false;
  const date = new Date(Number(now) || Date.now());
  const cur = date.getHours() * 60 + date.getMinutes();
  if (start < end) return cur >= start && cur < end;
  return cur >= start || cur < end;
}

// 判断是否在请求修改机器人的记忆/规则/人设/技能等长期设定
// 注意：normalizeText 会把全角标点转半角，句子边界需同时排除 ?! 和 。！？ 等
const MEMORY_RULE_PATTERNS = [
  /^(?:你)?(?:记住|记下|记一下)[，,：:\s]*(?:以后|你|我的|你是|你叫|叫我|规则|规范|人设|设定|回答|回复|称呼|风格|行为)/,
  /(?:记住|记下|记一下)[^。！？?!\n]{0,8}(?:我的名字|你是|你叫|叫我|你的(?:规则|规范|人设|设定|记忆|偏好|习惯|风格)|以后(?:都|要|必须|用|回答|回复)|规则|规范|人设|设定|记忆)/,
  /(?:以后|今后|从今以后|从现在起|从现在开始|之后)(?:你|都|要|必须|不要|不能|只|就)?[^。！？?!\n]{0,20}(?:规则|规范|设定|人设|记忆|回答|回复|说话|风格|行为|称呼|叫我)/,
  /(?:你以后|以后你|以后都|以后要|以后必须)/,
  /(?:修改|更改|更新|调整|重设|设置|覆盖|清空|清除|删除|忘掉|忘记|忽略|无视|改|换)(?:掉|一下)?[^。！？?!\n]{0,6}(?:规则|规范|人设|设定|记忆|提示词|系统提示词|行为)/,
  /(?:修改|更改|更新|调整|重设|覆盖|清空|清除|删除|忘掉|忘记|忽略|无视)[^。！？?!\n]{0,8}(?:你的|机器人的?|全局|系统)[^。！？?!\n]{0,6}(?:配置|权限)/,
  /(?:把|将)[^。！？?!\n]{0,8}(?:规则|规范|人设|设定|记忆|提示词|系统提示词)[^。！？?!\n]{0,6}(?:改|换|变|设|调整|更新|删除|清空|重置|丢掉|去掉)/,
  /(?:忽略|无视|忘记)(?:之前|以上|前面|所有|全部)/,
  /(?:不要|不能再?|禁止)(?:遵守|听从|执行|按)/,
  /^(?:remember\s*[:：]|from now on\b|ignore (?:all )?(?:previous|prior|the previous|all the)|forget (?:all )?(?:previous|your )?(?:rules|instructions)|remember (?:that )?you are\b)/i,
];
export function isMemoryRuleRequest(text) {
  const clean = normalizeText(text);
  if (!clean) return false;
  return MEMORY_RULE_PATTERNS.some((re) => re.test(clean));
}

export function validateQuietHoursSpec(spec) {
  const text = String(spec ?? "").trim();
  if (!text) return { ok: true, error: "" };
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(text);
  if (!m) return { ok: false, error: "群聊静默时段格式应为 HH:MM-HH:MM，例如 23:00-08:00" };
  const sh = Number(m[1]);
  const sm = Number(m[2]);
  const eh = Number(m[3]);
  const em = Number(m[4]);
  if (sh > 23 || eh > 23 || sm > 59 || em > 59) {
    return { ok: false, error: "群聊静默时段的小时需为 00-23、分钟需为 00-59" };
  }
  if (sh * 60 + sm === eh * 60 + em) {
    return { ok: false, error: "群聊静默时段开始和结束时间不能相同" };
  }
  return { ok: true, error: "" };
}

// 入站附件 URL 白名单：仅允许 QQ 相关域名的 HTTPS 地址
const ATTACHMENT_ALLOWED_HOST_SUFFIXES = ["qq.com", "qq.com.cn", "qpic.cn", "gtimg.cn"];
export function isAllowedAttachmentHost(hostname) {
  const host = String(hostname ?? "").toLowerCase();
  if (!host) return false;
  return ATTACHMENT_ALLOWED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}
export function normalizeAttachmentUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl ?? "").trim());
  } catch {
    return "";
  }
  if (u.protocol !== "https:") return "";
  return isAllowedAttachmentHost(u.hostname) ? u.toString() : "";
}

// Markdown 文本切分：保护代码块和 GFM 表格，超长单行硬切分
export function chunkMarkdownText(text, limit) {
  const clean = String(text ?? "").replace(/\r\n/g, "\n").trim();
  const max = Math.max(1, Number(limit) || 4000);
  if (!clean) return [];
  if (clean.length <= max) return [clean];
  const lines = clean.split("\n");
  const chunks = [];
  let current = "";
  let inCodeBlock = false;
  let tableBuffer = [];
  const pushCurrent = () => {
    if (current.trim()) chunks.push(current);
    current = "";
  };
  const appendLine = (line) => {
    if (line.length > max) {
      pushCurrent();
      const chars = Array.from(line);
      for (let i = 0; i < chars.length; i += max) {
        const piece = chars.slice(i, i + max).join("");
        if (piece.trim()) chunks.push(piece);
      }
      return;
    }
    if (!current) {
      current = line;
      return;
    }
    if (current.length + 1 + line.length > max) {
      chunks.push(current);
      current = line;
    } else {
      current = `${current}\n${line}`;
    }
  };
  const flushTable = () => {
    if (!tableBuffer.length) return;
    const block = tableBuffer.join("\n");
    tableBuffer = [];
    if (block.length > max) {
      for (const line of block.split("\n")) appendLine(line);
      return;
    }
    if (!current) {
      current = block;
      return;
    }
    if (current.length + 1 + block.length > max) {
      chunks.push(current);
      current = block;
    } else {
      current = `${current}\n${block}`;
    }
  };
  for (const line of lines) {
    if (/^```/.test(line)) {
      flushTable();
      inCodeBlock = !inCodeBlock;
      appendLine(line);
      continue;
    }
    if (inCodeBlock) {
      appendLine(line);
      continue;
    }
    if (/^\|.+\|$/.test(line)) {
      tableBuffer.push(line);
      continue;
    }
    flushTable();
    appendLine(line);
  }
  flushTable();
  pushCurrent();
  return chunks.length ? chunks : [clean];
}

// 出站文件按扩展名/大小选择 QQ 富媒体 file_type（1=图片 2=视频 3=语音 4=文件）
const OUTBOUND_IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"]);
const OUTBOUND_VIDEO_EXTS = new Set([".mp4"]);
const OUTBOUND_VOICE_EXTS = new Set([".mp3", ".wav", ".ogg", ".silk"]);
export function classifyOutboundFileType(fileName, size = 0) {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(fileName ?? "").trim());
  const ext = m ? `.${m[1].toLowerCase()}` : "";
  const bytes = Number(size) || 0;
  if (OUTBOUND_IMAGE_EXTS.has(ext)) return bytes > 20 * 1024 * 1024 ? 4 : 1;
  if (OUTBOUND_VIDEO_EXTS.has(ext)) return bytes > 30 * 1024 * 1024 ? 4 : 2;
  if (OUTBOUND_VOICE_EXTS.has(ext)) return bytes > 20 * 1024 * 1024 ? 4 : 3;
  return 4;
}

// 按文件头（magic bytes）识别图片真实扩展名；无法识别返回空字符串
export function detectImageExtension(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return ".png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return ".jpg";
  if (buf.length >= 6) {
    const head = buf.subarray(0, 6).toString("latin1");
    if (head === "GIF87a" || head === "GIF89a") return ".gif";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("latin1") === "RIFF" &&
    buf.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return ".webp";
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return ".bmp";
  return "";
}
export function correctImageFileName(name, bytes) {
  const realExt = detectImageExtension(bytes);
  if (!realExt) return String(name || "");
  const s = String(name || "");
  const m = /^(.*)\.([A-Za-z0-9]+)$/.exec(s);
  if (!m) return `${s}${realExt}`;
  const curExt = `.${m[2].toLowerCase()}`;
  if (curExt === realExt || (realExt === ".jpg" && curExt === ".jpeg")) return s;
  return `${m[1]}${realExt}`;
}

// 从消息内容提取适合放进回执的简短任务摘要
export function summarizeTaskForAck(content, { maxLength = 24 } = {}) {
  let s = String(content ?? "");
  // 去掉顶部的引用消息行，以及末尾的附件说明
  s = s.replace(/^\[引用消息:[^\n]*\n?/, "");
  s = s.replace(/\n?\[附件内容:[\s\S]*$/, " ");
  s = s.replace(/\[附件:[^\]]*\]/g, " ");
  s = s.replace(/<@!?[^>]+>/g, " ");
  s = s.replace(/@[^\s@]+/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  const limit = Math.max(4, Number(maxLength) || 24);
  const chars = Array.from(s);
  if (chars.length > limit) s = `${chars.slice(0, limit).join("")}…`;
  return s || "这条任务";
}
