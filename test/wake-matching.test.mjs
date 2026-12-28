import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzeMessage,
  detectLocalCommand,
  isRealGroupWakeReason,
  isWithinWakeWindow,
  matchWakeKeyword,
  normalizeCommandText,
  normalizeText,
  parseWakeKeywordList,
  resolveGroupWakeReason,
  stripWakeKeywords,
  validateWakeKeywords,
} from "../assets/matching.mjs";

const DEFAULT_KEYWORDS = ["小助理", "程少的小助理"];
const DEFAULT_COMMANDS = [
  { trigger: "查看队列,队列状态,队列", action: "queue", enabled: true },
  { trigger: "任务进度,进度", action: "progress", enabled: true },
  { trigger: "取消排队", action: "cancel", enabled: true },
  { trigger: "帮助,指令", action: "help", enabled: true },
];

test("默认唤醒词按完整词正常唤醒", () => {
  assert.equal(matchWakeKeyword("小助理", DEFAULT_KEYWORDS), "小助理");
  assert.equal(matchWakeKeyword("小助理 帮我查一下", DEFAULT_KEYWORDS), "小助理");
  assert.equal(matchWakeKeyword("小助理，帮我查一下", DEFAULT_KEYWORDS), "小助理");
  assert.equal(matchWakeKeyword("程少的小助理 查看队列", DEFAULT_KEYWORDS), "程少的小助理");

  const analysis = analyzeMessage({
    content: "<@!bot001> 小助理 查看队列",
    mentions: [{ member_openid: "bot001", member_nickname: "小助理", is_you: true }],
  });
  assert.equal(analysis.selfMentioned, true);
  assert.equal(analysis.matchText, "小助理 查看队列");
  assert.equal(matchWakeKeyword(analysis.matchText, DEFAULT_KEYWORDS), "小助理");
});

test("不误唤醒更长包含词", () => {
  for (const text of [
    "小助理员",
    "我的小助理朋友",
    "小助理的猫",
    "小助理员 帮我查一下",
    "我的小助理朋友在吗",
  ]) {
    assert.equal(matchWakeKeyword(text, DEFAULT_KEYWORDS), null, text);
  }
});

test("英文/数字词边界：AI 不命中 said/email", () => {
  const kw = ["AI"];
  assert.equal(matchWakeKeyword("AI 帮我查一下", kw), "AI");
  assert.equal(matchWakeKeyword("请 AI 帮我看下", kw), "AI");
  assert.equal(matchWakeKeyword("请ai帮忙", kw), "AI");
  assert.equal(matchWakeKeyword("said", kw), null);
  assert.equal(matchWakeKeyword("email", kw), null);
  assert.equal(matchWakeKeyword("openai", kw), null);
  assert.equal(matchWakeKeyword("AI2", kw), null);
  assert.equal(matchWakeKeyword("ＡＩ 帮我查一下", kw), "AI");

  const digits = ["123"];
  assert.equal(matchWakeKeyword("123 帮我查", digits), "123");
  assert.equal(matchWakeKeyword("a123", digits), null);
  assert.equal(matchWakeKeyword("1234", digits), null);
});

test("全角/零宽字符归一化", () => {
  assert.equal(normalizeText("　ＡＩ 小\u200B助理  "), "ai 小助理");
  assert.equal(matchWakeKeyword("小\u200B助理 帮我查一下", DEFAULT_KEYWORDS), "小助理");
  assert.equal(matchWakeKeyword("小助理\uFEFF", DEFAULT_KEYWORDS), "小助理");
  assert.deepEqual(parseWakeKeywordList("小助理，Ａ\u200BＩ、程少的小助理\n小助理"), [
    "小助理",
    "AI",
    "程少的小助理",
  ]);
});

test("唤醒词配置支持逗号/中文逗号/顿号/换行分隔并去重", () => {
  assert.deepEqual(
    parseWakeKeywordList("小助理,程少的小助理，小助手、备用词\n第二行,小助理"),
    ["小助理", "程少的小助理", "小助手", "备用词", "第二行"],
  );
  assert.deepEqual(parseWakeKeywordList("  \n , ，、 "), []);
});

