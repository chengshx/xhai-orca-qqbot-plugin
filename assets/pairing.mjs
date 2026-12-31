// 配对码白名单认领：6 位大写字母数字，10 分钟有效；同一码可连续添加多人。
// 纯逻辑（可注入随机源/时间），供 worker、bridge 与 node:test 复用。
import crypto from "node:crypto";

export const PAIR_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const PAIR_CODE_LENGTH = 6;
export const PAIR_CODE_TTL_MS = 10 * 60 * 1000;
export const PAIR_PRUNE_AFTER_EXPIRY_MS = 60 * 60 * 1000;
export const PAIR_PURPOSES = ["allow-c2c", "allow-group", "command"];
export const PAIR_PURPOSE_LABEL = {
  "allow-c2c": "私聊白名单",
  "allow-group": "群白名单",
  command: "固定指令白名单",
};
const MAX_CHALLENGES = 20;
const MAX_CLAIMS = 200;

export function generatePairCode(random = () => crypto.randomInt(0, 2 ** 32) / 2 ** 32) {
  let out = "";
  for (let i = 0; i < PAIR_CODE_LENGTH; i++) {
    const idx = Math.min(PAIR_CODE_ALPHABET.length - 1, Math.max(0, Math.floor(random() * PAIR_CODE_ALPHABET.length)));
    out += PAIR_CODE_ALPHABET[idx] ?? "2";
  }
  return out;
}

export function normalizePairCode(raw) {
  return String(raw ?? "")
    .replace(/[^0-9A-Za-z]/g, "")
    .toUpperCase();
}

/** 只有整条消息（或“配对码 ABC123”前缀）是 6 位配对码时才识别，避免误伤普通聊天 */
export function extractPairingCode(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return "";
  const stripped = raw.replace(/^(?:配对码?|pair(?:ing)?\s*code)[\s:：\-]*/i, "").trim();
  const compact = stripped.replace(/[\s\-_]/g, "").toUpperCase();
  const pattern = new RegExp(`^[${PAIR_CODE_ALPHABET}]{${PAIR_CODE_LENGTH}}$`);
  return pattern.test(compact) ? compact : "";
}

function cloneChallenge(challenge) {
  return {
    code: String(challenge.code || ""),
    purpose: String(challenge.purpose || ""),
    expiresAt: Number(challenge.expiresAt) || 0,
    createdAt: Number(challenge.createdAt) || 0,
    claims: Array.isArray(challenge.claims)
      ? challenge.claims
          .filter((c) => c && typeof c === "object" && c.openid)
          .map((c) => ({
            openid: String(c.openid),
            nickname: String(c.nickname || ""),
            scene: c.scene === "group" ? "group" : "c2c",
            sceneName: String(c.sceneName || ""),
            claimedAt: Number(c.claimedAt) || 0,
            state: ["added", "existing", "revoked"].includes(c.state) ? c.state : "added",
          }))
      : [],
    revokedOpenids: Array.isArray(challenge.revokedOpenids)
      ? [...new Set(challenge.revokedOpenids.map((id) => String(id)).filter(Boolean))]
      : [],
  };
}

function normalizeProfiles(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [openid, profile] of Object.entries(raw)) {
    const id = String(openid || "").trim();
    if (!id || !profile || typeof profile !== "object") continue;
    out[id] = {
      nickname: String(profile.nickname || "").trim().slice(0, 80),
      scene: ["c2c", "group", "command"].includes(profile.scene) ? profile.scene : "c2c",
      sceneName: String(profile.sceneName || "").trim().slice(0, 120),
      claimedAt: Number(profile.claimedAt) || 0,
    };
  }
  return out;
}

export function normalizePairingState(raw) {
  const list = Array.isArray(raw?.challenges) ? raw.challenges : [];
  return {
    challenges: list
      .filter((c) => c && typeof c === "object" && PAIR_PURPOSES.includes(c.purpose) && c.code)
      .map(cloneChallenge),
    profiles: normalizeProfiles(raw?.profiles),
  };
}

export function prunePairingState(state, now = Date.now()) {
  const normalized = normalizePairingState(state);
  return {
    challenges: normalized.challenges.filter((c) => c.expiresAt > now - PAIR_PRUNE_AFTER_EXPIRY_MS),
    profiles: normalized.profiles,
  };
}

