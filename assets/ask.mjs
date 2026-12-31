#!/usr/bin/env node
// 向 QQ 发起内联按钮确认 / 单选提问，并阻塞等待用户点击（超时或拒绝时不要执行高风险操作）。
// 用法：
//   node ask.mjs --msg-id <msg_id> --chat-type <c2c|group> --target <openid> --title "操作确认" --text "将删除 xxx，是否允许？"
//   node ask.mjs --msg-id <msg_id> --chat-type <c2c|group> --target <openid> --text "请选择处理方式" --option "允许=allow" --option "拒绝=deny"
//   node ask.mjs --msg-id <msg_id> --chat-type <c2c|group> --target <openid> --text "可多选" --multi --option "A=a" --option "B=b" --option "C=c"
//   node ask.mjs --msg-id <msg_id> --chat-type <c2c|group> --target <openid> --text "请说明原因" --free-text
// 输出 JSON（stdout）：
//   确认模式：{"ok":true,"decision":"allow","value":"allow","label":"✅ 允许一次",...}
//   提问模式：{"ok":true,"decision":"<value>","value":"<value>","label":"...","index":0,"selected_values":["..."],"selected_labels":["..."],"custom":""}
//   多选/自由文本：selected_values、selected_labels 为数组，custom 非空表示用户直接输入了文本。
//   timeout/cancelled 时 decision 为 "timeout" / "cancelled"，不得视为允许。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    let key;
    let value;
    const eq = a.indexOf("=");
    if (eq > 0) {
      key = a.slice(2, eq);
      value = a.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      key = a.slice(2);
      value = argv[++i];
    } else {
      key = a.slice(2);
      value = "true";
    }
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      out[key] = Array.isArray(out[key]) ? [...out[key], value] : [out[key], value];
    } else {
      out[key] = value;
    }
  }
  return out;
}

function usage() {
  console.error(
    [
      "用法：node ask.mjs --msg-id <msg_id> --chat-type <c2c|group> --target <openid> [--title <标题>] [--text <说明> | --text-file <文件>] [--timeout <秒>]",
      "  默认发送「允许一次 / 拒绝」确认按钮；提供 --option \"标签=值\"（可重复，1-6 个）时改为单选提问。",
      "  多选提问：追加 --multi（需提供 --option，1-6 个），用户回复编号如 1,3 或选项名；单选/多选都支持文本编号或自由文本作答。",
      "  自由文本提问：追加 --free-text（不传 --option），用户直接回复文本。",
      "  --chat-type c2c 时 target 为 user_openid；group 时 target 为 group_openid。",
      "  仅当输出 decision 不为 deny/timeout/cancelled 时才可继续（确认模式需 decision=allow；提问模式看 selected_values/custom）。",
    ].join("\n"),
  );
  process.exit(2);
}

function lastValue(value, fallback = "") {
  if (Array.isArray(value)) return value[value.length - 1] ?? fallback;
  return value ?? fallback;
}

function allValues(value) {
  if (Array.isArray(value)) return value;
  return value === undefined || value === null ? [] : [value];
}

let cfg;
try {
  const preArgs = parseArgs(process.argv.slice(2));
  const configPath = preArgs.config ? path.resolve(String(preArgs.config)) : path.join(SCRIPT_DIR, "config.json");
  cfg = JSON.parse(fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, ""));
} catch (e) {
  console.error(`读取 config.json 失败：${e.message}`);
  process.exit(1);
}

const args = parseArgs(process.argv.slice(2));
const msgId = String(lastValue(args["msg-id"])).trim();
const chatType = String(lastValue(args["chat-type"])).trim();
const target = String(lastValue(args.target)).trim();
const title = String(lastValue(args.title)).trim();
const userOpenid = String(lastValue(args["user-openid"])).trim();
const userName = String(lastValue(args["user-name"])).trim();
const timeoutSecRaw = Number(lastValue(args.timeout, "300"));
const timeoutSec = Number.isFinite(timeoutSecRaw) ? Math.min(600, Math.max(5, Math.trunc(timeoutSecRaw))) : 300;

let text = "";
if (args["text-file"]) {
  try {
    const file = String(lastValue(args["text-file"]));
    text = file === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(path.resolve(file), "utf8");
  } catch (e) {
    console.error(`读取文本失败：${e.message}`);
    process.exit(1);
  }
} else if (args.text !== undefined) {
  text = String(lastValue(args.text));
}

if (!msgId || (chatType !== "c2c" && chatType !== "group") || !target || !text.trim()) {
  console.error("参数不完整：需要 --msg-id、--chat-type、--target，以及非空的 --text。");
  usage();
}

const optionArgs = allValues(args.option).map((item) => String(item || "").trim()).filter(Boolean);
const multi = args.multi === "true" || args["multi-select"] === "true";
const freeText = args["free-text"] === "true";
if (multi && optionArgs.length === 0) {
  console.error("--multi 需要至少 1 个 --option。");
  usage();
}
if (freeText && optionArgs.length > 0) {
  console.error("--free-text 不能和 --option 同时使用。");
  usage();
}
const mode = optionArgs.length || multi || freeText ? "question" : "approval";
let options = [];
if (mode === "question" && optionArgs.length) {
  for (const raw of optionArgs) {
    const eq = raw.indexOf("=");
    if (eq > 0) options.push({ label: raw.slice(0, eq).trim(), value: raw.slice(eq + 1).trim() });
    else options.push({ label: raw, value: raw });
  }
}

const endpoint = mode === "approval" ? "/approval" : "/ask";
const payload =
  mode === "approval"
    ? {
        msg_id: msgId,
        chat_type: chatType,
        target,
        title,
        detail: text,
        timeout_ms: timeoutSec * 1000,
        user_openid: userOpenid,
        user_name: userName,
      }
    : {
        msg_id: msgId,
        chat_type: chatType,
        target,
        title,
        question: text,
        options,
        multi_select: multi,
        timeout_ms: timeoutSec * 1000,
        user_openid: userOpenid,
        user_name: userName,
      };

let res;
try {
  res = await fetch(`http://127.0.0.1:${cfg.replyPort || 17890}${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cfg.replyToken || ""}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout((timeoutSec + 30) * 1000),
  });
} catch (e) {
  console.error(`无法连接本机 QQ 桥接（127.0.0.1:${cfg.replyPort || 17890}）：${e.message}。请确认桥接服务正在运行。`);
  process.exit(1);
}

const bodyText = await res.text();
let data = null;
try {
  data = JSON.parse(bodyText);
} catch {
  /* ignore */
}
if (!res.ok || !data?.ok) {
  console.error(`QQ 确认/提问失败（HTTP ${res.status}）：${data?.error || bodyText.slice(0, 500)}`);
  process.exit(1);
}
console.log(JSON.stringify(data));
