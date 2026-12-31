#!/usr/bin/env node
// 主动发送消息到 QQ（不需要 msg_id）：调用本机 qq-bridge 的 /send 接口。
// 用法：
//   node send.mjs --chat-type <c2c|group> --target <openid> --text "通知内容"
//   node send.mjs --chat-type <c2c|group> --target <openid> --file <本地文件路径> [--file ...] [--text "说明"]
//   --text-file - 可从 stdin 读取文本。私聊 target=user_openid，群聊 target=group_openid。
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
      "用法：node send.mjs --chat-type <c2c|group> --target <openid> [--text <文本> | --text-file <文件>] [--file <文件路径>]...",
      "  --chat-type c2c 时 target 为 user_openid；group 时 target 为 group_openid；--text-file - 表示从 stdin 读取。",
      "  --file 可重复指定多个本地文件，作为 QQ 文件消息发送；文本与文件共用平台主动消息频控。",
    ].join("\n"),
  );
  process.exit(2);
}

function lastValue(value, fallback = "") {
  if (Array.isArray(value)) return value[value.length - 1] ?? fallback;
  return value ?? fallback;
}

let cfg;
try {
  const pre = parseArgs(process.argv.slice(2));
  const configPath = pre.config ? path.resolve(String(pre.config)) : path.join(SCRIPT_DIR, "config.json");
  cfg = JSON.parse(fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, ""));
} catch (e) {
  console.error(`读取 config.json 失败：${e.message}`);
  process.exit(1);
}

const args = parseArgs(process.argv.slice(2));
const chatType = String(lastValue(args["chat-type"])).trim();
const target = String(lastValue(args.target)).trim();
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
const rawFiles = args.file;
const fileArgs = Array.isArray(rawFiles) ? rawFiles : rawFiles ? [rawFiles] : [];
const files = fileArgs
  .map((item) => String(item || "").trim())
  .filter(Boolean)
  .map((item) => ({ path: path.resolve(item) }));

if ((chatType !== "c2c" && chatType !== "group") || !target || (!text.trim() && !files.length)) {
  console.error("参数不完整：需要 --chat-type、--target，以及非空文本或 --file。");
  usage();
}

let res;
try {
  res = await fetch(`http://127.0.0.1:${cfg.replyPort || 17890}/send`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cfg.replyToken || ""}`,
    },
    body: JSON.stringify({ chat_type: chatType, target, text, files }),
    signal: AbortSignal.timeout(300000),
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
  console.error(`QQ 主动发送失败（HTTP ${res.status}）：${data?.error || bodyText.slice(0, 500)}`);
  process.exit(1);
}
console.log(JSON.stringify(data));
