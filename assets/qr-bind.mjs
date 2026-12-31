// QQ 扫码绑定协议（纯逻辑 + 可注入 fetch，方便单测）。
// 对齐 @tencent-connect/qqbot-connector：create_bind_task -> connect.html 扫码 -> poll_bind_result -> AES-256-GCM 解密凭据。
import crypto from "node:crypto";
import qrcode from "./qrcode.mjs";

if (qrcode.stringToBytesFuncs && qrcode.stringToBytesFuncs["UTF-8"]) {
  qrcode.stringToBytes = qrcode.stringToBytesFuncs["UTF-8"];
}

export const BIND_HOST = "q.qq.com";
export const BIND_SOURCE = "xhai-orca-qqbot";
export const BIND_STATUS = {
  NONE: 0,
  PENDING: 1,
  COMPLETED: 2,
  EXPIRED: 3,
};

export function generateBindKey() {
  return crypto.randomBytes(32).toString("base64");
}

/** 解密 poll_bind_result 返回的 bot_encrypt_secret（base64: IV(12) + ciphertext + tag(16)） */
export function decryptBindSecret(encryptedBase64, keyBase64) {
  const key = Buffer.from(String(keyBase64 || ""), "base64");
  if (key.length !== 32) throw new Error("绑定密钥长度无效");
  const raw = Buffer.from(String(encryptedBase64 || ""), "base64");
  if (raw.length < 28) throw new Error("加密凭据数据无效");
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ciphertext = raw.subarray(12, raw.length - 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export function buildBindConnectUrl(taskId, source = BIND_SOURCE) {
  const url = new URL(`https://${BIND_HOST}/qqbot/openclaw/connect.html`);
  url.searchParams.set("task_id", String(taskId || ""));
  url.searchParams.set("source", String(source || ""));
  url.searchParams.set("_wv", "2");
  return url.toString();
}

async function postJson(url, body, { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 10000)),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}：${text.slice(0, 200)}`);
  }
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`绑定服务返回非 JSON 响应：${text.slice(0, 200)}`);
  }
  if (!data || typeof data !== "object") throw new Error("绑定服务返回空响应");
  if (Number(data.retcode) !== 0) throw new Error(String(data.msg || "绑定服务返回失败"));
  return data;
}

export async function createBindTask({ fetchImpl = fetch, host = BIND_HOST, timeoutMs = 10000, key } = {}) {
  const bindKey = key || generateBindKey();
  const data = await postJson(
    `https://${host}/lite/create_bind_task`,
    { key: bindKey },
    { fetchImpl, timeoutMs },
  );
  const taskId = String(data?.data?.task_id || "").trim();
  if (!taskId) throw new Error("create_bind_task 响应缺少 task_id");
  return { taskId, key: bindKey };
}

export async function pollBindResult(taskId, { fetchImpl = fetch, host = BIND_HOST, timeoutMs = 10000 } = {}) {
  const data = await postJson(
    `https://${host}/lite/poll_bind_result`,
    { task_id: String(taskId || "") },
    { fetchImpl, timeoutMs },
  );
  const payload = data?.data || {};
  const status = Number(payload.status ?? BIND_STATUS.NONE);
  return {
    status,
    appId: String(payload.bot_appid ?? "").trim(),
    encryptedSecret: String(payload.bot_encrypt_secret ?? ""),
    userOpenid: String(payload.user_openid ?? "").trim(),
  };
}

/** 生成 SVG 字符串；二维码由本机可信源编码，不依赖外部图片服务 */
export function renderQrSvg(text, { size = 240, margin = 2 } = {}) {
  const qr = qrcode(0, "M");
  qr.addData(String(text || ""));
  qr.make();
  const count = qr.getModuleCount();
  const total = count + margin * 2;
  const parts = [];
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (qr.isDark(row, col)) {
        parts.push(`M${col + margin},${row + margin}h1v1h-1z`);
      }
    }
  }
  const px = Math.max(120, Number(size) || 240);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">` +
    `<rect width="${total}" height="${total}" fill="#ffffff"/>` +
    `<path d="${parts.join("")}" fill="#111827"/>` +
    `</svg>`
  );
}

export function renderQrSvgDataUrl(text, options = {}) {
  const svg = renderQrSvg(text, options);
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}
