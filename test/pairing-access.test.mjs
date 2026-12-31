import test from "node:test";
import assert from "node:assert/strict";
import {
  PAIR_CODE_TTL_MS,
  endPairChallenge,
  extractPairingCode,
  formatWhitelistEntry,
  generatePairCode,
  issuePairChallenge,
  listActivePairChallenges,
  normalizePairCode,
  normalizePairingState,
  pairingFilePayload,
  parseWhitelistEntries,
  recordPairClaim,
  revokePairIdentity,
  toWhitelistCsv,
  upsertMemberProfile,
  validatePairClaim,
} from "../assets/pairing.mjs";
import {
  defaultRuntimeCommands,
  mergeBuiltinAliases,
  runtimeCfgFromPrompt,
} from "../assets/runtime-config.mjs";
import { detectLocalCommand } from "../assets/matching.mjs";

test("配对码生成、归一化与消息提取", () => {
  assert.equal(generatePairCode(() => 0), "222222");
  assert.equal(generatePairCode(() => 0.999999), "ZZZZZZ");
  assert.equal(normalizePairCode("ab-c 23 4"), "ABC234");
  assert.equal(extractPairingCode("ABC234"), "ABC234");
  assert.equal(extractPairingCode("配对码 abc-234"), "ABC234");
  assert.equal(extractPairingCode("pair code AB C2 34"), "ABC234");
  assert.equal(extractPairingCode("帮我查一下 ABC234"), "");
  assert.equal(extractPairingCode("ABC234 帮我查一下"), "");
  assert.equal(extractPairingCode("ABC0O1"), ""); // 易混字符不在字母表内
  assert.equal(extractPairingCode(""), "");
});

test("配对码生命周期：生成、替换同用途、结束与过期", () => {
  const t0 = 1_000_000;
  const issued = issuePairChallenge({ challenges: [] }, "allow-c2c", { now: t0, random: () => 0 });
  assert.equal(issued.challenge.code, "222222");
  assert.equal(issued.challenge.expiresAt, t0 + PAIR_CODE_TTL_MS);
  assert.equal(listActivePairChallenges(issued.state, t0 + 1000).length, 1);

  const issuedGroup = issuePairChallenge(issued.state, "allow-group", { now: t0 + 1000, random: () => 0.5 });
  assert.equal(issuedGroup.state.challenges.length, 2);
  assert.equal(listActivePairChallenges(issuedGroup.state, t0 + 2000).length, 2);

  // 同用途新码使旧码失效
  const replaced = issuePairChallenge(issuedGroup.state, "allow-c2c", { now: t0 + 2000, random: () => 0.1 });
  const activeC2c = listActivePairChallenges(replaced.state, t0 + 3000).filter((c) => c.purpose === "allow-c2c");
  assert.equal(activeC2c.length, 1);
  assert.notEqual(activeC2c[0].code, "222222");
  assert.equal(listActivePairChallenges(replaced.state, t0 + 3000).length, 2);

  const validationExpired = validatePairClaim(replaced.state, {
    code: activeC2c[0].code,
    purpose: "allow-c2c",
    openid: "U1",
    now: t0 + 2000 + PAIR_CODE_TTL_MS,
  });
  assert.equal(validationExpired.ok, false);
  assert.equal(validationExpired.reason, "expired");

  const ended = endPairChallenge(replaced.state, activeC2c[0].code, t0 + 3000);
  assert.equal(ended.ended, true);
  assert.equal(listActivePairChallenges(ended.state, t0 + 3000).some((c) => c.code === activeC2c[0].code), false);
});