export function issuePairChallenge(state, purpose, { now = Date.now(), random, ttlMs = PAIR_CODE_TTL_MS } = {}) {
  if (!PAIR_PURPOSES.includes(purpose)) throw new Error("不支持的配对码用途");
  const base = prunePairingState(state, now);
  // 同一用途只保留最新一个进行中的码：生成新码会使同用途旧码失效（未过期的其它用途码保留）
  const kept = base.challenges.filter((c) => c.purpose !== purpose || c.expiresAt <= now);
  const existingCodes = new Set(kept.map((c) => c.code));
  let code = generatePairCode(random);
  for (let guard = 0; existingCodes.has(code) && guard < 50; guard++) {
    code = generatePairCode(random);
  }
  if (existingCodes.has(code)) throw new Error("配对码生成失败，请重试");
  const challenge = {
    code,
    purpose,
    expiresAt: now + Math.max(1000, Number(ttlMs) || PAIR_CODE_TTL_MS),
    createdAt: now,
    claims: [],
    revokedOpenids: [],
  };
  let challenges = [challenge, ...kept];
  if (challenges.length > MAX_CHALLENGES) {
    challenges = challenges
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_CHALLENGES);
  }
  return { state: { challenges, profiles: base.profiles }, challenge: cloneChallenge(challenge) };
}

export function endPairChallenge(state, rawCode, now = Date.now()) {
  const code = normalizePairCode(rawCode);
  const base = prunePairingState(state, now);
  const next = base.challenges.filter((c) => c.code !== code);
  return {
    state: { challenges: next, profiles: base.profiles },
    ended: next.length !== base.challenges.length,
  };
}

export function revokePairIdentity(state, purpose, openid) {
  const id = String(openid || "").trim();
  if (!id || !PAIR_PURPOSES.includes(purpose)) return { state: normalizePairingState(state), changed: false };
  let changed = false;
  const normalized = normalizePairingState(state);
  const challenges = normalized.challenges.map((c) => {
    if (c.purpose !== purpose || c.revokedOpenids.includes(id)) return c;
    changed = true;
    return { ...c, revokedOpenids: [...c.revokedOpenids, id] };
  });
  return { state: { challenges, profiles: normalized.profiles }, changed };
}

export function upsertMemberProfile(state, openid, profile) {
  const id = String(openid || "").trim();
  const base = normalizePairingState(state);
  if (!id) return base;
  const prev = base.profiles[id] || {};
  const nickname = profile?.nickname !== undefined ? String(profile.nickname || "").trim().slice(0, 80) : prev.nickname || "";
  const scene = ["c2c", "group", "command"].includes(profile?.scene) ? profile.scene : prev.scene || "c2c";
  const sceneName =
    profile?.sceneName !== undefined ? String(profile.sceneName || "").trim().slice(0, 120) : prev.sceneName || "";
  const claimedAt = Number(profile?.claimedAt) || prev.claimedAt || 0;
  return {
    challenges: base.challenges,
    profiles: { ...base.profiles, [id]: { nickname, scene, sceneName, claimedAt } },
  };
}

export function validatePairClaim(state, { code: rawCode, purpose, openid: rawOpenid, now = Date.now() } = {}) {
  const code = normalizePairCode(rawCode);
  const openid = String(rawOpenid || "").trim();
  const challenge = (normalizePairingState(state).challenges || []).find((c) => c.code === code);
  if (!challenge) return { ok: false, reason: "unknown" };
  if (now >= challenge.expiresAt) return { ok: false, reason: "expired", challenge };
  if (challenge.purpose !== purpose) return { ok: false, reason: "wrong-scene", challenge };
  if (!openid) return { ok: false, reason: "missing-openid", challenge };
  if (challenge.revokedOpenids.includes(openid)) return { ok: false, reason: "revoked", challenge };
  const previous = challenge.claims.find((c) => c.openid === openid);
  return { ok: true, challenge, alreadyClaimed: Boolean(previous), previousState: previous?.state || "" };
}

