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

let busy = false;
let toastTimer = null;
let currentStatus = null;

function showToast(message, kind = "info", ms = 5000) {
  const el = $("toast");
  el.textContent = message;
  el.className = `toast ${kind}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = "toast hidden";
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
  const el = $(id);
  return el ? el.value : "";
}

function setVal(id, value) {
  const el = $(id);
  if (el) el.value = value ?? "";
}

function fillForm(cfg) {
  if (!cfg) return;
  for (const id of CONFIG_INPUT_IDS) {
    if (Object.prototype.hasOwnProperty.call(cfg, id)) setVal(id, cfg[id]);
  }
  $("autoStart").checked = cfg.autoStart !== false;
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
    statusItem("任务队列", `进行中 ${st.queuesActive ?? 0} · 排队 ${st.queuesWaiting ?? 0}`),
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

async function saveConfig({ silent = false } = {}) {
  const res = await req("xhai.config.save", collectForm());
  if (res.ok) {
    if (res.config) fillForm(res.config);
    $("appSecret").value = "";
    $("webhookUrl").value = "";
    applyStatus(res, { quiet: true });
    await refreshLogs();
    if (!silent) {
      showToast(res.warning ? `${res.message}；${res.warning}` : res.message || "配置已保存", res.warning ? "info" : "ok", 7000);
    }
  } else if (!silent) {
    showToast(res.error || "保存失败", "error", 8000);
  }
  return res;
}

function wire(id, handler) {
  const el = $(id);
  if (el) el.addEventListener("click", () => void withBusy(handler));
}

async function init() {
  wire("refreshBtn", async () => {
    await refreshStatus();
    await refreshLogs();
    showToast("已刷新", "info", 2000);
  });
  wire("startBtn", async () => {
    const res = await req("xhai.bridge.start", {});
    applyStatus(res);
    if (res.ok) showToast("连接器已启动", "ok");
    await refreshLogs();
  });
  wire("stopBtn", async () => {
    const res = await req("xhai.bridge.stop", {});
    applyStatus(res);
    if (res.ok) showToast("连接器已停止", "info");
    await refreshLogs();
  });
  wire("restartBtn", async () => {
    const res = await req("xhai.bridge.restart", {});
    applyStatus(res);
    if (res.ok) showToast("连接器已重启", "ok");
    await refreshLogs();
  });
  wire("saveBasicsBtn", () => saveConfig());
  wire("saveWhitelistBtn", () => saveConfig());
  wire("saveAdvancedBtn", () => saveConfig());

  wire("loadBotsBtn", async () => {
    const res = await req("xhai.bots.list", {});
    if (!res.ok) {
      showToast(res.error || "读取机器人列表失败", "error", 7000);
      return;
    }
    const dl = $("botList");
    dl.replaceChildren();
    for (const bot of res.bots || []) {
      const opt = document.createElement("option");
      opt.value = bot.name;
      opt.label = bot.agent ? `${bot.name}（${bot.agent}）` : bot.name;
      dl.appendChild(opt);
    }
    if (!val("botName") && res.bots && res.bots.length === 1) setVal("botName", res.bots[0].name);
    showToast(`读取到 ${res.bots ? res.bots.length : 0} 个 Orca 机器人`, "ok", 3000);
  });

  wire("createAutomationBtn", async () => {
    if (!val("botName").trim()) {
      showToast("请先填写目标 Orca 机器人名称", "error");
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

  wire("refreshLogsBtn", refreshLogs);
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
  await refreshLogs();

  setInterval(async () => {
    if (document.hidden) return;
    const st = await req("xhai.status", {});
    applyStatus(st, { quiet: true });
  }, 4000);
}

void init();