test("唤醒词校验：最短长度、重复词、与固定指令触发词冲突提示", () => {
  const shortHan = validateWakeKeywords("中");
  assert.equal(shortHan.ok, false);
  assert.match(shortHan.errors[0], /太短/);

  const shortAscii = validateWakeKeywords("AI");
  assert.equal(shortAscii.ok, false);
  assert.match(shortAscii.errors[0], /太短/);

  const ok = validateWakeKeywords("小助理,ＡＩ助手,abc");
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.keywords, ["小助理", "AI助手", "abc"]);

  const dup = validateWakeKeywords("小助理,小助理,程少的小助理");
  assert.equal(dup.ok, true);
  assert.deepEqual(dup.keywords, ["小助理", "程少的小助理"]);
  assert.deepEqual(dup.duplicates, ["小助理"]);

  const dupFullWidth = validateWakeKeywords("ＡＩ助手,ai助手");
  assert.equal(dupFullWidth.ok, true);
  assert.deepEqual(dupFullWidth.keywords, ["AI助手"]);
  assert.deepEqual(dupFullWidth.duplicates, ["ai助手"]);

  const conflict = validateWakeKeywords("小助理,帮助", {
    commandTriggers: ["查看队列,队列状态,队列", "帮助,指令"],
  });
  assert.equal(conflict.ok, true);
  assert.equal(conflict.warnings.length, 1);
  assert.match(conflict.warnings[0], /帮助/);

  const nestedConflict = validateWakeKeywords("小助理", { commandTriggers: ["小助理 查看队列"] });
  assert.equal(nestedConflict.warnings.length, 1);
  assert.match(nestedConflict.warnings[0], /冲突/);

  // 非完整词不构成冲突（「队列」不会命中「查看队列」）
  const noConflict = validateWakeKeywords("队列", { commandTriggers: ["查看队列"] });
  assert.equal(noConflict.warnings.length, 0);

  const empty = validateWakeKeywords("");
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.keywords, []);
});

test("群友昵称=小助理/小助理的猫/程少的小助理 不唤醒也不触发指令", () => {
  for (const nickname of ["小助理", "小助理的猫", "程少的小助理"]) {
    const analysis = analyzeMessage({
      content: "<@!u100> 帮我查一下",
      mentions: [{ member_openid: "u100", member_nickname: nickname, is_you: false }],
    });
    assert.equal(analysis.selfMentioned, false, nickname);
    assert.equal(analysis.matchText, "帮我查一下", nickname);
    assert.equal(analysis.displayContent, `@${nickname} 帮我查一下`, nickname);
    assert.equal(matchWakeKeyword(analysis.matchText, DEFAULT_KEYWORDS), null, nickname);
    assert.equal(
      detectLocalCommand(analysis, {
        commands: DEFAULT_COMMANDS,
        wakeKeywords: DEFAULT_KEYWORDS,
        requireWake: true,
      }),
      null,
      nickname,
    );
    assert.equal(
      detectLocalCommand(analysis, {
        commands: DEFAULT_COMMANDS,
        wakeKeywords: DEFAULT_KEYWORDS,
        requireWake: false,
      }),
      null,
      nickname,
    );
    assert.equal(
      resolveGroupWakeReason({
        selfMentioned: analysis.selfMentioned,
        keywordMatched: false,
        mentionedOther: analysis.mentionedOther,
        lastWakeAt: 0,
        now: 1000,
        windowMs: 600000,
      }),
      "",
      nickname,
    );
  }

  // 事件直接给 @昵称 而非 token 时同样不误判
  const literal = analyzeMessage({
    content: "@小助理 帮助",
    mentions: [{ member_openid: "u1", member_nickname: "小助理", is_you: false }],
  });
  assert.equal(literal.matchText, "帮助");
  assert.equal(literal.commandText, "@小助理 帮助");
  assert.equal(
    detectLocalCommand(literal, {
      commands: DEFAULT_COMMANDS,
      wakeKeywords: DEFAULT_KEYWORDS,
      requireWake: false,
    }),
    null,
  );
});

test("@机器人 正常唤醒（is_you / bot / <@!id>）", () => {
  const variants = [
    { content: "<@!bot9> 帮我查一下", mentions: [{ member_openid: "bot9", member_nickname: "小助理", is_you: true }] },
    { content: "<@bot9> 帮我查一下", mentions: [{ id: "bot9", member_nickname: "机器人", bot: true }] },
    {
      content: "<@!bot9> 帮我查一下",
      mentions: [{ member_openid: "bot9", member_nickname: "小助理", is_you: true, bot: true }],
    },
  ];
  for (const d of variants) {
    const analysis = analyzeMessage(d);
    assert.equal(analysis.selfMentioned, true);
    assert.equal(analysis.matchText, "帮我查一下");
    assert.equal(analysis.commandText, "帮我查一下");
    assert.equal(
      resolveGroupWakeReason({
        selfMentioned: analysis.selfMentioned,
        keywordMatched: false,
        mentionedOther: analysis.mentionedOther,
        lastWakeAt: 0,
        now: 1000,
        windowMs: 600000,
      }),
      "mention",
    );
  }
});

