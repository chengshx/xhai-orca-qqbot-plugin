// 内联按钮确认/审批的纯逻辑：button_data 编解码、键盘渲染、互动事件解析与点击校验。
// 供 assets/bridge.mjs 与 node:test 复用；不依赖网络或文件。

export const BUTTON_GROUP_ID = "approval"; // 平台对 group_id 长度/字符敏感，保持短纯字母
export const BUTTON_LABEL_MAX = 10;
export const ASK_MAX_OPTIONS = 6;
export const ASK_BUTTON_TYPES = { approval: "approval", question: "question" };

export function buttonLabel(text, max = BUTTON_LABEL_MAX) {
  const chars = Array.from(String(text ?? "").trim());
  if (chars.length <= max) return chars.join("");
  return `${chars.slice(0, Math.max(1, max - 1)).join("")}…`;
}

export function encodeButtonData(data) {
  return JSON.stringify(data);
}

export function decodeButtonData(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.t !== ASK_BUTTON_TYPES.approval && parsed.t !== ASK_BUTTON_TYPES.question) return null;
    if (typeof parsed.n !== "string" || !parsed.n) return null;
    if (!Number.isInteger(parsed.i) || parsed.i < 0) return null;
    return { t: parsed.t, n: parsed.n, i: parsed.i };
  } catch {
    return null;
  }
}

export function defaultApprovalOptions() {
  return [
    { label: "✅ 允许一次", value: "allow", style: 1, visitedLabel: "✓ 已允许" },
    { label: "❌ 拒绝", value: "deny", style: 0, visitedLabel: "✓ 已拒绝" },
  ];
}

/** 规范化可选按钮：1..6 个，每个含 label/value，style 仅 0/1；allowEmpty 用于自由文本提问 */
export function normalizeAskOptions(rawOptions, { allowEmpty = false } = {}) {
  if (!Array.isArray(rawOptions)) return { ok: false, error: "options 必须是数组" };
  if (rawOptions.length === 0 && allowEmpty) return { ok: true, options: [] };
  if (rawOptions.length < 1) return { ok: false, error: "至少需要 1 个选项" };
  if (rawOptions.length > ASK_MAX_OPTIONS) return { ok: false, error: `最多支持 ${ASK_MAX_OPTIONS} 个选项` };
  const out = [];
  const seen = new Set();
  for (let i = 0; i < rawOptions.length; i++) {
    const item = rawOptions[i];
    const label =
      typeof item === "string" ? item.trim() : item && typeof item === "object" ? String(item.label ?? "").trim() : "";
    if (!label) return { ok: false, error: `第 ${i + 1} 个选项缺少 label` };
    if (label.length > 40) return { ok: false, error: `第 ${i + 1} 个选项 label 过长（最多 40 字）` };
    const value =
      item && typeof item === "object" && item.value !== undefined && item.value !== null && String(item.value).trim()
        ? String(item.value).trim()
        : label;
    if (seen.has(value)) return { ok: false, error: `选项值重复：${value}` };
    seen.add(value);
    const style = item && typeof item === "object" && Number(item.style) === 1 ? 1 : 0;
    const visitedLabel =
      item && typeof item === "object" && item.visitedLabel ? String(item.visitedLabel).trim() : "✓ 已选择";
    out.push({ label, value, style, visitedLabel });
  }
  return { ok: true, options: out };
}

export function buildAskKeyboard(nonce, options, mode = "approval") {
  const type = mode === "question" ? ASK_BUTTON_TYPES.question : ASK_BUTTON_TYPES.approval;
  const perRow = options.length <= 2 ? options.length : 2;
  const rows = [];
  for (let i = 0; i < options.length; i += perRow) {
    rows.push({
      buttons: options.slice(i, i + perRow).map((option, offset) => {
        const idx = i + offset;
        return {
          id: `opt${idx}`,
          render_data: {
            label: buttonLabel(option.label),
            visited_label: buttonLabel(option.visitedLabel || "✓ 已选择"),
            style: option.style === 1 ? 1 : 0,
          },
          action: {
            type: 1,
            permission: { type: 2 },
            click_limit: 1,
            data: encodeButtonData({ t: type, n: nonce, i: idx }),
          },
          group_id: BUTTON_GROUP_ID,
        };
      }),
    });
  }
  return { content: { rows } };
}

