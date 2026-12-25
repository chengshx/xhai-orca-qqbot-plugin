// Xhai QQBot panel controller (HTML frame, talks to worker via orca.plugin.request)
const $ = (id) => document.getElementById(id);

const CONFIG_INPUT_IDS = [
  "botName",
  "appId",
  "allowedC2C",
  "allowedGroups",
  "wakeKeywords",
  "wakeWindowMinutes",
  "replyPort",
  "maxContextMessages",
  "maxReplyChars",
  "taskTimeoutMinutes",
  "maxQueueLength",
  "orcaCliPath",
];

const ADVANCED_DEFAULTS = {
  replyPort: 17890,
  maxContextMessages: 10,
  maxReplyChars: 1500,
  taskTimeoutMinutes: 15,
  maxQueueLength: 20,
  autoStart: true,
  orcaCliPath: "",
};

const TAB_IDS = ["overview", "config", "queue", "logs"];
const TAB_STORAGE_KEY = "xhai-qqbot-active-tab";
const QUEUE_POLL_MS = 2000;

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

let busy = false;
let toastTimer = null;
let currentStatus = null;
let activeTab = "overview";
let tasksBusy = false;
let blockedBusy = false;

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

function showToast(message, kind = "info", ms = 5000) {
  const node = $("toast");
  node.textContent = message;
  node.className = `toast ${kind}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.className = "toast hidden";
  }, ms);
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
  if (node) node.value = value ?? "";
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

function fillForm(cfg) {
  if (!cfg) return;
  for (const id of CONFIG_INPUT_IDS) {
    if (id === "botName") continue;
    if (Object.prototype.hasOwnProperty.call(cfg, id)) setVal(id, cfg[id]);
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

function statusItem(label, value) {
  const wrap = document.createElement("div");
  wrap.className = "status-item";
  const k = document.createElement("span");
  k.className = "k";
  k.textContent = label;
  const v = document.createElement("span");
  v.className = "v";
  v.textContent = value;
  v.title = value;
  wrap.append(k, v);
  return wrap;
}

function applyStatus(res, { quiet = false } = {}) {
  if (!res) return;
  if (res.ok === false) {
    if (!quiet) showToast(res.error || "操作失败", "error", 7000);
    return;
  }
  currentStatus = res;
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

  const grid = $("statusGrid");
  grid.replaceChildren(
    statusItem("桥接进程", st.running ? "运行中" : "未运行"),
    statusItem("QQ 网关", st.wsConnected ? "已连接" : "未连接"),
    statusItem("QQ 机器人", st.botUsername || "—"),
    statusItem("任务队列", `执行/等待 ${st.queuesActive ?? 0} · 待处理 ${st.queuesWaiting ?? 0}`),
    statusItem("QQ 消息自动化", cfg.automationId ? `已创建 (${String(cfg.automationId).slice(0, 8)}…)` : "未创建"),
    statusItem("配置完整度", st.missing && st.missing.length ? `还缺 ${st.missing.length} 项` : "已完整"),
    statusItem("Orca CLI", st.orcaExe ? "已检测到" : "未找到"),
    statusItem("本地回复端口", String(cfg.replyPort || "—")),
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
    box.textContent = lines.length ? lines.join("\n") : "（暂无日志）";
    box.scrollTop = box.scrollHeight;
  }
}

async function loadBots({ quiet = false } = {}) {
  const res = await req("xhai.bots.list", {});
  if (!res || res.ok === false) {
    if (!quiet) showToast(res?.error || "读取机器人列表失败", "error", 7000);
    if (!knownBots.length) syncBotOptions(val("botName"));
    return res;
  }
  knownBots = (res.bots || []).filter((b) => b && b.name).map((b) => ({ name: b.name, agent: b.agent || "" }));
  let selected = val("botName") || (currentStatus?.config?.botName || "");
  if (!selected && knownBots.length === 1) selected = knownBots[0].name;
  syncBotOptions(selected);
  if (!quiet) showToast(`读取到 ${knownBots.length} 个 Orca 机器人`, "ok", 3000);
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
  return row;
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

  $("qCountRunning").textContent = String(countRunning);
  $("qCountWaiting").textContent = String(countWaiting);
  $("qCountPending").textContent = String(countPending);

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
      if (!quiet) showToast(res?.error || "读取任务队列失败", "error", 7000);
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
    void withBusy(() => addToWhitelist(chatKey));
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
      if (!quiet) showToast(res?.error || "读取拦截记录失败", "error", 7000);
      return res;
    }
    renderBlocked(res);
    return res;
  } finally {
    blockedBusy = false;
  }
}

async function addToWhitelist(chatKey) {
  const res = await req("xhai.whitelist.add", { chatKey });
  if (!res.ok) {
    showToast(res.error || "加入白名单失败", "error", 8000);
    await refreshBlocked({ quiet: true });
    return;
  }
  if (res.config) fillForm(res.config);
  applyStatus(res, { quiet: true });
  await refreshBlocked({ quiet: true });
  showToast(res.warning ? `${res.message}；${res.warning}` : res.message || "已加入白名单", res.warning ? "info" : "ok", 6500);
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
  if (tab === "queue") void refreshTasks({ quiet: true });
  if (tab === "logs") {
    void refreshLogs();
    void refreshBlocked({ quiet: true });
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
    applyStatus(res, { quiet: true });
    await refreshLogs();
    if (activeTab === "queue") void refreshTasks({ quiet: true });
    if (!silent) {
      showToast(res.warning ? `${res.message}；${res.warning}` : res.message || "配置已保存", res.warning ? "info" : "ok", 7000);
    }
  } else if (!silent) {
    showToast(res.error || "保存失败", "error", 8000);
  }
  return res;
}

function wire(id, handler) {
  const node = $(id);
  if (node) node.addEventListener("click", () => void withBusy(handler));
}

async function init() {
  wireTabs();
  try {
    const savedTab = localStorage.getItem(TAB_STORAGE_KEY);
    if (savedTab && TAB_IDS.includes(savedTab)) activeTab = savedTab;
  } catch {
    /* 忽略读取失败 */
  }

  wire("refreshBtn", async () => {
    await refreshStatus();
    await refreshLogs();
    if (activeTab === "queue") await refreshTasks({ quiet: true });
    showToast("已刷新", "info", 2000);
  });
  wire("refreshTasksBtn", async () => {
    const res = await refreshTasks();
    if (res && res.ok !== false) showToast("任务队列已刷新", "info", 1500);
  });
  wire("refreshBlockedBtn", async () => {
    const res = await refreshBlocked();
    if (res && res.ok !== false) showToast("拦截列表已刷新", "info", 1500);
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
    await refreshLogs();
    if (activeTab === "queue") void refreshTasks({ quiet: true });
  });
  wire("stopBtn", async () => {
    const res = await req("xhai.bridge.stop", {});
    applyStatus(res);
    if (res.ok) showToast("连接器已停止", "info");
    await refreshLogs();
    if (activeTab === "queue") void refreshTasks({ quiet: true });
  });
  wire("restartBtn", async () => {
    const res = await req("xhai.bridge.restart", {});
    applyStatus(res);
    if (res.ok) showToast("连接器已重启", "ok");
    await refreshLogs();
    if (activeTab === "queue") void refreshTasks({ quiet: true });
  });
  wire("saveBasicsBtn", () => saveConfig());
  wire("saveWhitelistBtn", () => saveConfig());
  wire("saveAdvancedBtn", () => saveConfig());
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
      showToast(res.error || "恢复默认值失败", "error", 8000);
    }
  });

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
      showToast(saved.error || "保存配置失败", "error", 8000);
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
      showToast(res.created ? "已创建 QQ 消息自动化" : "已更新 QQ 消息自动化", "ok", 5000);
      await refreshLogs();
    } else {
      showToast(res.error || "创建/更新自动化失败", "error", 9000);
    }
  });

  wire("testWebhookBtn", async () => {
    const saved = await saveConfig({ silent: true });
    if (!saved.ok) {
      showToast(saved.error || "保存配置失败", "error", 8000);
      return;
    }
    const res = await req("xhai.webhook.test", {});
    const hint = $("automationHint");
    hint.classList.remove("hidden");
    if (res.ok) {
      hint.className = "hint ok";
      hint.textContent = res.message;
      showToast(res.message, "ok", 5000);
    } else {
      hint.className = "hint error";
      hint.textContent = res.error || "Webhook 测试失败";
      showToast(res.error || "Webhook 测试失败", "error", 8000);
    }
  });

  wire("refreshLogsBtn", async () => {
    await refreshLogs();
    await refreshBlocked({ quiet: true });
    showToast("日志与拦截列表已刷新", "info", 1500);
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
}

void init();