test("<@!id> 与 <@all> mention 解析；不生成「成员」占位参与匹配/指令", () => {
  const user = analyzeMessage({
    content: "<@!u1> 你好",
    mentions: [{ member_openid: "u1", member_nickname: "张三" }],
  });
  assert.equal(user.displayContent, "@张三 你好");
  assert.equal(user.matchText, "你好");
  assert.equal(user.mentionedOther, true);
  assert.equal(user.selfMentioned, false);

  const all = analyzeMessage({ content: "<@all> 大家好", mentions: [{ scope: "all" }] });
  assert.equal(all.displayContent, "@全体成员 大家好");
  assert.equal(all.matchText, "大家好");
  assert.equal(all.selfMentioned, false);
  assert.equal(all.mentionAll, true);
  assert.equal(matchWakeKeyword(all.matchText, DEFAULT_KEYWORDS), null);
  assert.equal(
    detectLocalCommand(all, { commands: DEFAULT_COMMANDS, wakeKeywords: DEFAULT_KEYWORDS, requireWake: true }),
    null,
  );

  const allBang = analyzeMessage({ content: "<@!all> 大家好" });
  assert.equal(allBang.displayContent, "@全体成员 大家好");
  assert.equal(allBang.matchText, "大家好");
  assert.equal(allBang.selfMentioned, false);

  const allHelp = analyzeMessage({ content: "<@all> 帮助", mentions: [{ scope: "all" }] });
  assert.equal(
    detectLocalCommand(allHelp, {
      commands: DEFAULT_COMMANDS,
      wakeKeywords: DEFAULT_KEYWORDS,
      requireWake: false,
    }),
    null,
  );

  const noNick = analyzeMessage({
    content: "<@!u9> 帮助",
    mentions: [{ member_openid: "u9", is_you: false }],
  });
  assert.ok(!noNick.matchText.includes("成员"));
  assert.ok(!noNick.commandText.includes("成员"));
  assert.equal(
    detectLocalCommand(noNick, {
      commands: DEFAULT_COMMANDS,
      wakeKeywords: DEFAULT_KEYWORDS,
      requireWake: false,
    }),
    null,
  );
});

test("「@机器人 帮助」触发本地指令，「@张三 帮助」不触发", () => {
  const botHelp = analyzeMessage({
    content: "<@!bot9> 帮助",
    mentions: [{ member_openid: "bot9", member_nickname: "小助理", is_you: true }],
  });
  assert.equal(
    detectLocalCommand(botHelp, {
      commands: DEFAULT_COMMANDS,
      wakeKeywords: DEFAULT_KEYWORDS,
      requireWake: true,
    })?.action,
    "help",
  );

  const botQueue = analyzeMessage({
    content: "<@!bot9> 查看队列",
    mentions: [{ member_openid: "bot9", member_nickname: "小助理", bot: true }],
  });
  assert.equal(
    detectLocalCommand(botQueue, {
      commands: DEFAULT_COMMANDS,
      wakeKeywords: DEFAULT_KEYWORDS,
      requireWake: true,
    })?.action,
    "queue",
  );

  const zhangHelp = analyzeMessage({
    content: "<@!u1> 帮助",
    mentions: [{ member_openid: "u1", member_nickname: "张三", is_you: false }],
  });
  assert.equal(
    detectLocalCommand(zhangHelp, {
      commands: DEFAULT_COMMANDS,
      wakeKeywords: DEFAULT_KEYWORDS,
      requireWake: true,
    }),
    null,
  );
  assert.equal(
    detectLocalCommand(zhangHelp, {
      commands: DEFAULT_COMMANDS,
      wakeKeywords: DEFAULT_KEYWORDS,
      requireWake: false,
    }),
    null,
  );
  assert.equal(
    detectLocalCommand("@张三 帮助", { commands: DEFAULT_COMMANDS, wakeKeywords: DEFAULT_KEYWORDS }),
    null,
  );
  assert.equal(
    detectLocalCommand("@张三 查看队列", { commands: DEFAULT_COMMANDS, wakeKeywords: DEFAULT_KEYWORDS }),
    null,
  );

  const plainHelp = analyzeMessage({ content: "帮助", mentions: [] });
  assert.equal(
    detectLocalCommand(plainHelp, {
      commands: DEFAULT_COMMANDS,
      wakeKeywords: DEFAULT_KEYWORDS,
      requireWake: true,
    }),
    null,
  );

  const keywordHelp = analyzeMessage({ content: "小助理 查看队列", mentions: [] });
  assert.equal(
    detectLocalCommand(keywordHelp, {
      commands: DEFAULT_COMMANDS,
      wakeKeywords: DEFAULT_KEYWORDS,
      requireWake: true,
    })?.action,
    "queue",
  );
});