/** 渲染确认/提问文本；detail/question 截断避免超长 Markdown 被平台拒绝 */
export function formatAskText({
  mode = "approval",
  title = "",
  detail = "",
  question = "",
  options = [],
  timeoutMs = 300000,
  multiSelect = false,
  hasButtons = true,
} = {}) {
  const minutes = Math.max(1, Math.round((Number(timeoutMs) || 300000) / 60000));
  if (mode === "approval") {
    const lines = [`🔐 **${String(title || "操作确认").trim() || "操作确认"}**`];
    const body = String(detail || "").trim();
    if (body) {
      lines.push("");
      lines.push(body.slice(0, 1800));
    }
    lines.push("");
    lines.push(`> 👇 请在 ${minutes} 分钟内点击下方按钮确认；超时或拒绝时不会执行。`);
    return lines.join("\n");
  }
  const lines = [];
  const heading = String(title || "").trim();
  const body = String(detail || "").trim();
  const prompt = String(question || "").trim();
  if (heading) lines.push(`**${heading}**`);
  if (body) lines.push(body.slice(0, 1500));
  if (prompt) lines.push(`${prompt.slice(0, 1500)}${multiSelect ? "（可多选）" : ""}`);
  options.forEach((option, index) => {
    lines.push(`${index + 1}. ${option.label}`);
  });
  lines.push("");
  if (!options.length) {
    lines.push(`> 💬 请直接回复你的答案（${minutes} 分钟内有效）`);
  } else if (multiSelect) {
    lines.push(`> 💡 回复多个编号即可多选（如 1,3），也可以直接输入你的想法（${minutes} 分钟内有效）`);
  } else if (hasButtons) {
    lines.push(`> 👇 点击下方按钮选择，或回复编号/直接输入你的想法（${minutes} 分钟内有效）`);
  } else {
    lines.push(`> 💡 回复编号选择，或直接输入你的想法（${minutes} 分钟内有效）`);
  }
  return lines.join("\n");
}

/**
 * 把用户对单选/多选/自由文本提问的文本回复解析为答案（对齐 dsh answer-parser 语义）。
 * - 纯数字/分隔符：按编号选择（多选可多个，单选取第一个）
 * - 与选项 label/value 完全一致（忽略大小写）：选中该选项
 * - 多选时支持用逗号/顿号/分号分隔多个 label/value
 * - 其余非空文本作为自由文本答案 custom 返回
 */
export function parseAskTextAnswer(options, text, { multiSelect = false } = {}) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const opts = Array.isArray(options) ? options : [];
  const makeResult = (indices, custom = "") => {
    const unique = [...new Set(indices)].filter((i) => i >= 0 && i < opts.length);
    return {
      indices: unique,
      selected_values: unique.map((i) => String(opts[i]?.value ?? "")),
      selected_labels: unique.map((i) => String(opts[i]?.label ?? "")),
      custom,
    };
  };
  if (opts.length > 0) {
    if (/^[\d\s,，、;；./]+$/.test(raw)) {
      const nums = [...raw.matchAll(/\d+/g)]
        .map((m) => parseInt(m[0], 10))
        .filter((n) => n >= 1 && n <= opts.length);
      if (nums.length > 0) {
        const picked = multiSelect ? nums : nums.slice(0, 1);
        return makeResult(picked.map((n) => n - 1));
      }
    }
    const lower = raw.toLowerCase();
    const exact = opts.findIndex((o) => {
      const label = String(o?.label ?? "").trim().toLowerCase();
      const value = String(o?.value ?? "").trim().toLowerCase();
      return label === lower || value === lower;
    });
    if (exact >= 0) return makeResult([exact]);
    if (multiSelect) {
      const parts = raw
        .split(/[,，、;；\n]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      if (parts.length > 1) {
        const indices = [];
        for (const part of parts) {
          const idx = opts.findIndex((o) => {
            const label = String(o?.label ?? "").trim().toLowerCase();
            const value = String(o?.value ?? "").trim().toLowerCase();
            return label === part || value === part;
          });
          if (idx >= 0) indices.push(idx);
        }
        if (indices.length === parts.length) return makeResult(indices);
      }
    }
  }
  return makeResult([], raw);
}

