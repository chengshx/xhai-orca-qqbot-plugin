import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzeMessage,
  classifyMessage,
  detectLocalCommand,
  detectQuoteTarget,
  extractQuotedContent,
  isDuplicateTaskRequest,
  isLiteralMentionOther,
  isRealGroupWakeReason,
  isStatusQuery,
  isWithinWakeWindow,
  matchWakeKeyword,
  normalizeCommandText,
  normalizeText,
  parseMessageScene,
  parseWakeKeywordList,
  resolveGroupWakeReason,
  selectRelevantContext,
  stripWakeKeywords,
  taskDedupKey,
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

test("中文唤醒词无空格：小嘻帮我查一下 可命中，名词后缀仍不误唤醒", () => {
  const kw = ["小嘻"];
  assert.equal(matchWakeKeyword("小嘻帮我查一下", kw), "小嘻");
  assert.equal(matchWakeKeyword("小嘻何翠兰账号的密码", kw), "小嘻");
  assert.equal(matchWakeKeyword("小嘻，帮我查一下", kw), "小嘻");
  assert.equal(matchWakeKeyword("小嘻说的", kw), null);
  assert.equal(matchWakeKeyword("小嘻的猫", kw), null);
  assert.equal(stripWakeKeywords("小嘻帮我查一下", kw), "帮我查一下");
  assert.equal(normalizeCommandText("小嘻，帮我查一下", kw), "帮我查一下");
  assert.equal(matchWakeKeyword("我的小助理朋友", DEFAULT_KEYWORDS), null);
  assert.equal(matchWakeKeyword("小助理员", DEFAULT_KEYWORDS), null);
  assert.equal(matchWakeKeyword("小助理的猫", DEFAULT_KEYWORDS), null);
  assert.equal(matchWakeKeyword("小助理 帮我查一下", DEFAULT_KEYWORDS), "小助理");
});

