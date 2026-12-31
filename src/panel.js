// Xhai QQBot panel controller (HTML frame, talks to worker via orca.plugin.request)
const $ = (id) => document.getElementById(id);

const CONFIG_INPUT_IDS = [
  "botName",
  "appId",
  "allowedC2C",
  "allowedGroups",
  "c2cAccessMode",
  "groupAccessMode",
  "wakeKeywords",
  "wakeWindowMinutes",
  "groupReplyMentionMode",
  "groupMemberNicknames",
  "replyPort",
  "maxContextMessages",
  "maxReplyChars",
  "taskTimeoutMinutes",
  "maxQueueLength",
  "maxAttachmentMB",
  "attachmentMaxTotalMB",
  "attachmentRetentionDays",
  "taskProgressNotifyMinutes",
  "adminOpenids",
  "ownerTitle",
  "groupOverrides",
  "groupMemoryPolicy",
  "commandAccessMode",
  "commandOpenids",
  "messageHandlingMode",
  "sessionIdleTimeoutMinutes",
  "groupRateLimitPerMinute",
  "groupQuietHours",
  "groupPrompt",
  "directPrompt",
  "sendFileRestrictPaths",
  "sendFileExtraRoots",
  "orcaCliPath",
];

const ADVANCED_DEFAULTS = {
  replyPort: 17890,
  maxContextMessages: 10,
  maxReplyChars: 4000,
  taskTimeoutMinutes: 15,
  maxQueueLength: 20,
  maxAttachmentMB: 50,
  attachmentMaxTotalMB: 500,
  attachmentRetentionDays: 7,
  taskProgressNotifyMinutes: 2,
  adminOpenids: "",
  ownerTitle: "主人",
  groupOverrides: "",
  groupMemoryPolicy: "admin",
  commandAccessMode: "open",
  commandOpenids: "",
  messageHandlingMode: "queue",
  sessionIdleTimeoutMinutes: 0,
  groupRateLimitPerMinute: 10,
  groupQuietHours: "",
  groupPrompt: "",
  directPrompt: "",
  sendFileRestrictPaths: false,
  sendFileExtraRoots: "",
  autoStart: true,
  orcaCliPath: "",
};

const TAB_IDS = ["overview", "config", "personalize", "queue", "logs"];
const TAB_STORAGE_KEY = "xhai-qqbot-active-tab";
const QUEUE_POLL_MS = 2000;
const TOAST_DURATION_MS = 2000;

const CATEGORY_META = {
  running: { title: "执行中", badge: "success", dot: "running" },
  waiting: { title: "等待中", badge: "warning", dot: "waiting" },
  pending: { title: "待处理", badge: "primary", dot: "pending" },
};

const RECENT_STATUS_META = {
  completed: { label: "已完成", badge: "success" },
  failed: { label: "失败", badge: "danger" },
  timeout: { label: "超时", badge: "warning" },
  ignored: { label: "已忽略", badge: "neutral" },
  cancelled: { label: "已取消", badge: "neutral" },
  missed: { label: "未响应", badge: "danger" },
  refused: { label: "被拒绝", badge: "danger" },
  unverifiable: { label: "未确认", badge: "warning" },
  unavailable: { label: "不可用", badge: "danger" },
};