/** 解析 QQ INTERACTION_CREATE 事件（字段位于 event.data.resolved） */
export function parseInteractionEvent(event) {
  if (!event || typeof event !== "object") return { kind: null, rawType: undefined };
  const rawType = event.type ?? event.data?.type;
  if (Number(rawType) === 12) {
    const groupOpenid = String(event.group_openid || "");
    return {
      kind: "menu",
      id: String(event.id || ""),
      scene: groupOpenid ? "group" : "c2c",
      peerId: groupOpenid || String(event.user_openid || ""),
      featureId: String(event.data?.resolved?.feature_id || ""),
      rawType: 12,
    };
  }
  // 缺省 type 时按消息按钮（11）处理，兼容旧载荷
  if (rawType !== undefined && rawType !== null && Number(rawType) !== 11) {
    return { kind: null, rawType };
  }
  const groupOpenid = String(event.group_openid || "");
  const userOpenid = String(event.user_openid || "");
  const chatTypeNum = Number(event.chat_type);
  const scene = groupOpenid || event.scene === "group" || chatTypeNum === 1
    ? "group"
    : userOpenid || event.scene === "c2c" || chatTypeNum === 2
      ? "c2c"
      : "";
  const resolved = event.data?.resolved && typeof event.data.resolved === "object" ? event.data.resolved : {};
  const clickerOpenid =
    scene === "group"
      ? String(event.group_member_openid || event.user_openid || "")
      : String(event.user_openid || "");
  return {
    kind: "button",
    id: String(event.id || ""),
    scene,
    peerId: scene === "group" ? groupOpenid : userOpenid,
    clickerOpenid,
    messageId: String(resolved.message_id || ""),
    buttonId: String(resolved.button_id || ""),
    buttonData: typeof resolved.button_data === "string" ? resolved.button_data : "",
    decoded: decodeButtonData(resolved.button_data),
    rawType: rawType === undefined || rawType === null ? 11 : Number(rawType),
  };
}

export function parseOpenidList(raw) {
  const text = Array.isArray(raw) ? raw.join("\n") : String(raw ?? "");
  return text
    .split(/[\s,，;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 校验按钮点击是否可结算 pending 的确认/提问。
 * 必须同时满足：nonce 匹配、会话匹配、点击者在允许名单（发起人本人或管理员/主人）内、选项下标合法。
 */
export function validateAskClick(click, pending, { adminOpenids = [] } = {}) {
  if (!click || click.kind !== "button") return { ok: false, reason: "不是按钮互动事件" };
  if (!pending) return { ok: false, reason: "没有对应的待确认请求（可能已超时或已完成）" };
  const decoded = click.decoded;
  if (!decoded) return { ok: false, reason: "按钮数据无法解析" };
  const expectedType = pending.mode === "question" ? ASK_BUTTON_TYPES.question : ASK_BUTTON_TYPES.approval;
  if (decoded.t !== expectedType) return { ok: false, reason: "按钮类型不匹配" };
  if (decoded.n !== pending.nonce) return { ok: false, reason: "按钮 nonce 不匹配" };
  if (!click.scene || click.scene !== pending.chatType) return { ok: false, reason: "会话类型不匹配" };
  if (!click.peerId || click.peerId !== pending.target) return { ok: false, reason: "会话目标不匹配" };
  const options = Array.isArray(pending.options) ? pending.options : [];
  if (decoded.i < 0 || decoded.i >= options.length) return { ok: false, reason: "选项下标越界" };
  const clicker = String(click.clickerOpenid || "").trim();
  if (!clicker) return { ok: false, reason: "缺少点击者 openid" };
  const requester = String(pending.requesterOpenid || "").trim();
  if (!requester) return { ok: false, reason: "缺少发起人 openid，无法校验点击者" };
  const admins = Array.isArray(adminOpenids) ? adminOpenids : parseOpenidList(adminOpenids);
  if (clicker !== requester && !admins.includes(clicker)) {
    return { ok: false, reason: "点击者不是发起人或管理员" };
  }
  return { ok: true, index: decoded.i, option: options[decoded.i], clickerOpenid: clicker };
}