test("配对码认领校验与撤销栅栏", () => {
  const t0 = 2_000_000;
  const issued = issuePairChallenge({ challenges: [] }, "allow-group", { now: t0, random: () => 0.4 });
  const code = issued.challenge.code;
  let state = issued.state;

  assert.equal(validatePairClaim(state, { code: "ZZZZZZ", purpose: "allow-group", openid: "G1", now: t0 }).reason, "unknown");
  assert.equal(validatePairClaim(state, { code, purpose: "allow-c2c", openid: "G1", now: t0 }).reason, "wrong-scene");
  assert.equal(validatePairClaim(state, { code, purpose: "allow-group", openid: "", now: t0 }).reason, "missing-openid");
  const ok = validatePairClaim(state, { code, purpose: "allow-group", openid: "G1", now: t0 });
  assert.equal(ok.ok, true);
  assert.equal(ok.alreadyClaimed, false);

  state = recordPairClaim(state, code, {
    openid: "G1",
    nickname: "测试群",
    scene: "group",
    sceneName: "群聊",
    claimedAt: t0 + 10,
    state: "added",
  });
  const again = validatePairClaim(state, { code, purpose: "allow-group", openid: "G1", now: t0 + 20 });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyClaimed, true);
  assert.equal(again.previousState, "added");
  assert.equal(listActivePairChallenges(state, t0 + 20)[0].claims.length, 1);

  // 同一码可连续添加多人
  const second = validatePairClaim(state, { code, purpose: "allow-group", openid: "G2", now: t0 + 30 });
  assert.equal(second.ok, true);
  assert.equal(second.alreadyClaimed, false);

  // 移除身份后写入撤销栅栏，旧码不能再加回；同用途新码不受影响
  const revoked = revokePairIdentity(state, "allow-group", "G1");
  assert.equal(revoked.changed, true);
  state = revoked.state;
  assert.equal(validatePairClaim(state, { code, purpose: "allow-group", openid: "G1", now: t0 + 40 }).reason, "revoked");
  assert.equal(validatePairClaim(state, { code, purpose: "allow-group", openid: "G2", now: t0 + 40 }).ok, true);
  const fresh = issuePairChallenge(state, "allow-group", { now: t0 + 50, random: () => 0.8 });
  assert.equal(validatePairClaim(fresh.state, { code: fresh.challenge.code, purpose: "allow-group", openid: "G1", now: t0 + 60 }).ok, true);

  const file = pairingFilePayload(state, t0 + 60);
  assert.ok(file.challenges.some((c) => c.code === code && c.revokedOpenids.includes("G1")));
  assert.ok(normalizePairingState({ challenges: [{ purpose: "bad", code: "X" }] }).challenges.length === 0);
});