test("任务去重：相同请求与催促后缀算重复，新增信息不算重复", () => {
  const kw = ["小嘻"];
  assert.equal(
    taskDedupKey("小嘻 帮我查一下这个业务单的经办人012612290000250", kw),
    taskDedupKey("帮我查一下这个业务单的经办人012612290000250。", kw),
  );
  const a = taskDedupKey("给我一个测试环境没有 名下没有 投票的openid", kw);
  const b = taskDedupKey("给我一个测试环境没有  名下没有 投票的openid 你弄一下这个。", kw);
  assert.equal(isDuplicateTaskRequest(a, b), true);
  const c = taskDedupKey("给我一个测试环境没有 名下没有 投票的openid 还要一个有房产的", kw);
  assert.equal(isDuplicateTaskRequest(a, c), false);
  assert.equal(
    isDuplicateTaskRequest(taskDedupKey("帮我查一下", kw), taskDedupKey("帮我查一下谢谢", kw)),
    false,
  );
  assert.equal(
    isDuplicateTaskRequest(taskDedupKey("[附件: C059AB75C1B1D130928FD17EBB479F99.png]"), taskDedupKey("[附件: C059AB75C1B1D130928FD17EBB479F99.png]")),
    true,
  );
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

test("@机器人 正常唤醒（is_you / <@!id>）", () => {
  const variants = [
    { content: "<@!bot9> 帮我查一下", mentions: [{ member_openid: "bot9", member_nickname: "小助理", is_you: true }] },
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

test("群里 @ 其他机器人（bot:true 但 is_you:false）不唤醒、不触发指令、不算续聊", () => {
  const analysis = analyzeMessage({
    content: "<@!bot2> 帮我查一下这个业务单",
    mentions: [
      {
        member_openid: "bot2",
        member_nickname: "程少的私人助理",
        bot: true,
        is_you: false,
        scope: "single",
      },
    ],
  });
  assert.equal(analysis.selfMentioned, false);
  assert.equal(analysis.mentionedOther, true);
  assert.equal(analysis.otherMentions.length, 1);
  assert.equal(analysis.matchText, "帮我查一下这个业务单");
  assert.equal(analysis.displayContent, "@程少的私人助理 帮我查一下这个业务单");
  assert.equal(matchWakeKeyword(analysis.matchText, ["小嘻"]), null);
  assert.equal(
    resolveGroupWakeReason({
      selfMentioned: analysis.selfMentioned,
      keywordMatched: false,
      mentionedOther: analysis.mentionedOther,
      lastWakeAt: 1000,
      now: 2000,
      windowMs: 600000,
    }),
    "",
  );

  const otherBotHelp = analyzeMessage({
    content: "<@!bot2> 帮助",
    mentions: [{ member_openid: "bot2", member_nickname: "程少的私人助理", bot: true, is_you: false }],
  });
  assert.equal(
    detectLocalCommand(otherBotHelp, {
      commands: DEFAULT_COMMANDS,
      wakeKeywords: ["小嘻"],
      requireWake: true,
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
    mentions: [{ member_openid: "bot9", member_nickname: "小助理", bot: true, is_you: true }],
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

test("引用消息识别：ref_msg_idx 命中机器人消息才算引用机器人", () => {
  const quoted = {
    content: "这个怎么处理？",
    message_type: 103,
    message_scene: {
      source: "default",
      ext: ["msg_idx=REFIDX_self==", "ref_msg_idx=REFIDX_bot==", "auth_token=abc"],
    },
  };
  assert.deepEqual(parseMessageScene(quoted), {
    msgIdx: "REFIDX_self==",
    refMsgIdx: "REFIDX_bot==",
    authToken: "abc",
  });
  const botQuote = detectQuoteTarget(quoted, ["REFIDX_bot=="]);
  assert.equal(botQuote.quoted, true);
  assert.equal(botQuote.quotedBot, true);
  assert.equal(botQuote.quotedOther, false);
  const otherQuote = detectQuoteTarget(quoted, ["REFIDX_someone=="]);
  assert.equal(otherQuote.quotedBot, false);
  assert.equal(otherQuote.quotedOther, true);
  const noQuote = detectQuoteTarget({ content: "你好", message_scene: { ext: ["msg_idx=REFIDX_a=="] } }, ["REFIDX_bot=="]);
  assert.equal(noQuote.quoted, false);
  assert.equal(noQuote.quotedBot, false);
  assert.equal(noQuote.quotedOther, false);
  // message_type=103 但没有 ref_msg_idx 时，回退用 msg_elements[].msg_idx
  const fallback = {
    message_type: 103,
    msg_elements: [{ msg_idx: "REFIDX_ref==", content: "被引用内容" }],
    message_scene: { ext: ["msg_idx=REFIDX_self=="] },
  };
  assert.equal(parseMessageScene(fallback).refMsgIdx, "REFIDX_ref==");
  assert.equal(detectQuoteTarget(fallback, ["REFIDX_ref=="]).quotedBot, true);
});

test("引用消息原文提取：支持 text/嵌套/附件并截断", () => {
  const d = {
    message_type: 103,
    content: "这个怎么处理？",
    msg_elements: [{ msg_idx: "REFIDX_a==", message_type: 103, content: "每天坚持阅读半小时" }],
    message_scene: { ext: ["ref_msg_idx=REFIDX_a==", "msg_idx=REFIDX_b=="] },
  };
  assert.equal(extractQuotedContent(d), "每天坚持阅读半小时");
  const noQuote = { content: "普通消息", message_scene: { ext: ["msg_idx=REFIDX_b=="] } };
  assert.equal(extractQuotedContent(noQuote), "");
  const nested = {
    message_type: 103,
    message_scene: { ext: ["ref_msg_idx=REFIDX_x=="] },
    msg_elements: [
      { content: "外层引用" },
      { msg_elements: [{ content: "嵌套引用" }], attachments: [{ filename: "a.pdf" }] },
    ],
  };
  assert.equal(extractQuotedContent(nested), "外层引用\n嵌套引用\n[附件: a.pdf]");
  const long = {
    message_type: 103,
    message_scene: { ext: ["ref_msg_idx=REFIDX_x=="] },
    msg_elements: [{ content: "一二三四五六七八九十".repeat(5) }],
  };
  assert.equal(extractQuotedContent(long, { maxLength: 20 }), `${"一二三四五六七八九十".repeat(2)}…`);
});

test("纯文本 @群友 不触发续聊；@机器人/@唤醒词 不误判", () => {
  const opts = { selfNames: ["程小嘻（鹏业）"], wakeKeywords: ["小嘻"] };
  assert.equal(isLiteralMentionOther("@倾心丶 什么情况下 配了权限 不给菜单啊", opts), true);
  assert.equal(isLiteralMentionOther("@张三 帮我看看", opts), true);
  assert.equal(isLiteralMentionOther("@程小嘻（鹏业） 帮我看看", opts), false);
  assert.equal(isLiteralMentionOther("@小嘻 帮我看看", opts), false);
  assert.equal(isLiteralMentionOther("帮我看看 @张三", opts), false);
  assert.equal(isLiteralMentionOther("普通消息", opts), false);
});

test("消息分类：续聊一律走 chat 通道，不进任务队列/不回执", () => {
  const opts = { wakeKeywords: ["小嘻"], wakeReason: "followup" };
  for (const text of [
    "你这个都没有对应的sql你指望它快？",
    "帮我查一下这个业务单的经办人012612290000250",
    "能不能快一点。",
    "[附件: C059AB75C1B1D130928FD17EBB479F99.png]",
  ]) {
    const result = classifyMessage(text, opts);
    assert.equal(result.lane, "chat", text);
    assert.equal(result.reason, "followup", text);
  }
});

test("消息分类：@/关键词唤醒仍区分 task/chat，催促/长闲聊不算任务", () => {
  const kw = ["小嘻"];
  assert.equal(classifyMessage("小嘻 帮我查一下这个业务单", { wakeKeywords: kw, wakeReason: "keyword" }).lane, "task");
  assert.equal(classifyMessage("能不能快一点。", { wakeKeywords: kw, wakeReason: "mention" }).lane, "chat");
  assert.equal(classifyMessage("小嘻 能不能快一点", { wakeKeywords: kw, wakeReason: "keyword" }).lane, "chat");
  assert.equal(classifyMessage("小嘻 你好", { wakeKeywords: kw, wakeReason: "keyword" }).lane, "chat");
  assert.equal(classifyMessage("小嘻 帮我 看看这个", { wakeKeywords: kw, wakeReason: "keyword" }).lane, "task");
  // 去掉长度阈值和弱问答词：长闲聊/普通提问默认 chat
  assert.equal(
    classifyMessage("小嘻 你今天怎么这么慢我都等了好久了前面还有人在排队吗", { wakeKeywords: kw, wakeReason: "keyword" }).lane,
    "chat",
  );
  assert.equal(classifyMessage("小嘻 这个是什么", { wakeKeywords: kw, wakeReason: "keyword" }).lane, "chat");
  assert.equal(classifyMessage("小嘻 为什么会这样", { wakeKeywords: kw, wakeReason: "keyword" }).lane, "chat");
  assert.equal(classifyMessage("小嘻 请问怎么部署", { wakeKeywords: kw, wakeReason: "keyword" }).lane, "chat");
  assert.equal(classifyMessage("小嘻 帮我分析一下这个报错", { wakeKeywords: kw, wakeReason: "keyword" }).lane, "task");
});

test("催促/进度类消息识别", () => {
  const kw = ["小嘻"];
  for (const text of [
    "能不能快一点。",
    "快一点",
    "好了吗",
    "弄好了没",
    "还要多久",
    "多久能好",
    "进度怎么样",
    "到哪一步了",
    "在干嘛",
    "小嘻 好了没",
  ]) {
    assert.equal(isStatusQuery(text, kw), true, text);
  }
  for (const text of ["帮我查一下", "能不能帮我查一下", "你好", "小嘻 帮我整理一下进度报告", "进度报告发我"]) {
    assert.equal(isStatusQuery(text, kw), false, text);
  }
});

test("上下文裁剪：保留当前发言人、机器人回复和少量他人背景", () => {
  const ctx = [
    { role: "user", name: "张三", text: "闲聊1", ts: 1 },
    { role: "user", name: "李四", text: "问题", ts: 2, msgId: "m2" },
    { role: "assistant", text: "回复", ts: 3 },
    { role: "user", name: "李四", text: "追问", ts: 4, msgId: "m4" },
    { role: "user", name: "王五", text: "闲聊2", ts: 5 },
    { role: "user", name: "王五", text: "闲聊3", ts: 6 },
    { role: "assistant", text: "回复2", ts: 7 },
  ];
  const picked = selectRelevantContext(ctx, { speaker: "李四", limit: 10, maxOther: 2 });
  assert.deepEqual(
    picked.map((m) => m.text),
    ["问题", "回复", "追问", "闲聊2", "闲聊3", "回复2"],
  );
  const excluded = selectRelevantContext(ctx, { speaker: "李四", limit: 10, maxOther: 0, excludeMsgId: "m4" });
  assert.deepEqual(
    excluded.map((m) => m.text),
    ["问题", "回复", "回复2"],
  );
  const before = selectRelevantContext(ctx, { speaker: "李四", limit: 10, maxOther: 0, maxUserTs: 3 });
  assert.deepEqual(
    before.map((m) => m.text),
    ["问题", "回复"],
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
