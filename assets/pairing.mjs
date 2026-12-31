// 配对码白名单认领：6 位大写字母数字，10 分钟有效；同一码可连续添加多人。
// 纯逻辑（可注入随机源/时间），供 worker、bridge 与 node:test 复用。
import crypto from "node:crypto";

export const PAIR_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const PAIR_CODE_LENGTH = 6;
export const PAIR_CODE_TTL_MS = 10 * 60 * 1000;
export const PAIR_PRUNE_AFTER_EXPIRY_MS = 60 * 60 * 1000;
export const PAIR_PURPOSES = ["allow-c2c", "allow-group"];
export const PAIR_PURPOSE_LABEL = {
  "allow-c2c": "私聊白名单",
  "allow-group": "群白名单",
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

export function normalizePairingState(raw) {
  const list = Array.isArray(raw?.challenges) ? raw.challenges : [];
  return {
    challenges: list
      .filter((c) => c && typeof c === "object" && PAIR_PURPOSES.includes(c.purpose) && c.code)
      .map(cloneChallenge),
  };
}

export function prunePairingState(state, now = Date.now()) {
  const normalized = normalizePairingState(state);
  return {
    challenges: normalized.challenges.filter((c) => c.expiresAt > now - PAIR_PRUNE_AFTER_EXPIRY_MS),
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
  return { state: { challenges }, challenge: cloneChallenge(challenge) };
}

export function endPairChallenge(state, rawCode, now = Date.now()) {
  const code = normalizePairCode(rawCode);
  const base = prunePairingState(state, now);
  const next = base.challenges.filter((c) => c.code !== code);
  return { state: { challenges: next }, ended: next.length !== base.challenges.length };
}

export function revokePairIdentity(state, purpose, openid) {
  const id = String(openid || "").trim();
  if (!id || !PAIR_PURPOSES.includes(purpose)) return { state: normalizePairingState(state), changed: false };
  let changed = false;
  const challenges = normalizePairingState(state).challenges.map((c) => {
    if (c.purpose !== purpose || c.revokedOpenids.includes(id)) return c;
    changed = true;
    return { ...c, revokedOpenids: [...c.revokedOpenids, id] };
  });
  return { state: { challenges }, changed };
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
  return { challenges };
}

export function listActivePairChallenges(state, now = Date.now()) {
  return prunePairingState(state, now)
    .challenges.filter((c) => c.expiresAt > now)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((c) => ({ ...c, claims: c.claims.map((item) => ({ ...item })) }));
}

/** 写给 bridge 的 pairing.json：保留过期 1 小时内的条目，用于区分“过期”和“无效” */
export function pairingFilePayload(state, now = Date.now()) {
  return {
    updatedAt: now,
    challenges: prunePairingState(state, now).challenges
      .filter((c) => c.purpose === "allow-c2c" || c.purpose === "allow-group")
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