test("固定指令白名单配对码、成员昵称保存与白名单文本解析/CSV 导出", () => {
  const t0 = 3_000_000;
  const issued = issuePairChallenge({ challenges: [], profiles: { EXIST: { nickname: "旧昵称" } } }, "command", {
    now: t0,
    random: () => 0.3,
  });
  const code = issued.challenge.code;
  assert.ok(validatePairClaim(issued.state, { code, purpose: "command", openid: "U1", now: t0 }).ok);
  let state = recordPairClaim(issued.state, code, {
    openid: "U1",
    nickname: "小明",
    scene: "c2c",
    sceneName: "私聊",
    claimedAt: t0 + 100,
    state: "added",
  });
  assert.equal(state.profiles.U1.nickname, "小明");
  assert.equal(state.profiles.EXIST.nickname, "旧昵称");
  state = upsertMemberProfile(state, "G1", { nickname: "测试群", scene: "group", sceneName: "群聊", claimedAt: t0 });
  assert.equal(state.profiles.G1.scene, "group");
  const revoked = revokePairIdentity(state, "command", "U1");
  assert.equal(revoked.state.profiles.U1.nickname, "小明");
  const file = pairingFilePayload(revoked.state, t0 + 300);
  assert.ok(file.challenges.some((c) => c.purpose === "command" && c.revokedOpenids.includes("U1")));
  const ended = endPairChallenge(revoked.state, code, t0 + 200);
  assert.equal(ended.state.profiles.U1.nickname, "小明");

  const entries = parseWhitelistEntries(
    [
      "A1:小明",
      "B2",
      "C3,D4:小四",
      'E5: "带逗号的昵称,测试"',
      "bad id:张三",
      'F6: "未闭合',
    ].join("\n"),
  );
  assert.deepEqual(entries[0], { input: "A1:小明", openid: "A1", nickname: "小明" });
  assert.deepEqual(entries[1], { input: "B2", openid: "B2", nickname: "" });
  assert.equal(entries[2].openid, "C3");
  assert.equal(entries[3].openid, "D4");
  assert.equal(entries[3].nickname, "小四");
  assert.equal(entries[4].nickname, "带逗号的昵称,测试");
  assert.ok(entries[5].message);
  assert.ok(entries[6].message);
  assert.equal(formatWhitelistEntry("A1", "小明"), "A1:小明");
  assert.equal(formatWhitelistEntry("A1", "带,逗号"), 'A1:"带,逗号"');
  assert.deepEqual(parseWhitelistEntries(formatWhitelistEntry("A1", "带,逗号")), [
    { input: 'A1:"带,逗号"', openid: "A1", nickname: "带,逗号" },
  ]);
  const csv = toWhitelistCsv(
    [
      { nickname: "小明", openid: "A1", listType: "私聊白名单" },
      { nickname: '=HYPERLINK("x")', openid: "B2", listType: "群白名单" },
    ],
    { bom: true },
  );
  assert.ok(csv.startsWith('\uFEFF"昵称","OpenID","名单类型"\r\n'));
  assert.ok(csv.includes('"小明","A1","私聊白名单"'));
  assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`));
});

test("运行时指令保留单条指令权限字段", () => {
  const b64 = (v) => Buffer.from(JSON.stringify(v), "utf8").toString("base64");
  const prompt = [
    "[qqbot-config]",
    "wakeKeywords=小助理",
    `commandsBase64=${b64([
      { trigger: "重置对话,new", action: "reset", enabled: true, permission: "admin" },
      { trigger: "帮助", action: "help", enabled: true },
    ])}`,
    "[/qqbot-config]",
  ].join("\n");
  const cfg = runtimeCfgFromPrompt(prompt, {});
  assert.equal(cfg.commands[0].permission, "admin");
  assert.equal(cfg.commands[1].permission, "all");
  assert.equal(cfg.commands[0].action, "reset");
});

test("运行时配置解析访问模式、指令权限、消息处理方式与配对相关列表", () => {
  const b64 = (v) => Buffer.from(JSON.stringify(v), "utf8").toString("base64");
  const prompt = [
    "[qqbot-config]",
    "wakeKeywords=小助理",
    "wakeWindowMinutes=5",
    "c2cAccessMode=open",
    "groupAccessMode=allowlist",
    "commandAccessMode=admin",
    "messageHandlingMode=interrupt",
    `allowedC2CBase64=${b64(["U1", "U2"])}`,
    `allowedGroupsBase64=${b64(["G1"])}`,
    `commandOpenidsBase64=${b64(["C1"])}`,
    "[/qqbot-config]",
  ].join("\n");
  const cfg = runtimeCfgFromPrompt(prompt, {});
  assert.equal(cfg.c2cAccessMode, "open");
  assert.equal(cfg.groupAccessMode, "allowlist");
  assert.equal(cfg.commandAccessMode, "admin");
  assert.equal(cfg.messageHandlingMode, "interrupt");
  assert.deepEqual(cfg.allowedC2C, ["U1", "U2"]);
  assert.deepEqual(cfg.allowedGroups, ["G1"]);
  assert.deepEqual(cfg.commandOpenids, ["C1"]);
  assert.equal(cfg.accessFromPrompt, true);

  const legacy = runtimeCfgFromPrompt("[qqbot-config]\nwakeKeywords=小助理\n[/qqbot-config]", {});
  assert.equal(legacy.accessFromPrompt, false);
  assert.equal(legacy.c2cAccessMode, "allowlist");
  assert.equal(legacy.messageHandlingMode, "queue");

  const invalid = runtimeCfgFromPrompt(
    "[qqbot-config]\nc2cAccessMode=wat\ngroupAccessMode=disabled\ncommandAccessMode=x\nmessageHandlingMode=y\n[/qqbot-config]",
    {},
  );
  assert.equal(invalid.c2cAccessMode, "allowlist");
  assert.equal(invalid.groupAccessMode, "disabled");
  assert.equal(invalid.commandAccessMode, "open");
  assert.equal(invalid.messageHandlingMode, "queue");
});

test("内置指令补齐 /stop 与 /bot-help 别名", () => {
  const commands = mergeBuiltinAliases([
    { trigger: "取消排队", action: "cancel", enabled: true },
    { trigger: "帮助,指令", action: "help", enabled: true },
  ]);
  const cancel = commands.find((c) => c.action === "cancel");
  const help = commands.find((c) => c.action === "help");
  assert.ok(cancel.trigger.includes("stop"));
  assert.ok(cancel.trigger.includes("停止"));
  assert.ok(help.trigger.includes("bot-help"));
  assert.equal(detectLocalCommand("/stop", { commands, wakeKeywords: [] })?.action, "cancel");
  assert.equal(detectLocalCommand("/bot-help", { commands, wakeKeywords: [] })?.action, "help");
  assert.equal(
    defaultRuntimeCommands().find((c) => c.action === "cancel").trigger.includes("bot-stop"),
    true,
  );
});