test("stripWakeKeywords 最长词优先（两种唤醒词顺序）", () => {
  const orders = [
    ["小助理", "程少的小助理"],
    ["程少的小助理", "小助理"],
  ];
  for (const keywords of orders) {
    assert.equal(stripWakeKeywords("程少的小助理 查看队列", keywords), "查看队列");
    assert.equal(normalizeCommandText("程少的小助理 查看队列", keywords), "查看队列");
    const full = analyzeMessage({ content: "程少的小助理 查看队列" });
    assert.equal(
      detectLocalCommand(full, { commands: DEFAULT_COMMANDS, wakeKeywords: keywords, requireWake: true })?.action,
      "queue",
    );
    const short = analyzeMessage({ content: "小助理 查看队列" });
    assert.equal(
      detectLocalCommand(short, { commands: DEFAULT_COMMANDS, wakeKeywords: keywords, requireWake: true })?.action,
      "queue",
    );
    const other = analyzeMessage({ content: "程少的小助理 帮我查一下" });
    assert.equal(matchWakeKeyword(other.matchText, keywords), "程少的小助理");
  }
  assert.equal(stripWakeKeywords("小助理员 查看队列", orders[0]), "小助理员 查看队列");
});

test("取消排队带序号仍可用", () => {
  const analysis = analyzeMessage({
    content: "<@!bot9> 取消排队 2",
    mentions: [{ member_openid: "bot9", is_you: true }],
  });
  const cmd = detectLocalCommand(analysis, {
    commands: DEFAULT_COMMANDS,
    wakeKeywords: DEFAULT_KEYWORDS,
    requireWake: true,
  });
  assert.equal(cmd?.action, "cancel");
  assert.equal(cmd?.index, 2);
});

test("续聊窗口：t0+9 命中 / t0+11 过期，followup 不续期", () => {
  const t0 = 1_000_000_000;
  const windowMs = 10 * 60 * 1000;
  assert.equal(isWithinWakeWindow(t0, t0 + 9 * 60 * 1000, windowMs), true);
  assert.equal(isWithinWakeWindow(t0, t0 + 10 * 60 * 1000, windowMs), true);
  assert.equal(isWithinWakeWindow(t0, t0 + 11 * 60 * 1000, windowMs), false);
  assert.equal(isWithinWakeWindow(t0, t0 + 9 * 60 * 1000, 0), false);

  const reasonAt9 = resolveGroupWakeReason({ lastWakeAt: t0, now: t0 + 9 * 60 * 1000, windowMs });
  assert.equal(reasonAt9, "followup");
  assert.equal(isRealGroupWakeReason(reasonAt9), false);
  assert.equal(isRealGroupWakeReason("mention"), true);
  assert.equal(isRealGroupWakeReason("keyword"), true);

  // followup 消息不刷新 lastWakeAt，因此 t0+11 仍按 t0 过期
  assert.equal(
    resolveGroupWakeReason({ lastWakeAt: t0, now: t0 + 11 * 60 * 1000, windowMs }),
    "",
  );
  // 真实 wake 不受窗口过期影响
  assert.equal(
    resolveGroupWakeReason({ selfMentioned: true, lastWakeAt: t0, now: t0 + 11 * 60 * 1000, windowMs }),
    "mention",
  );
  assert.equal(
    resolveGroupWakeReason({ keywordMatched: true, lastWakeAt: t0, now: t0 + 11 * 60 * 1000, windowMs }),
    "keyword",
  );
});

test("followup 中 @其他群友且未 @机器人 不转发；@机器人 仍正常唤醒", () => {
  const t0 = 1_000_000_000;
  const now = t0 + 9 * 60 * 1000;
  const windowMs = 10 * 60 * 1000;

  const other = analyzeMessage({
    content: "<@!u1> 你怎么看",
    mentions: [{ member_openid: "u1", member_nickname: "张三", is_you: false }],
  });
  assert.equal(
    resolveGroupWakeReason({
      selfMentioned: other.selfMentioned,
      keywordMatched: false,
      mentionedOther: other.mentionedOther,
      lastWakeAt: t0,
      now,
      windowMs,
    }),
    "",
  );

  const self = analyzeMessage({
    content: "<@!bot9> 你怎么看",
    mentions: [{ member_openid: "bot9", member_nickname: "小助理", is_you: true }],
  });
  assert.equal(
    resolveGroupWakeReason({
      selfMentioned: self.selfMentioned,
      keywordMatched: false,
      mentionedOther: self.mentionedOther,
      lastWakeAt: t0,
      now,
      windowMs,
    }),
    "mention",
  );
});