export function recordPairClaim(state, rawCode, claim) {
  const code = normalizePairCode(rawCode);
  const openid = String(claim?.openid || "").trim();
  if (!code || !openid) return normalizePairingState(state);
  const base = normalizePairingState(state);
  const challenges = base.challenges.map((c) => {
    if (c.code !== code) return c;
    const entry = {
      openid,
      nickname: String(claim.nickname || "").trim().slice(0, 80),
      scene: claim.scene === "group" ? "group" : "c2c",
      sceneName: String(claim.sceneName || "").trim().slice(0, 120),
      claimedAt: Number(claim.claimedAt) || Date.now(),
      state: ["added", "existing", "revoked"].includes(claim.state) ? claim.state : "added",
    };
    const rest = c.claims.filter((item) => item.openid !== openid);
    return { ...c, claims: [...rest, entry].slice(-MAX_CLAIMS) };
  });
  let next = { challenges, profiles: base.profiles };
  const nickname = String(claim.nickname || "").trim();
  if (nickname || claim.sceneName) {
    next = upsertMemberProfile(next, openid, {
      nickname: nickname || undefined,
      scene: claim.scene === "group" ? "group" : claim.scene === "command" ? "command" : undefined,
      sceneName: claim.sceneName,
      claimedAt: claim.claimedAt,
    });
  }
  return next;
}

export function listActivePairChallenges(state, now = Date.now()) {
  return prunePairingState(state, now)
    .challenges.filter((c) => c.expiresAt > now)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((c) => ({ ...c, claims: c.claims.map((item) => ({ ...item })) }));
}

/** 手动/导入白名单文本解析：每行或逗号分隔，支持 `openid:昵称` / `openid:"带逗号的昵称"` */
export function parseWhitelistEntries(text) {
  const entries = [];
  const makeEntry = (input, openid, nickname) => {
    const id = String(openid ?? "").trim();
    const inputStr = String(input ?? "").trim();
    if (!id || id.length > 1024 || /[\s\0]/.test(id)) return { input: inputStr || id, message: "OpenID 无效" };
    return { input: inputStr, openid: id, nickname: String(nickname ?? "").trim().slice(0, 80) };
  };
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/[:：]\s*"/.test(line)) {
      const quoted = /^([^:：,，;；]+)[:：]\s*("(?:[^"\\]|\\.)*")$/.exec(line);
      if (quoted?.[1] && quoted[2]) {
        try {
          entries.push(makeEntry(line, quoted[1], JSON.parse(quoted[2])));
          continue;
        } catch {
          /* fall through to invalid quoted format */
        }
      }
      entries.push({ input: line, message: "带引号的昵称格式无效，请每行填写一个 OpenID。" });
      continue;
    }
    const parts = line
      .split(/[,，;；]+/)
      .map((part) => part.trim())
      .filter(Boolean);
    for (const part of parts) {
      const colon = part.search(/[:：]/);
      if (colon < 0) entries.push(makeEntry(part, part, ""));
      else entries.push(makeEntry(part, part.slice(0, colon), part.slice(colon + 1)));
    }
  }
  return entries;
}

/** 格式化单条 `openid:昵称`（含分隔符/引号时用 JSON 引号包裹，便于 parseWhitelistEntries 原样还原） */
export function formatWhitelistEntry(openid, nickname) {
  const id = String(openid ?? "").trim();
  const name = String(nickname ?? "").trim().slice(0, 80);
  if (!name) return id;
  return /[,，;；:"\r\n]/.test(name) ? `${id}:${JSON.stringify(name)}` : `${id}:${name}`;
}

/** 生成白名单 CSV（昵称, OpenID, 名单类型）；对以 = + - @ 开头的单元格做公式注入中和 */
export function toWhitelistCsv(rows, { bom = false } = {}) {
  const field = (value) => {
    const raw = String(value ?? "");
    const safe = /^\s*[=+@-]|^[\t\r\n]/.test(raw) ? `'${raw}` : raw;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  const lines = [
    ["昵称", "OpenID", "名单类型"],
    ...(Array.isArray(rows) ? rows : []).map((row) => [
      row?.nickname || "",
      row?.openid || "",
      row?.listType || "",
    ]),
  ];
  return `${bom ? "\uFEFF" : ""}${lines.map((row) => row.map(field).join(",")).join("\r\n")}\r\n`;
}

/** 写给 bridge 的 pairing.json：保留过期 1 小时内的条目，用于区分“过期”和“无效” */
export function pairingFilePayload(state, now = Date.now()) {
  const pruned = prunePairingState(state, now);
  return {
    updatedAt: now,
    profiles: pruned.profiles,
    challenges: pruned.challenges
      .filter((c) => PAIR_PURPOSES.includes(c.purpose))
      .map((c) => ({
        code: c.code,
        purpose: c.purpose,
        expiresAt: c.expiresAt,
        createdAt: c.createdAt,
        claims: c.claims.map((item) => ({ openid: item.openid })),
        revokedOpenids: c.revokedOpenids,
      })),
  };
}
