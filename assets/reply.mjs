#!/usr/bin/env node
// 把回复发回 QQ 的本地 CLI：调用本机 qq-bridge 的回复接口。
// 用法：
//   node reply.mjs --msg-id <msg_id> --chat-type <c2c|group> --target <openid> --text "回复内容"
//   node reply.mjs --msg-id <msg_id> --chat-type <c2c|group> --target <openid> --text-file <文件路径>
//   node reply.mjs --msg-id <msg_id> --chat-type <c2c|group> --target <openid> --text-file -   （从 stdin 读）
// 其中 target：私聊用 user_openid，群聊用 group_openid。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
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

function usage() {
  console.error(
    [
      "用法：node reply.mjs --msg-id <msg_id> --chat-type <c2c|group> --target <openid> (--text <文本> | --text-file <文件>)",
      "  --chat-type c2c 时 target 为 user_openid；group 时 target 为 group_openid；--text-file - 表示从 stdin 读取。",
    ].join("\n"),
  );
  process.exit(2);
}

let cfg;
try {
  const configPath = parseArgs(process.argv.slice(2)).config
    ? path.resolve(parseArgs(process.argv.slice(2)).config)
    : path.join(SCRIPT_DIR, "config.json");
  cfg = JSON.parse(fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, ""));
} catch (e) {
  console.error(`读取 config.json 失败：${e.message}`);
  process.exit(1);
}

const args = parseArgs(process.argv.slice(2));
const msgId = (args["msg-id"] || "").trim();
const chatType = (args["chat-type"] || "").trim();
const target = (args["target"] || "").trim();
let text = "";

if (args["text-file"]) {
  try {
    const file = args["text-file"];
    text = file === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(path.resolve(file), "utf8");
  } catch (e) {
    console.error(`读取回复文本失败：${e.message}`);
    process.exit(1);
  }
} else if (typeof args["text"] === "string") {
  text = args["text"];
}

if (!msgId || (chatType !== "c2c" && chatType !== "group") || !target || !text.trim()) {
  console.error("参数不完整：需要 --msg-id、--chat-type、--target 和非空回复文本。");
  usage();
}

let res;
try {
  res = await fetch(`http://127.0.0.1:${cfg.replyPort || 17890}/reply`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cfg.replyToken || ""}`,
    },
    body: JSON.stringify({ msg_id: msgId, chat_type: chatType, target, text }),
    signal: AbortSignal.timeout(60000),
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
  console.error(`QQ 回复失败（HTTP ${res.status}）：${data?.error || bodyText.slice(0, 500)}`);
  process.exit(1);
}
console.log(JSON.stringify(data));