let bindPollTimer = null;
let currentBinding = null;
let busy = false;
let toastTimer = null;
let currentStatus = null;
let currentLogsText = "";
let activeTab = "overview";
let tasksBusy = false;
let blockedBusy = false;
let decisionsBusy = false;
let personalizeReady = false;
const personalizeMeta = {
  actions: [],
  phraseCategories: [],
  defaults: { commands: [], phrases: {} },
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function shortText(value, head = 4, tail = 4) {
  const s = String(value || "");
  if (!s) return "—";
  if (s.length <= head + tail + 1) return s;
  return `${s.slice(0, head)}…${s.slice(-tail)}`;
}

function fmtClock(ts) {
  const n = Number(ts) || 0;
  if (!n) return "—";
  try {
    return new Date(n).toLocaleTimeString("zh-CN", {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "—";
  }
}

function fmtDuration(ms) {
  let s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  const h = Math.floor(m / 60);
  return `${h} 小时 ${m % 60} 分`;
}

function showToast(message, kind = "info") {
  const node = $("toast");
  if (!node) return;
  const tone = kind === "ok" || kind === "error" ? kind : "info";
  node.textContent = String(message || "");
  // 统一 Toast 样式与时长：先重置隐藏态再显示，确保每次弹出动画都会重播
  node.className = "toast hidden";
  void node.offsetWidth;
  node.className = `toast ${tone}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.className = "toast hidden";
    toastTimer = null;
  }, TOAST_DURATION_MS);
}

async function req(name, input) {
  try {
    const res = await orca.plugin.request(name, input ?? {});
    return res ?? { ok: false, error: "插件没有返回结果" };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

async function withBusy(fn) {
  if (busy) return;
  busy = true;
  const buttons = document.querySelectorAll("button");
  buttons.forEach((b) => (b.disabled = true));
  try {
    await fn();
  } finally {
    busy = false;
    buttons.forEach((b) => (b.disabled = false));
  }
}

function val(id) {
  const node = $(id);
  return node ? node.value : "";
}

function setVal(id, value) {
  const node = $(id);
  if (node) node.value = typeof value === "boolean" ? String(value) : value ?? "";
}

let knownBots = [];

function syncBotOptions(selected) {
  const sel = $("botName");
  if (!sel) return;
  const names = [];
  for (const bot of knownBots) {
    if (bot && bot.name && !names.includes(bot.name)) names.push(bot.name);
  }
  const wanted = String(selected ?? sel.value ?? "").trim();
  if (wanted && !names.includes(wanted)) names.unshift(wanted);
  sel.replaceChildren();
  if (!names.length) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "（点「刷新列表」读取 Orca 机器人）";
    sel.appendChild(opt);
    return;
  }
  if (!wanted) {
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "请选择 Orca 机器人";
    sel.appendChild(placeholder);
  }
  for (const name of names) {
    const opt = document.createElement("option");
    opt.value = name;
    opt.textContent = name;
    sel.appendChild(opt);
  }
  if (wanted) sel.value = wanted;
}

function renderDiagnostics(res) {
  const list = $("diagnosticsList");
  const hint = $("diagnosticsHint");
  if (!list) return;
  list.replaceChildren();
  const checks = Array.isArray(res?.checks) ? res.checks : [];
  if (!checks.length) {
    if (hint) hint.textContent = res?.error || "没有自检结果";
    return;
  }
  for (const check of checks) {
    const row = el("div", "diag-row");
    const status = check.status === "ok" ? "success" : check.status === "warn" ? "warning" : "danger";
    const badgeText = check.status === "ok" ? "正常" : check.status === "warn" ? "注意" : "异常";
    row.append(el("span", `badge ${status}`, badgeText));
    row.append(el("span", "diag-label", check.label || check.id || ""));
    const detail = el("span", "diag-detail", check.detail || "");
    detail.title = check.detail || "";
    row.append(detail);
    list.append(row);
  }
  const s = res.summary || {};
  if (hint) {
    hint.textContent = `自检完成：正常 ${s.ok || 0} 项，注意 ${s.warn || 0} 项，异常 ${s.error || 0} 项`;
    hint.className = s.error ? "hint error" : s.warn ? "hint warn" : "hint ok";
  }
}

async function runDiagnostics() {
  const btn = $("runDiagnosticsBtn");
  if (btn) {
    btn.disabled = true;
    btn.classList.add("is-loading");
  }
  try {
    const res = await req("xhai.diagnostics.run", {});
    if (res.ok) {
      renderDiagnostics(res);
      const s = res.summary || {};
      showToast(
        s.error ? `自检发现 ${s.error} 项异常` : s.warn ? `自检完成，${s.warn} 项需注意` : "自检全部正常",
        s.error ? "error" : s.warn ? "info" : "ok",
      );
    } else {
      showToast(res.error || "自检失败", "error");
    }
    return res;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.classList.remove("is-loading");
    }
  }
}

function bindIsActive(phase) {
  return phase === "starting" || phase === "waiting" || phase === "saving";
}

let currentMembers = [];
let editingMemberOpenid = "";
let lastMemberSignature = "";

function renderMembers(members) {
  const list = $("memberList");
  if (!list) return;
  const arr = Array.isArray(members) ? members : [];
  const signature = JSON.stringify(arr);
  if (signature === lastMemberSignature) return;
  lastMemberSignature = signature;
  currentMembers = arr;
  const count = $("memberCount");
  if (count) count.textContent = `共 ${arr.length} 条`;
  list.replaceChildren();
  if (!arr.length) {
    list.appendChild(el("div", "muted small", "白名单为空；可手动填写上面的文本框、用配对码认领，或从拦截会话加入。"));
    return;
  }
  for (const member of arr) {
    const row = el("div", "member-row");
    row.dataset.openid = member.openid || "";
    row.appendChild(el("span", "badge neutral", member.listLabel || member.purpose || "名单"));
    if (editingMemberOpenid === member.openid) {
      const input = document.createElement("input");
      input.type = "text";
      input.className = "member-edit-input";
      input.value = member.nickname || "";
      input.maxLength = 80;
      input.placeholder = "输入昵称（最多 80 字）";
      const actions = el("div", "member-actions");
      const saveBtn = el("button", "btn primary sm", "保存");
      saveBtn.type = "button";
      const cancelBtn = el("button", "btn ghost sm", "取消");
      cancelBtn.type = "button";
      const finish = async (save) => {
        if (!save) {
          editingMemberOpenid = "";
          lastMemberSignature = "";
          renderMembers(currentMembers);
          return;
        }
        const res = await req("xhai.whitelist.rename", { openid: member.openid, nickname: input.value.trim() });
        editingMemberOpenid = "";
        if (res.ok) {
          applyStatus(res, { quiet: true });
          showToast(res.message || "昵称已更新", "ok");
        } else {
          showToast(res.error || "改名失败", "error");
          lastMemberSignature = "";
          renderMembers(currentMembers);
        }
      };
      saveBtn.addEventListener("click", () => void finish(true));
      cancelBtn.addEventListener("click", () => void finish(false));
      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          void finish(true);
        } else if (ev.key === "Escape") {
          void finish(false);
        }
      });
      actions.append(saveBtn, cancelBtn);
      row.append(input, actions);
      list.appendChild(row);
      setTimeout(() => input.focus(), 0);
      continue;
    }
    row.appendChild(el("span", "member-name", member.nickname || "（未命名）"));
    const idEl = el("span", "member-id", member.openid || "");
    idEl.title = member.openid || "";
    row.appendChild(idEl);
    const actions = el("div", "member-actions");
    const renameBtn = el("button", "btn ghost sm", "改名");
    renameBtn.type = "button";
    renameBtn.addEventListener("click", () => {
      editingMemberOpenid = member.openid;
      lastMemberSignature = "";
      renderMembers(currentMembers);
    });
    const removeBtn = el("button", "btn ghost sm", "移除");
    removeBtn.type = "button";
    removeBtn.addEventListener("click", async () => {
      if (removeBtn.disabled) return;
      removeBtn.disabled = true;
      const res = await req("xhai.whitelist.remove", { openid: member.openid, purpose: member.purpose });
      if (res.ok) {
        applyStatus(res, { quiet: true });
        showToast(res.warning ? `${res.message}；${res.warning}` : res.message || "已移除", res.warning ? "info" : "ok");
      } else {
        showToast(res.error || "移除失败", "error");
        removeBtn.disabled = false;
      }
    });
    actions.append(renameBtn, removeBtn);
    row.appendChild(actions);
    list.appendChild(row);
  }
}

function renderPairing(pairing) {
  const list = $("pairingList");
  if (!list) return;
  renderMembers(pairing?.members);
  const challenges = Array.isArray(pairing?.challenges) ? pairing.challenges : [];
  list.replaceChildren();
  if (!challenges.length) {
    list.appendChild(el("div", "muted small", "暂无进行中的配对码"));
    return;
  }
  for (const ch of challenges) {
    const card = el("div", "pairing-item");
    const head = el("div", "pairing-head");
    const code = el("strong", "pairing-code", ch.code || "");
    const meta = el("span", "muted small", `${ch.purposeLabel || ch.purpose || ""} · 有效至 ${fmtClock(ch.expiresAt)}`);
    const copyBtn = el("button", "btn ghost sm", "复制");
    copyBtn.type = "button";
    copyBtn.dataset.copyPair = ch.code || "";
    const endBtn = el("button", "btn ghost sm", "作废");
    endBtn.type = "button";
    endBtn.dataset.endPair = ch.code || "";
    const actions = el("div", "row");
    actions.append(copyBtn, endBtn);
    head.append(code, meta, actions);
    card.appendChild(head);
    const claimList = el("div", "pairing-claims");
    const claims = Array.isArray(ch.claims) ? ch.claims : [];
    if (!claims.length) {
      claimList.appendChild(el("div", "muted small", "等待用户在 QQ 中发送配对码…"));
    } else {
      for (const c of claims) {
        const stateLabel = c.state === "added" ? "已加入" : c.state === "existing" ? "已在名单" : "已撤销";
        const who = c.nickname ? `${c.nickname}（${shortText(c.openid, 4, 4)}）` : shortText(c.openid, 4, 4);
        const cls = c.state === "revoked" ? "pairing-claim revoked" : "pairing-claim";
        claimList.appendChild(el("div", cls, `${stateLabel} · ${who}`));
      }
    }
    card.appendChild(claimList);
    list.appendChild(card);
  }
}

function renderBindState(binding) {
  const box = $("qrBindBox");
  const img = $("qrBindImg");
  const status = $("qrBindStatus");
  const hint = $("qrBindHint");
  const startBtn = $("startQrBindBtn");
  const refreshBtn = $("refreshQrBtn");
  const cancelBtn = $("cancelQrBtn");
  if (!box || !status) return;
  const phase = binding?.phase || "idle";
  const active = bindIsActive(phase);
  box.classList.toggle("hidden", !(active || phase === "completed" || phase === "failed"));
  if (startBtn) {
    startBtn.classList.toggle("hidden", active);
    startBtn.disabled = active;
    startBtn.textContent = phase === "completed" || phase === "failed" ? "重新获取二维码" : "获取绑定二维码";
  }
  if (img) {
    if (phase === "waiting" && binding && binding.qrSvg) {
      if (img.dataset.src !== binding.qrSvg) {
        img.dataset.src = binding.qrSvg;
        img.src = binding.qrSvg;
      }
      img.classList.remove("hidden");
    } else {
      img.classList.add("hidden");
      img.removeAttribute("src");
      img.dataset.src = "";
    }
  }
  if (refreshBtn) refreshBtn.disabled = phase === "starting" || phase === "saving";
  if (cancelBtn) cancelBtn.disabled = phase === "starting" || phase === "saving";
  if (phase === "idle") {
    status.textContent = "尚未获取二维码";
    hint.textContent = "";
    return;
  }
  if (phase === "starting") {
    status.textContent = "正在获取绑定二维码…";
    hint.textContent = "";
    return;
  }
  if (phase === "waiting") {
    status.textContent = "请使用手机 QQ 扫码绑定";
    hint.textContent = binding && binding.issuedAt
      ? `二维码生成于 ${fmtClock(binding.issuedAt)}，等待扫码确认…`
      : "等待扫码确认…";
    return;
  }
  if (phase === "saving") {
    status.textContent = "扫码成功，正在保存凭据…";
    hint.textContent = "";
    return;
  }
  if (phase === "completed") {
    status.textContent = "✅ 绑定成功";
    hint.textContent = `AppID：${(binding && binding.appId) || "—"} · AppSecret 已安全保存${
      binding && binding.warning ? `；${binding.warning}` : ""
    }`;
    return;
  }
  if (phase === "failed") {
    status.textContent = "绑定失败";
    hint.textContent = (binding && binding.reason) || "请刷新二维码重试";
    return;
  }
  status.textContent = "";
  hint.textContent = "";
}

function scheduleBindPoll(binding = currentBinding) {
  if (bindPollTimer) {
    clearTimeout(bindPollTimer);
    bindPollTimer = null;
  }
  if (!binding || !bindIsActive(binding.phase)) return;
  bindPollTimer = setTimeout(async () => {
    bindPollTimer = null;
    if (document.hidden) {
      scheduleBindPoll(currentBinding);
      return;
    }
    const res = await req("xhai.bind.status", {});
    if (!res.ok) {
      scheduleBindPoll(currentBinding);
      return;
    }
    const prev = currentBinding;
    currentBinding = res.binding || null;
    renderBindState(currentBinding);
    if (currentBinding?.phase === "completed" && prev?.phase !== "completed") {
      showToast("扫码绑定成功", "ok");
      if (currentBinding.appId) $("appId").value = currentBinding.appId;
      await refreshStatus({ quiet: true });
      await refreshLogs();
    }
    scheduleBindPoll(currentBinding);
  }, 2000);
}

async function syncBindState() {
  const res = await req("xhai.bind.status", {});
  if (!res.ok) return;
  currentBinding = res.binding || null;
  renderBindState(currentBinding);
  scheduleBindPoll(currentBinding);
}

async function runBindAction(name, toastText = "") {
  const res = await req(name, {});
  if (!res.ok) {
    showToast(res.error || "扫码绑定操作失败", "error");
    return res;
  }
  currentBinding = res.binding || null;
  renderBindState(currentBinding);
  scheduleBindPoll(currentBinding);
  if (currentBinding?.phase === "failed" && currentBinding.reason) {
    showToast(currentBinding.reason, "error");
  } else if (toastText) {
    showToast(toastText, "info");
  }
  return res;
}

const syncedWhitelistFields = {};
const WHITELIST_SYNC_IDS = ["allowedC2C", "allowedGroups", "commandOpenids", "c2cAccessMode", "groupAccessMode"];

function syncWhitelistFromStatus(cfg) {
  if (!cfg || typeof cfg !== "object") return;
  for (const id of WHITELIST_SYNC_IDS) {
    const node = $(id);
    if (!node || !Object.prototype.hasOwnProperty.call(cfg, id)) continue;
    const incoming = String(cfg[id] ?? "");
    const prev = Object.prototype.hasOwnProperty.call(syncedWhitelistFields, id)
      ? syncedWhitelistFields[id]
      : String(node.value);
    // 只有用户没有未保存改动（当前值仍等于上次同步值）时才跟随后台变化（如配对码认领）
    if (node.value === prev && incoming !== prev) node.value = incoming;
    syncedWhitelistFields[id] = incoming;
  }
}

function fillForm(cfg) {
  if (!cfg) return;
  for (const id of CONFIG_INPUT_IDS) {
    if (id === "botName") continue;
    if (Object.prototype.hasOwnProperty.call(cfg, id)) setVal(id, cfg[id]);
  }
  for (const id of WHITELIST_SYNC_IDS) {
    const node = $(id);
    if (node) syncedWhitelistFields[id] = String(node.value);
  }
  $("autoStart").checked = cfg.autoStart !== false;
  syncBotOptions(cfg.botName ?? "");
}

function collectForm() {
  const out = {};
  for (const id of CONFIG_INPUT_IDS) out[id] = val(id);
  out.autoStart = $("autoStart").checked;
  const secret = val("appSecret").trim();
  if (secret) out.appSecret = secret;
  const webhook = val("webhookUrl").trim();
  if (webhook) out.webhookUrl = webhook;
  return out;
}

function statusDetail(label, value, title) {
  const wrap = document.createElement("div");
  wrap.className = "status-detail";
  const k = document.createElement("span");
  k.className = "k";
  k.textContent = label;
  const v = document.createElement("span");
  v.className = "v";
  v.textContent = value;
  v.title = title || value;
  wrap.append(k, v);
  return wrap;
}

function applyStatus(res, { quiet = false } = {}) {
  if (!res) return;
  if (res.ok === false) {
    if (!quiet) showToast(res.error || "操作失败", "error");
    return;
  }
  currentStatus = res;
  const versionNode = $("pluginVersion");
  if (versionNode && res.pluginVersion) {
    const v = String(res.pluginVersion).trim().replace(/^v/i, "");
    if (v) versionNode.textContent = `v${v}`;
  }
  const st = res.state || {};
  const cfg = res.config || {};
  const sec = res.secrets || {};

  const badge = $("statusBadge");
  if (!st.configured) {
    badge.textContent = "未完成配置";
    badge.className = "badge neutral";
  } else if (st.wsConnected) {
    badge.textContent = "已连接";
    badge.className = "badge success";
  } else if (st.running) {
    badge.textContent = "连接中";
    badge.className = "badge warning";
  } else if (st.lastError) {
    badge.textContent = "异常";
    badge.className = "badge danger";
  } else {
    badge.textContent = "已停止";
    badge.className = "badge neutral";
  }

  let stateClass = "is-idle";
  let heroTitle = "未完成配置";
  let heroSubtitle = "按「快速开始」完成 4 步配置";
  let bridgeText = "未运行";
  let bridgeTone = "off";
  let gatewayText = "未连接";
  let gatewayTone = "off";
  if (!st.configured) {
    // 保持默认未配置状态
  } else if (st.wsConnected) {
    stateClass = "is-online";
    heroTitle = st.botUsername || "已连接";
    heroSubtitle = `QQ 网关已连接 · 本地端口 ${cfg.replyPort || "—"}`;
    bridgeText = "运行中";
    bridgeTone = "ok";
    gatewayText = "已连接";
    gatewayTone = "ok";
  } else if (st.running) {
    stateClass = "is-connecting";
    heroTitle = "连接中…";
    heroSubtitle = "正在连接 QQ 网关，请稍候";
    bridgeText = "运行中";
    bridgeTone = "ok";
    gatewayText = "连接中";
    gatewayTone = "warn";
  } else if (st.lastError) {
    stateClass = "is-error";
    heroTitle = "连接异常";
    heroSubtitle = st.lastError;
  } else {
    stateClass = "is-offline";
    heroTitle = "已停止";
    heroSubtitle = "连接器未运行，点「启动」开始";
  }
  const statusCard = $("statusCard");
  if (statusCard) {
    statusCard.classList.remove("is-online", "is-connecting", "is-error", "is-offline", "is-idle");
    statusCard.classList.add(stateClass);
  }
  $("statusTitle").textContent = heroTitle;
  $("statusSubtitle").textContent = heroSubtitle;
  $("statusSubtitle").title = heroSubtitle;

  const emblem = $("statusEmblem");
  const emblemIcon = $("statusEmblemIcon");
  const avatarImg = $("statusAvatar");
  if (emblem && emblemIcon && avatarImg) {
    const rawAvatar = String(st.botAvatar || "").trim();
    const avatarUrl = /^http:\/\//i.test(rawAvatar) ? rawAvatar.replace(/^http:\/\//i, "https://") : rawAvatar;
    if (avatarUrl) {
      if (avatarImg.dataset.src !== avatarUrl) {
        avatarImg.dataset.src = avatarUrl;
        avatarImg.onload = () => {
          avatarImg.classList.remove("hidden");
          emblemIcon.classList.add("hidden");
          emblem.classList.add("has-avatar");
        };
        avatarImg.onerror = () => {
          avatarImg.classList.add("hidden");
          emblemIcon.classList.remove("hidden");
          emblem.classList.remove("has-avatar");
        };
        avatarImg.src = avatarUrl;
      }
    } else {
      avatarImg.classList.add("hidden");
      emblemIcon.classList.remove("hidden");
      emblem.classList.remove("has-avatar");
    }
  }

  const setKpi = (id, text, tone) => {
    const node = $(id);
    if (!node) return;
    node.textContent = text;
    node.title = text;
    node.className = tone ? `v ${tone}` : "v";
  };
  setKpi("kpiBridge", bridgeText, bridgeTone);
  setKpi("kpiGateway", gatewayText, gatewayTone);
  const activeQueue = Number(st.queuesActive) || 0;
  const waitingQueue = Number(st.queuesWaiting) || 0;
  setKpi("kpiQueue", `执行${activeQueue}/待处理${waitingQueue}`, activeQueue + waitingQueue > 0 ? "warn" : "");
  const queueKpi = $("kpiQueue");
  if (queueKpi) queueKpi.title = `执行 ${activeQueue} · 待处理 ${waitingQueue}`;

  $("statusDetails").replaceChildren(
    statusDetail("QQ 机器人", st.botUsername || "—"),
    statusDetail("QQ 消息自动化", cfg.automationId ? `已创建 · ${String(cfg.automationId).slice(0, 8)}…` : "未创建", cfg.automationId || ""),
    statusDetail("配置完整度", st.missing && st.missing.length ? `还缺 ${st.missing.length} 项` : "已完整"),
    statusDetail("Orca CLI", st.orcaExe ? "已检测到" : "未找到", st.orcaExe || ""),
    statusDetail("本地回复端口", String(cfg.replyPort || "—")),
    statusDetail("数据目录", st.dataDir || "—", st.dataDir || ""),
  );

  const missingHint = $("missingHint");
  if (st.missing && st.missing.length) {
    missingHint.classList.remove("hidden");
    missingHint.className = "hint warn";
    missingHint.textContent = `还需要：${st.missing.join("、")}`;
  } else {
    missingHint.classList.add("hidden");
  }

  $("appSecret").placeholder = sec.hasAppSecret ? "已保存（留空保持不变）" : "请填写 AppSecret";
  $("webhookUrl").placeholder = sec.hasWebhookUrl
    ? "已保存（留空保持不变）"
    : "粘贴「QQ 消息」自动化卡片 Copy URL";

  const autoHint = $("automationHint");
  if (cfg.automationId) {
    autoHint.classList.remove("hidden");
    autoHint.className = "hint";
    autoHint.textContent =
      "「QQ 消息」自动化已创建。若还没填 Webhook URL：在 Orca 里打开「QQ 消息」自动化卡片，点 Copy URL，粘贴到上面的 Webhook URL 并保存。";
  } else {
    autoHint.classList.add("hidden");
  }

  if (res.personalize && !personalizeReady) renderPersonalizeEditor(res.personalize);
  renderPairing(res.pairing);
  syncWhitelistFromStatus(res.config);
}

async function refreshStatus({ quiet = false } = {}) {
  const res = await req("xhai.status", {});
  applyStatus(res, { quiet });
  return res;
}

async function refreshLogs() {
  const res = await req("xhai.logs.get", {});
  if (res.ok) {
    const box = $("logBox");
    const lines = res.lines || [];
    currentLogsText = lines.join("\n");
    box.replaceChildren();
    if (!lines.length) {
      box.textContent = "（暂无日志）";
    } else {
      const frag = document.createDocumentFragment();
      for (const line of lines) {
        const row = document.createElement("span");
        let cls = "log-line";
        if (/\[error\]/i.test(line)) cls += " log-error";
        else if (/\[warn\]/i.test(line)) cls += " log-warn";
        else if (/\[info\]/i.test(line)) cls += " log-info";
        else if (/\[debug\]/i.test(line)) cls += " log-debug";
        row.className = cls;
        row.textContent = line;
        frag.append(row);
      }
      box.append(frag);
      box.scrollTop = box.scrollHeight;
    }
  }
}

function setSecretVisible(targetId, visible) {
  const input = $(targetId);
  const btn = document.querySelector(`.reveal-btn[data-target="${targetId}"]`);
  if (input) input.type = visible ? "text" : "password";
  if (btn) {
    btn.classList.toggle("active", visible);
    btn.setAttribute("aria-label", visible ? "隐藏内容" : "显示内容");
    btn.title = visible ? "隐藏内容" : "显示内容";
  }
}

function copyTextFallback(text) {
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

async function loadBots({ quiet = false } = {}) {
  const res = await req("xhai.bots.list", {});
  if (!res || res.ok === false) {
    if (!quiet) showToast(res?.error || "读取机器人列表失败", "error");
    if (!knownBots.length) syncBotOptions(val("botName"));
    return res;
  }
  knownBots = (res.bots || []).filter((b) => b && b.name).map((b) => ({ name: b.name, agent: b.agent || "" }));
  let selected = val("botName") || (currentStatus?.config?.botName || "");
  if (!selected && knownBots.length === 1) selected = knownBots[0].name;
  syncBotOptions(selected);
  if (!quiet) showToast(`读取到 ${knownBots.length} 个 Orca 机器人`, "ok");
  return res;
}

function renderTaskCard(task, category) {
  const meta = CATEGORY_META[category] || CATEGORY_META.pending;
  const now = Date.now();
  const card = el("article", `task-card ${category}`);

  const head = el("div", "task-head");
  const chatType = task.chatType === "c2c" ? "c2c" : "group";
  head.append(el("span", `chat-tag ${chatType}`, task.chatLabel || (chatType === "c2c" ? "私聊" : "群聊")));
  const displayName = task.userName || (task.userOpenidShort ? `用户 ${task.userOpenidShort}` : "未知用户");
  head.append(el("span", "task-user", displayName));
  head.append(el("span", `badge ${meta.badge}`, meta.title));
  card.append(head);

  const content = el("div", "task-content", task.content || "（无文本内容）");
  content.title = task.content || "";
  card.append(content);

  const metaRow = el("div", "task-meta");
  const enqueuedAt = task.enqueuedAt || task.startedAt || now;
  metaRow.append(el("span", "", `已等 ${fmtDuration(now - enqueuedAt)}`));
  if (category === "pending") {
    metaRow.append(el("span", "", `排队第 ${task.position ?? "?"} 位`));
    metaRow.append(el("span", "", task.ahead > 0 ? `前面还有 ${task.ahead} 条` : "马上轮到"));
  } else {
    const startedAt = task.startedAt || now;
    metaRow.append(el("span", category === "running" ? "ok" : "", `${category === "running" ? "已执行" : "已交给 Orca"} ${fmtDuration(now - startedAt)}`));
    if (task.timeoutAt) {
      const remain = task.timeoutAt - now;
      metaRow.append(el("span", remain <= 0 ? "warn" : "", remain > 0 ? `超时倒计时 ${fmtDuration(remain)}` : "即将超时"));
    }
  }
  card.append(metaRow);

  const idRow = el("div", "task-id", `会话 ${task.chatIdShort || "—"} · 消息 ${shortText(task.msgId, 4, 4)}`);
  if (task.orcaState) idRow.title = `Orca 状态：${task.orcaState}`;
  card.append(idRow);

  const actions = el("div", "task-actions");
  const cancelBtn = el("button", "btn ghost sm", "取消任务");
  cancelBtn.type = "button";
  cancelBtn.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    if (cancelBtn.disabled) return;
    cancelBtn.disabled = true;
    const res = await req("xhai.tasks.cancel", { chatKey: task.chatKey || "", msgId: task.msgId || "" });
    if (res.ok) {
      showToast(res.scope === "active" ? "已取消进行中任务" : "已取消排队任务", "ok");
      await refreshTasks({ quiet: true });
    } else {
      showToast(res.error || "取消任务失败", "error");
      cancelBtn.disabled = false;
    }
  });
  actions.append(cancelBtn);
  card.append(actions);
  return card;
}

function renderRecentRow(record) {
  const meta = RECENT_STATUS_META[record.status] || { label: record.status || "未知", badge: "neutral" };
  const row = el("div", "recent-row");
  const head = el("div", "recent-head");
  head.append(el("span", `badge ${meta.badge}`, meta.label));
  const chatType = record.chatType === "c2c" ? "c2c" : "group";
  head.append(el("span", `chat-tag ${chatType}`, record.chatLabel || (chatType === "c2c" ? "私聊" : "群聊")));
  head.append(el("span", "task-user", record.userName || "未知用户"));
  head.append(el("span", "time", fmtClock(record.finishedAt)));
  row.append(head);
  const content = el("div", "recent-content", record.content || "（无文本内容）");
  content.title = record.content || "";
  row.append(content);
  const retryable = new Set(["failed", "timeout", "missed", "refused", "unverifiable", "unavailable", "cancelled"]);
  if (retryable.has(String(record.status || ""))) {
    const actions = el("div", "task-actions");
    const retryBtn = el("button", "btn ghost sm", "重试");
    retryBtn.type = "button";
    retryBtn.addEventListener("click", async () => {
      if (retryBtn.disabled) return;
      retryBtn.disabled = true;
      const res = await req("xhai.tasks.retry", { chatKey: record.chatKey || "", msgId: record.msgId || "" });
      if (res.ok) {
        showToast("已重新加入任务队列", "ok");
        await refreshTasks({ quiet: true });
      } else {
        showToast(res.error || "重试失败", "error");
        retryBtn.disabled = false;
      }
    });
    actions.append(retryBtn);
    row.append(actions);
  }
  return row;
}

function setQueueCount(id, value) {
  const node = $(id);
  if (!node) return;
  const next = String(value);
  if (node.textContent === next) return;
  node.textContent = next;
  node.classList.remove("bump");
  void node.offsetWidth;
  node.classList.add("bump");
  node.addEventListener("animationend", () => node.classList.remove("bump"), { once: true });
}

function renderTasks(res) {
  const available = res.available !== false;
  const tasks = res.tasks || {};
  const running = Array.isArray(tasks.running) ? tasks.running : [];
  const waiting = Array.isArray(tasks.waiting) ? tasks.waiting : [];
  const pending = Array.isArray(tasks.pending) ? tasks.pending : [];
  const counts = res.counts || {};
  const countRunning = Number.isFinite(counts.running) ? counts.running : running.length;
  const countWaiting = Number.isFinite(counts.waiting) ? counts.waiting : waiting.length;
  const countPending = Number.isFinite(counts.pending) ? counts.pending : pending.length;
  const total = countRunning + countWaiting + countPending;

  setQueueCount("qCountRunning", countRunning);
  setQueueCount("qCountWaiting", countWaiting);
  setQueueCount("qCountPending", countPending);

  const hint = $("queueHint");
  if (!available) {
    hint.classList.remove("hidden");
    hint.className = "hint warn";
    hint.textContent = res.reason || "暂时无法读取任务队列";
  } else {
    hint.classList.add("hidden");
  }

  const empty = $("queueEmpty");
  empty.classList.toggle("hidden", !(available && total === 0));

  const sections = $("queueSections");
  sections.replaceChildren();
  if (available) {
    const groups = [
      { key: "running", items: running },
      { key: "waiting", items: waiting },
      { key: "pending", items: pending },
    ];
    for (const group of groups) {
      if (!group.items.length) continue;
      const meta = CATEGORY_META[group.key];
      const section = el("div", "queue-section");
      section.dataset.section = group.key;
      const head = el("div", "queue-section-head");
      head.append(el("span", `dot ${meta.dot}`), el("strong", "", meta.title), el("span", "count", String(group.items.length)));
      section.append(head);
      const list = el("div", "task-list");
      for (const task of group.items) list.append(renderTaskCard(task, group.key));
      section.append(list);
      sections.append(section);
    }
  }

  const updated = $("queueUpdatedAt");
  if (available && res.generatedAt) {
    updated.textContent = `更新于 ${fmtClock(res.generatedAt)} · 每 2 秒自动刷新`;
  } else {
    updated.textContent = "每 2 秒自动刷新";
  }

  const recent = Array.isArray(res.recent) ? res.recent : [];
  $("recentCount").textContent = String(recent.length);
  const recentList = $("recentList");
  recentList.replaceChildren();
  if (!recent.length) {
    recentList.append(el("div", "recent-empty", "还没有完成的任务记录"));
  } else {
    for (const record of recent) recentList.append(renderRecentRow(record));
  }
}

async function refreshTasks({ quiet = false } = {}) {
  if (tasksBusy) return null;
  tasksBusy = true;
  try {
    const res = await req("xhai.tasks.list", {});
    if (!res || res.ok === false) {
      if (!quiet) showToast(res?.error || "读取任务队列失败", "error");
      return res;
    }
    renderTasks(res);
    return res;
  } finally {
    tasksBusy = false;
  }
}

function renderBlockedRow(chat) {
  const chatType = chat.chatType === "c2c" ? "c2c" : "group";
  const row = el("div", "blocked-row");
  const head = el("div", "blocked-head");
  head.append(el("span", `chat-tag ${chatType}`, chatType === "c2c" ? "私聊" : "群聊"));
  head.append(el("span", "blocked-name", chat.userName || (chatType === "c2c" ? "私聊用户" : "群成员")));
  if ((chat.count || 1) > 1) head.append(el("span", "blocked-count", `×${chat.count}`));
  head.append(el("span", "blocked-time", fmtClock(chat.lastSeenAt)));
  row.append(head);

  const content = el("div", "blocked-content", chat.content || "（无文本内容）");
  content.title = chat.content || "";
  row.append(content);

  const foot = el("div", "blocked-foot");
  const chatKey = chat.chatKey || `${chatType}:${chat.openid || ""}`;
  const idEl = el("span", "blocked-id", chatKey);
  idEl.title = chatKey;
  foot.append(idEl);
  const btn = el("button", "btn primary sm", "加入白名单");
  btn.addEventListener("click", () => {
    void withBusy(() => addToWhitelist(chatKey, chat.userName || ""));
  });
  foot.append(btn);
  row.append(foot);
  return row;
}

function renderBlocked(res) {
  const list = $("blockedList");
  if (!list) return;
  list.replaceChildren();
  if (!res || res.available === false) {
    list.append(el("div", "blocked-empty", res?.reason || "暂时无法读取最近拦截的会话"));
    return;
  }
  const chats = Array.isArray(res.chats) ? res.chats : [];
  if (!chats.length) {
    list.append(el("div", "blocked-empty", "暂无拦截记录"));
    return;
  }
  for (const chat of chats) list.append(renderBlockedRow(chat));
}

async function refreshBlocked({ quiet = false } = {}) {
  if (blockedBusy) return null;
  blockedBusy = true;
  try {
    const res = await req("xhai.blocked.list", {});
    if (!res || res.ok === false) {
      if (!quiet) showToast(res?.error || "读取拦截记录失败", "error");
      return res;
    }
    renderBlocked(res);
    return res;
  } finally {
    blockedBusy = false;
  }
}

async function refreshDecisions({ quiet = false } = {}) {
  if (decisionsBusy) return null;
  decisionsBusy = true;
  try {
    const res = await req("xhai.decisions.list", {});
    if (!res || res.ok === false) {
      if (!quiet) showToast(res?.error || "读取决策记录失败", "error");
      return res;
    }
    renderDecisions(res);
    return res;
  } finally {
    decisionsBusy = false;
  }
}

const DECISION_OUTCOME_META = {
  task: { label: "进入任务队列", badge: "success" },
  chat: { label: "即时通道", badge: "primary" },
  duplicate: { label: "重复任务", badge: "warning" },
  local_command: { label: "本地指令", badge: "primary" },
  status_query: { label: "进度查询", badge: "primary" },
  ignored: { label: "未处理", badge: "neutral" },
  pairing_claim: { label: "配对码认领", badge: "success" },
  pairing_wrong_scene: { label: "配对码场景不符", badge: "warning" },
  pairing_revoked: { label: "配对码已撤销", badge: "warning" },
  pairing_expired: { label: "配对码已过期", badge: "neutral" },
  pairing_disabled: { label: "配对码接入已关闭", badge: "neutral" },
  approval_allow: { label: "按钮已允许", badge: "success" },
  approval_deny: { label: "按钮已拒绝", badge: "danger" },
  approval_timeout: { label: "按钮确认超时", badge: "warning" },
  approval_rejected: { label: "按钮点击被拒", badge: "warning" },
  question_selected: { label: "问答已选择", badge: "primary" },
  question_answered: { label: "问答文本作答", badge: "primary" },
};

function decisionOutcomeGroup(outcome) {
  const o = String(outcome || "");
  if (o.startsWith("pairing_")) return "pairing";
  if (o.startsWith("approval_") || o.startsWith("question_")) return "interaction";
  return o;
}

function getDecisionFilters() {
  return {
    keyword: val("decisionKeyword").trim().toLowerCase(),
    outcome: val("decisionOutcome"),
    chatType: val("decisionChatType"),
    role: val("decisionRole"),
  };
}

function filterDecisionItems(items) {
  const filters = getDecisionFilters();
  if (!filters.keyword && !filters.outcome && !filters.chatType && !filters.role) return items;
  return items.filter((d) => {
    if (filters.outcome && decisionOutcomeGroup(d.outcome) !== filters.outcome) return false;
    if (filters.chatType && d.chatType !== filters.chatType) return false;
    if (filters.role && String(d.userRole || "") !== filters.role) return false;
    if (filters.keyword) {
      const hay = [
        d.content,
        d.userName,
        d.reason,
        d.keywordMatched,
        d.msgId,
        d.chatKey,
        d.userOpenid,
        d.userRole,
        d.wakeReason,
        d.quoted,
        d.outcome,
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(filters.keyword)) return false;
    }
    return true;
  });
}

async function copyDecisionOpenid(openid) {
  const text = String(openid || "").trim();
  if (!text) return;
  let copied = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }
  if (!copied) copied = copyTextFallback(text);
  showToast(copied ? "已复制 openid，可粘贴到群成员昵称映射" : `openid：${text}`, copied ? "ok" : "info");
}

function renderDecisionRow(d) {
  const chatType = d.chatType === "c2c" ? "c2c" : "group";
  const row = el("div", "blocked-row");
  const head = el("div", "blocked-head");
  head.append(el("span", `chat-tag ${chatType}`, chatType === "c2c" ? "私聊" : "群聊"));
  head.append(el("span", "blocked-name", d.userName || (chatType === "c2c" ? "私聊用户" : "群成员")));
  const meta = DECISION_OUTCOME_META[d.outcome] || { label: d.outcome || "未知", badge: "neutral" };
  head.append(el("span", `badge ${meta.badge}`, meta.label));
  head.append(el("span", "blocked-time", fmtClock(d.at)));
  row.append(head);

  const content = el("div", "blocked-content", d.content || "（无文本内容）");
  content.title = d.content || "";
  row.append(content);

  const userOpenid = String(d.userOpenid || "").trim();
  if (userOpenid) {
    const openidRow = el("div", "decision-openid");
    openidRow.append(el("span", "decision-openid-label", "openid"));
    const openidEl = el("code", "decision-openid-value", userOpenid);
    openidEl.title = "点击复制 openid";
    openidEl.addEventListener("click", () => void copyDecisionOpenid(userOpenid));
    const copyBtn = el("button", "btn ghost sm", "复制");
    copyBtn.type = "button";
    copyBtn.title = "复制 openid";
    copyBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void copyDecisionOpenid(userOpenid);
    });
    openidRow.append(openidEl, copyBtn);
    row.append(openidRow);
  }

  const parts = [];
  if (d.wakeReason) parts.push(`唤醒=${d.wakeReason}`);
  if (d.keywordMatched) parts.push(`命中词=${d.keywordMatched}`);
  if (d.quoted) parts.push(d.quoted === "bot" ? "引用机器人" : "引用他人");
  if (d.mentionedOther) parts.push("@他人");
  if (d.selfMentioned) parts.push("@机器人");
  if (d.userRole && d.userRole !== "member") parts.push(`身份=${d.userRole}`);
  if (d.reason) parts.push(d.reason);
  const foot = el("div", "blocked-foot");
  const metaEl = el("span", "blocked-id", parts.join(" · ") || "—");
  metaEl.title = parts.join(" · ");
  foot.append(metaEl);
  row.append(foot);
  return row;
}

const DECISION_PAGE_SIZE = 10;
let decisionPage = 1;
let lastDecisionsRes = null;

function renderDecisionPager(total, totalPages) {
  const pager = $("decisionPager");
  if (!pager) return;
  if (totalPages <= 1) {
    pager.classList.add("hidden");
    pager.replaceChildren();
    return;
  }
  pager.classList.remove("hidden");
  pager.replaceChildren();
  const prev = el("button", "btn ghost sm", "上一页");
  prev.type = "button";
  prev.disabled = decisionPage <= 1;
  prev.addEventListener("click", () => {
    if (decisionPage <= 1) return;
    decisionPage -= 1;
    renderDecisions(lastDecisionsRes);
  });
  const info = el("span", "pager-info", `第 ${decisionPage} / ${totalPages} 页 · 共 ${total} 条`);
  const next = el("button", "btn ghost sm", "下一页");
  next.type = "button";
  next.disabled = decisionPage >= totalPages;
  next.addEventListener("click", () => {
    if (decisionPage >= totalPages) return;
    decisionPage += 1;
    renderDecisions(lastDecisionsRes);
  });
  pager.append(prev, info, next);
}

function renderDecisions(res) {
  lastDecisionsRes = res;
  const list = $("decisionList");
  const countEl = $("decisionCount");
  if (!list) return;
  list.replaceChildren();
  if (!res || res.available === false) {
    if (countEl) countEl.textContent = "";
    renderDecisionPager(0, 0);
    list.append(el("div", "blocked-empty", res?.reason || "暂时无法读取最近决策"));
    return;
  }
  const items = Array.isArray(res.decisions) ? res.decisions : [];
  const filtered = filterDecisionItems(items);
  if (countEl) {
    countEl.textContent = !items.length
      ? ""
      : filtered.length === items.length
        ? `（${items.length} 条）`
        : `（筛选 ${filtered.length} / 共 ${items.length} 条）`;
  }
  if (!items.length || !filtered.length) {
    decisionPage = 1;
    renderDecisionPager(0, 0);
    list.append(el("div", "blocked-empty", items.length ? "没有符合筛选条件的记录" : "暂无消息决策记录"));
    return;
  }
  const totalPages = Math.max(1, Math.ceil(filtered.length / DECISION_PAGE_SIZE));
  if (decisionPage > totalPages) decisionPage = totalPages;
  if (decisionPage < 1) decisionPage = 1;
  const start = (decisionPage - 1) * DECISION_PAGE_SIZE;
  for (const item of filtered.slice(start, start + DECISION_PAGE_SIZE)) list.append(renderDecisionRow(item));
  renderDecisionPager(filtered.length, totalPages);
}

async function addToWhitelist(chatKey, userName = "") {
  const res = await req("xhai.whitelist.add", { chatKey, userName });
  if (!res.ok) {
    showToast(res.error || "加入白名单失败", "error");
    await refreshBlocked({ quiet: true });
    return;
  }
  if (res.config) fillForm(res.config);
  applyStatus(res, { quiet: true });
  await refreshBlocked({ quiet: true });
  showToast(res.warning ? `${res.message}；${res.warning}` : res.message || "已加入白名单", res.warning ? "info" : "ok");
}

function fieldLabel(text, control) {
  const label = document.createElement("label");
  label.append(document.createTextNode(text), control);
  return label;
}

function updateCommandIndexes() {
  const list = $("commandList");
  if (!list) return;
  const cards = Array.from(list.querySelectorAll(".command-card"));
  cards.forEach((card, i) => {
    const idx = card.querySelector(".cmd-index");
    if (idx) idx.textContent = `指令 ${i + 1}`;
  });
  if (!cards.length && !list.querySelector(".command-empty")) {
    list.append(el("div", "command-empty", "还没有固定指令，点「新增指令」添加，或点「恢复默认」。"));
  }
}

function createCommandRow(cmd, { open = false } = {}) {
  const actions =
    Array.isArray(personalizeMeta.actions) && personalizeMeta.actions.length
      ? personalizeMeta.actions
      : [
          { value: "queue", label: "任务队列" },
          { value: "progress", label: "任务进度" },
          { value: "cancel", label: "取消排队/取消进行中" },
          { value: "retry", label: "重试失败任务" },
          { value: "help", label: "指令帮助" },
          { value: "text", label: "随机回复（固定文本）" },
        ];
  const card = el("div", "command-card");

  const head = el("div", "command-head");
  head.setAttribute("role", "button");
  head.setAttribute("tabindex", "0");
  head.setAttribute("aria-expanded", "false");

  const indexEl = el("span", "cmd-index", "指令");
  const summaryEl = el("span", "cmd-summary", "");
  const delBtn = el("button", "btn ghost sm cmd-delete", "删除");
  delBtn.type = "button";
  delBtn.title = "删除这条指令";

  const enableLabel = el("label", "check cmd-switch");
  enableLabel.title = "启用 / 停用";
  const enable = document.createElement("input");
  enable.type = "checkbox";
  enable.dataset.field = "enabled";
  enable.setAttribute("aria-label", "启用指令");
  enable.checked = cmd.enabled !== false;
  enableLabel.append(enable);

  const chevron = el("span", "cmd-chevron");
  chevron.setAttribute("aria-hidden", "true");
  head.append(indexEl, summaryEl, delBtn, enableLabel, chevron);
  card.append(head);

  const body = el("div", "command-body hidden");

  const trigger = document.createElement("input");
  trigger.type = "text";
  trigger.value = cmd.trigger || "";
  trigger.dataset.field = "trigger";
  trigger.placeholder = "例如：任务进度,进度";
  trigger.autocomplete = "off";
  body.append(fieldLabel("触发词（逗号分隔多个别名）", trigger));

  const action = document.createElement("select");
  action.dataset.field = "action";
  for (const item of actions) {
    const opt = document.createElement("option");
    opt.value = item.value;
    opt.textContent = item.label || item.value;
    action.append(opt);
  }
  if (!actions.some((a) => a.value === cmd.action)) {
    const opt = document.createElement("option");
    opt.value = cmd.action || "text";
    opt.textContent = cmd.action || "text";
    action.append(opt);
  }
  action.value = cmd.action || "text";
  body.append(fieldLabel("动作类型", action));

  const permission = document.createElement("select");
  permission.dataset.field = "permission";
  const permAll = document.createElement("option");
  permAll.value = "all";
  permAll.textContent = "所有可用用户";
  const permAdmin = document.createElement("option");
  permAdmin.value = "admin";
  permAdmin.textContent = "仅管理员（主人/群主/群管理员）";
  permission.append(permAll, permAdmin);
  permission.value = cmd.permission === "admin" ? "admin" : "all";
  body.append(fieldLabel("谁可以使用这条指令", permission));

  const desc = document.createElement("input");
  desc.type = "text";
  desc.value = cmd.description || "";
  desc.dataset.field = "description";
  desc.placeholder = "显示在「帮助」指令里，可留空";
  desc.autocomplete = "off";
  body.append(fieldLabel("说明", desc));

  const replies = document.createElement("textarea");
  replies.rows = 3;
  replies.value = Array.isArray(cmd.replies) ? cmd.replies.join("\n") : "";
  replies.dataset.field = "replies";
  replies.placeholder = "每行一条回复文案，每次随机选一条发送";
  const repliesLabel = fieldLabel("回复文案（随机回复专用，每行一条）", replies);
  body.append(repliesLabel);
  card.append(body);

  const updateVisibility = () => repliesLabel.classList.toggle("hidden", action.value !== "text");
  const updateSummary = () => {
    const trig = trigger.value.trim();
    const actionLabel = action.options[action.selectedIndex]?.textContent || action.value;
    const permLabel = permission.value === "admin" ? "仅管理员" : "";
    summaryEl.textContent = trig
      ? `${trig} · ${actionLabel}${permLabel ? ` · ${permLabel}` : ""}`
      : `（未填写触发词） · ${actionLabel}${permLabel ? ` · ${permLabel}` : ""}`;
    summaryEl.title = summaryEl.textContent;
    card.classList.toggle("is-disabled", !enable.checked);
  };
  const setOpen = (next) => {
    body.classList.toggle("hidden", !next);
    head.setAttribute("aria-expanded", next ? "true" : "false");
    card.classList.toggle("is-open", next);
  };
  trigger.addEventListener("input", updateSummary);
  action.addEventListener("change", () => {
    updateVisibility();
    updateSummary();
  });
  permission.addEventListener("change", updateSummary);
  enable.addEventListener("change", updateSummary);
  head.addEventListener("click", (event) => {
    if (event.target.closest("button, label, input")) return;
    setOpen(body.classList.contains("hidden"));
  });
  head.addEventListener("keydown", (event) => {
    if (event.target.closest("button, label, input")) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setOpen(body.classList.contains("hidden"));
    }
  });
  delBtn.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    card.remove();
    updateCommandIndexes();
  });
  enableLabel.addEventListener("click", (event) => event.stopPropagation());

  updateVisibility();
  updateSummary();
  if (open) setOpen(true);
  return card;
}

function renderCommandEditor(commands) {
  const list = $("commandList");
  if (!list) return;
  list.replaceChildren();
  if (!Array.isArray(commands) || !commands.length) {
    list.append(el("div", "command-empty", "还没有固定指令，点「新增指令」添加，或点「恢复默认」。"));
    return;
  }
  for (const cmd of commands) list.append(createCommandRow(cmd || {}));
  updateCommandIndexes();
}

function collectCommands() {
  const list = $("commandList");
  if (!list) return [];
  return Array.from(list.querySelectorAll(".command-card")).map((card) => {
    const get = (field) => card.querySelector(`[data-field="${field}"]`);
    const repliesEl = get("replies");
    return {
      trigger: (get("trigger")?.value || "").trim(),
      action: get("action")?.value || "text",
      description: (get("description")?.value || "").trim(),
      permission: get("permission")?.value === "admin" ? "admin" : "all",
      replies: repliesEl
        ? repliesEl.value
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean)
        : [],
      enabled: Boolean(get("enabled")?.checked),
    };
  });
}

function renderPhraseEditor(phrases) {
  const list = $("phraseList");
  if (!list) return;
  list.replaceChildren();
  const categories = Array.isArray(personalizeMeta.phraseCategories) ? personalizeMeta.phraseCategories : [];
  if (!categories.length) {
    list.append(el("div", "command-empty", "读取提示语类别中…"));
    return;
  }
  for (const cat of categories) {
    const details = el("details", "phrase-cat");
    const summary = el("summary");
    const values = phrases && Array.isArray(phrases[cat.id]) ? phrases[cat.id] : [];
    summary.append(el("span", "phrase-label", cat.label || cat.id), el("span", "phrase-count", `${values.length} 条`));
    details.append(summary);
    if (cat.placeholders) details.append(el("div", "muted small", `可用变量：${cat.placeholders}`));
    const ta = document.createElement("textarea");
    ta.rows = 3;
    ta.dataset.phraseId = cat.id;
    ta.placeholder = "每行一条，留空行忽略";
    ta.value = values.join("\n");
    details.append(ta);
    list.append(details);
  }
}

function collectPhrases() {
  const out = {};
  document.querySelectorAll("#phraseList textarea[data-phrase-id]").forEach((ta) => {
    out[ta.dataset.phraseId] = ta.value
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  });
  return out;
}

function renderPersonalizeEditor(personalize) {
  if (!personalize || typeof personalize !== "object") return;
  if (Array.isArray(personalize.actions) && personalize.actions.length) {
    personalizeMeta.actions = personalize.actions.map((a) => ({ value: a.value, label: a.label || a.value }));
  }
  if (Array.isArray(personalize.phraseCategories) && personalize.phraseCategories.length) {
    personalizeMeta.phraseCategories = personalize.phraseCategories.map((c) => ({
      id: c.id,
      label: c.label || c.id,
      placeholders: c.placeholders || "",
    }));
  }
  if (personalize.defaults && typeof personalize.defaults === "object") {
    personalizeMeta.defaults = {
      commands: Array.isArray(personalize.defaults.commands) ? JSON.parse(JSON.stringify(personalize.defaults.commands)) : [],
      phrases:
        personalize.defaults.phrases && typeof personalize.defaults.phrases === "object"
          ? JSON.parse(JSON.stringify(personalize.defaults.phrases))
          : {},
    };
  }
  renderCommandEditor(Array.isArray(personalize.commands) ? personalize.commands : []);
  renderPhraseEditor(personalize.phrases && typeof personalize.phrases === "object" ? personalize.phrases : {});
  personalizeReady = true;
}

async function savePersonalize() {
  const res = await req("xhai.personalize.save", {
    commands: collectCommands(),
    phrases: collectPhrases(),
  });
  if (!res || res.ok === false) {
    showToast(res?.error || "保存个性化设置失败", "error");
    return;
  }
  if (res.personalize) renderPersonalizeEditor(res.personalize);
  applyStatus(res, { quiet: true });
  const hint = $("personalizeHint");
  if (hint) {
    hint.classList.remove("hidden");
    hint.className = res.warning ? "hint warn" : "hint ok";
    hint.textContent = res.warning ? `${res.message}；${res.warning}` : res.message || "个性化设置已保存";
  }
  showToast(res.warning ? `${res.message}；${res.warning}` : res.message || "个性化设置已保存", res.warning ? "info" : "ok");
}

function setActiveTab(tab, { persist = true } = {}) {
  if (!TAB_IDS.includes(tab)) tab = "overview";
  activeTab = tab;
  document.querySelectorAll(".tab").forEach((btn) => {
    const on = btn.dataset.tab === tab;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-selected", on ? "true" : "false");
    btn.tabIndex = on ? 0 : -1;
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    panel.classList.toggle("hidden", panel.dataset.panel !== tab);
  });
  if (persist) {
    try {
      localStorage.setItem(TAB_STORAGE_KEY, tab);
    } catch {
      /* 忽略存储失败 */
    }
  }
  if (tab === "personalize" && !personalizeReady) void refreshStatus({ quiet: true });
  if (tab === "queue") void refreshTasks({ quiet: true });
  if (tab === "logs") {
    void refreshLogs();
    void refreshBlocked({ quiet: true });
    void refreshDecisions({ quiet: true });
  }
}

function wireTabs() {
  const buttons = Array.from(document.querySelectorAll(".tab"));
  buttons.forEach((btn, index) => {
    btn.addEventListener("click", () => setActiveTab(btn.dataset.tab));
    btn.addEventListener("keydown", (event) => {
      let next = -1;
      if (event.key === "ArrowRight") next = (index + 1) % buttons.length;
      else if (event.key === "ArrowLeft") next = (index - 1 + buttons.length) % buttons.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = buttons.length - 1;
      if (next >= 0) {
        event.preventDefault();
        buttons[next].focus();
        setActiveTab(buttons[next].dataset.tab);
      }
    });
  });
}

function resetAdvancedForm() {
  for (const [id, value] of Object.entries(ADVANCED_DEFAULTS)) {
    if (id === "autoStart") {
      const node = $("autoStart");
      if (node) node.checked = Boolean(value);
    } else {
      setVal(id, value);
    }
  }
}

async function saveConfig({ silent = false } = {}) {
  const res = await req("xhai.config.save", collectForm());
  if (res.ok) {
    if (res.config) fillForm(res.config);
    $("appSecret").value = "";
    $("webhookUrl").value = "";
    setSecretVisible("appSecret", false);
    setSecretVisible("webhookUrl", false);
    applyStatus(res, { quiet: true });
    await refreshLogs();
    if (activeTab === "queue") void refreshTasks({ quiet: true });
    if (!silent) {
      showToast(res.warning ? `${res.message}；${res.warning}` : res.message || "配置已保存", res.warning ? "info" : "ok");
    }
  } else if (!silent) {
    showToast(res.error || "保存失败", "error");
  }
  return res;
}

function wire(id, handler) {
  const node = $(id);
  if (!node) return;
  node.addEventListener("click", async () => {
    if (busy) return;
    node.classList.add("is-loading");
    try {
      await withBusy(handler);
    } finally {
      node.classList.remove("is-loading");
    }
  });
}

async function init() {
  wireTabs();
  try {
    const savedTab = localStorage.getItem(TAB_STORAGE_KEY);
    if (savedTab && TAB_IDS.includes(savedTab)) activeTab = savedTab;
  } catch {
    /* 忽略读取失败 */
  }

  wire("runDiagnosticsBtn", async () => {
    await runDiagnostics();
  });
  wire("refreshBtn", async () => {
    await refreshStatus();
    await refreshLogs();
    if (activeTab === "queue") await refreshTasks({ quiet: true });
    showToast("已刷新", "info");
  });
  wire("refreshTasksBtn", async () => {
    const res = await refreshTasks();
    if (res && res.ok !== false) showToast("任务队列已刷新", "info");
  });
  wire("clearRecentBtn", async () => {
    const res = await req("xhai.tasks.clearRecent", {});
    if (res.ok) {
      showToast("已清空最近完成记录", "info");
      await refreshTasks({ quiet: true });
    } else {
      showToast(res.error || "清空记录失败", "error");
    }
  });
  wire("refreshBlockedBtn", async () => {
    const res = await refreshBlocked();
    if (res && res.ok !== false) showToast("拦截列表已刷新", "info");
  });
  wire("refreshDecisionsBtn", async () => {
    const res = await refreshDecisions();
    if (res && res.ok !== false) showToast("决策记录已刷新", "info");
  });
  const onDecisionFilterChange = () => {
    decisionPage = 1;
    renderDecisions(lastDecisionsRes);
  };
  const decisionKeywordInput = $("decisionKeyword");
  if (decisionKeywordInput) decisionKeywordInput.addEventListener("input", onDecisionFilterChange);
  for (const id of ["decisionOutcome", "decisionChatType", "decisionRole"]) {
    const node = $(id);
    if (node) node.addEventListener("change", onDecisionFilterChange);
  }
  wire("clearDecisionFiltersBtn", async () => {
    for (const id of ["decisionKeyword", "decisionOutcome", "decisionChatType", "decisionRole"]) setVal(id, "");
    decisionPage = 1;
    renderDecisions(lastDecisionsRes);
    showToast("已清空筛选条件", "info");
  });
  wire("goConfigWhitelistBtn", async () => {
    setActiveTab("config");
    setTimeout(() => {
      const card = $("whitelistCard");
      if (card && typeof card.scrollIntoView === "function") card.scrollIntoView({ block: "start", behavior: "smooth" });
    }, 60);
  });
  wire("startBtn", async () => {
    const res = await req("xhai.bridge.start", {});
    applyStatus(res);
    if (res.ok) showToast("连接器已启动", "ok");
    else showToast(res.error || "启动失败，请查看日志", "error");
    await refreshLogs();
    if (activeTab === "queue") void refreshTasks({ quiet: true });
  });
  wire("stopBtn", async () => {
    const res = await req("xhai.bridge.stop", {});
    applyStatus(res);
    if (res.ok) showToast("连接器已停止", "info");
    else showToast(res.error || "停止失败，请查看日志", "error");
    await refreshLogs();
    if (activeTab === "queue") void refreshTasks({ quiet: true });
  });
  wire("restartBtn", async () => {
    const res = await req("xhai.bridge.restart", {});
    applyStatus(res);
    if (res.ok) showToast("连接器已重启", "ok");
    else showToast(res.error || "重启失败，请查看日志", "error");
    await refreshLogs();
    if (activeTab === "queue") void refreshTasks({ quiet: true });
  });
  wire("saveBasicsBtn", () => saveConfig());
  wire("saveWhitelistBtn", () => saveConfig());
  wire("exportWhitelistBtn", async () => {
    const res = await req("xhai.whitelist.export", {});
    if (!res.ok) {
      showToast(res.error || "导出白名单失败", "error");
      return;
    }
    if (!res.count) {
      showToast("白名单为空，没有可导出的内容", "info");
      return;
    }
    const csv = res.csv || "";
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(csv);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied) copied = copyTextFallback(csv);
    showToast(copied ? `已复制白名单 CSV（${res.count} 条）` : "复制失败，请重试", copied ? "ok" : "error");
  });
  wire("saveAdvancedBtn", () => saveConfig());
  wire("startQrBindBtn", async () => {
    await runBindAction("xhai.bind.start");
  });
  wire("refreshQrBtn", async () => {
    await runBindAction("xhai.bind.refresh");
  });
  wire("cancelQrBtn", async () => {
    await runBindAction("xhai.bind.cancel", "已取消扫码绑定");
  });
  wire("issuePairBtn", async () => {
    const purpose = val("pairingPurpose");
    const res = await req("xhai.pairing.issue", { purpose });
    if (res.ok) {
      applyStatus(res, { quiet: true });
      showToast(res.message || "已生成配对码", "ok");
    } else {
      showToast(res.error || "生成配对码失败", "error");
    }
  });
  const pairingList = $("pairingList");
  if (pairingList) {
    pairingList.addEventListener("click", async (ev) => {
      const target = ev.target instanceof HTMLElement ? ev.target.closest("button") : null;
      if (!target) return;
      if (target.dataset.copyPair) {
        const code = target.dataset.copyPair;
        let copied = false;
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(code);
            copied = true;
          }
        } catch {
          copied = false;
        }
        if (!copied) copied = copyTextFallback(code);
        showToast(copied ? `配对码已复制：${code}` : `配对码：${code}`, copied ? "ok" : "info");
        return;
      }
      if (target.dataset.endPair) {
        const res = await req("xhai.pairing.end", { code: target.dataset.endPair });
        if (res.ok) {
          applyStatus(res, { quiet: true });
          showToast(res.message || "已作废配对码", "info");
        } else {
          showToast(res.error || "作废配对码失败", "error");
        }
      }
    });
  }
  wire("resetAdvancedBtn", async () => {
    resetAdvancedForm();
    const res = await saveConfig({ silent: true });
    if (res.ok) {
      showToast(
        res.warning ? `高级设置已恢复默认值；${res.warning}` : "高级设置已恢复默认值并保存",
        res.warning ? "info" : "ok",
        6500,
      );
    } else {
      showToast(res.error || "恢复默认值失败", "error");
    }
  });
  wire("addCommandBtn", async () => {
    const list = $("commandList");
    if (!list) return;
    list.querySelector(".command-empty")?.remove();
    const row = createCommandRow({ trigger: "", action: "text", description: "", replies: [], enabled: true }, { open: true });
    list.append(row);
    updateCommandIndexes();
    const input = row.querySelector('[data-field="trigger"]');
    if (input) input.focus();
  });
  wire("resetCommandsBtn", async () => {
    const defaults =
      personalizeMeta.defaults && Array.isArray(personalizeMeta.defaults.commands) ? personalizeMeta.defaults.commands : [];
    renderCommandEditor(JSON.parse(JSON.stringify(defaults)));
    showToast("已填入默认固定指令，点右上角「保存」生效", "info");
  });
  wire("resetPhrasesBtn", async () => {
    const defaults =
      personalizeMeta.defaults && personalizeMeta.defaults.phrases ? personalizeMeta.defaults.phrases : {};
    renderPhraseEditor(JSON.parse(JSON.stringify(defaults)));
    showToast("已填入默认提示语，点右上角「保存」生效", "info");
  });
  wire("savePersonalizeBtn", savePersonalize);

  wire("loadBotsBtn", async () => {
    await loadBots();
  });

  wire("createAutomationBtn", async () => {
    if (!val("botName").trim()) {
      showToast("请先选择目标 Orca 机器人", "error");
      return;
    }
    const saved = await saveConfig({ silent: true });
    if (!saved.ok) {
      showToast(saved.error || "保存配置失败", "error");
      return;
    }
    const res = await req("xhai.automation.create", { botName: val("botName").trim() });
    if (res.ok) {
      fillForm(res.config);
      applyStatus(res, { quiet: true });
      const hint = $("automationHint");
      hint.classList.remove("hidden");
      hint.className = "hint ok";
      hint.textContent = res.message;
      showToast(res.created ? "已创建 QQ 消息自动化" : "已更新 QQ 消息自动化", "ok");
      await refreshLogs();
    } else {
      showToast(res.error || "创建/更新自动化失败", "error");
    }
  });

  wire("testWebhookBtn", async () => {
    const saved = await saveConfig({ silent: true });
    if (!saved.ok) {
      showToast(saved.error || "保存配置失败", "error");
      return;
    }
    const res = await req("xhai.webhook.test", {});
    const hint = $("automationHint");
    hint.classList.remove("hidden");
    if (res.ok) {
      hint.className = "hint ok";
      hint.textContent = res.message;
      showToast(res.message, "ok");
    } else {
      hint.className = "hint error";
      hint.textContent = res.error || "Webhook 测试失败";
      showToast(res.error || "Webhook 测试失败", "error");
    }
  });

  wire("refreshLogsBtn", async () => {
    await refreshLogs();
    await refreshBlocked({ quiet: true });
    await refreshDecisions({ quiet: true });
    showToast("日志与列表已刷新", "info");
  });
  wire("copyLogsBtn", async () => {
    const text = currentLogsText || ($("logBox")?.textContent || "");
    if (!text.trim()) {
      showToast("暂无日志可复制", "info");
      return;
    }
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied) copied = copyTextFallback(text);
    if (copied) showToast("日志已复制", "ok");
    else showToast("复制失败，请手动选择日志文本复制", "error");
  });
  document.querySelectorAll(".reveal-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.target;
      const input = $(targetId);
      if (!input) return;
      setSecretVisible(targetId, input.type === "password");
    });
  });
  wire("openQqBtn", async () => {
    try {
      await orca.shell?.openExternal("https://q.qq.com/");
    } catch (e) {
      showToast(`打开浏览器失败：${e.message}`, "error");
    }
  });
  wire("openDocsBtn", async () => {
    try {
      await orca.shell?.openExternal("https://bot.q.qq.com/wiki/");
    } catch (e) {
      showToast(`打开浏览器失败：${e.message}`, "error");
    }
  });

  const res = await refreshStatus();
  if (res && res.config) fillForm(res.config);
  void syncBindState();
  void loadBots({ quiet: true });
  await refreshLogs();
  setActiveTab(activeTab, { persist: false });

  setInterval(async () => {
    if (document.hidden) return;
    const st = await req("xhai.status", {});
    applyStatus(st, { quiet: true });
  }, 4000);

  setInterval(() => {
    if (document.hidden || activeTab !== "queue" || busy) return;
    void refreshTasks({ quiet: true });
  }, QUEUE_POLL_MS);

  setInterval(() => {
    if (document.hidden || activeTab !== "logs" || busy || blockedBusy) return;
    void refreshBlocked({ quiet: true });
  }, 4000);

  setInterval(() => {
    if (document.hidden || activeTab !== "logs" || busy || decisionsBusy) return;
    void refreshDecisions({ quiet: true });
  }, 4000);
}

void init();
