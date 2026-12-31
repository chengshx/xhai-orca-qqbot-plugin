import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  buildAskKeyboard,
  buttonLabel,
  decodeButtonData,
  defaultApprovalOptions,
  encodeButtonData,
  formatAskText,
  normalizeAskOptions,
  parseAskTextAnswer,
  parseInteractionEvent,
  parseOpenidList,
  validateAskClick,
} from "../assets/interaction.mjs";
import {
  BIND_STATUS,
  buildBindConnectUrl,
  createBindTask,
  decryptBindSecret,
  pollBindResult,
  renderQrSvg,
  renderQrSvgDataUrl,
} from "../assets/qr-bind.mjs";

test("按钮数据编解码与标签截断", () => {
  assert.equal(buttonLabel("允许一次"), "允许一次");
  assert.equal(buttonLabel("这是一个超过十个字的按钮标签"), "这是一个超过十个字…");
  const encoded = encodeButtonData({ t: "approval", n: "abc123", i: 0 });
  assert.deepEqual(decodeButtonData(encoded), { t: "approval", n: "abc123", i: 0 });
  assert.equal(decodeButtonData("not-json"), null);
  assert.equal(decodeButtonData(JSON.stringify({ t: "other", n: "x", i: 0 })), null);
  assert.equal(decodeButtonData(JSON.stringify({ t: "approval", n: "", i: 0 })), null);
  assert.equal(decodeButtonData(JSON.stringify({ t: "approval", n: "x", i: -1 })), null);
});

test("确认/提问选项规范化与键盘结构", () => {
  const invalid = normalizeAskOptions([]);
  assert.equal(invalid.ok, false);
  assert.equal(normalizeAskOptions("a").ok, false);
  assert.equal(normalizeAskOptions(["a", "b", "c", "d", "e", "f", "g"]).ok, false);
  assert.equal(normalizeAskOptions(["a", "a"]).ok, false);
  const normalized = normalizeAskOptions([
    { label: "方案 A", value: "a", style: 1 },
    "方案 B",
  ]);
  assert.equal(normalized.ok, true);
  assert.equal(normalized.options[0].style, 1);
  assert.equal(normalized.options[1].value, "方案 B");

  const approvalKeyboard = buildAskKeyboard("nonce1", defaultApprovalOptions(), "approval");
  assert.equal(approvalKeyboard.content.rows.length, 1);
  const buttons = approvalKeyboard.content.rows[0].buttons;
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].group_id, "approval");
  assert.equal(buttons[0].action.type, 1);
  assert.equal(buttons[0].action.permission.type, 2);
  assert.equal(buttons[0].action.click_limit, 1);
  assert.equal(buttons[0].render_data.style, 1);
  assert.deepEqual(decodeButtonData(buttons[0].action.data), { t: "approval", n: "nonce1", i: 0 });
  assert.deepEqual(decodeButtonData(buttons[1].action.data), { t: "approval", n: "nonce1", i: 1 });

  const questionKeyboard = buildAskKeyboard("nonce2", normalized.options, "question");
  assert.equal(questionKeyboard.content.rows.length, 1);
  assert.equal(decodeButtonData(questionKeyboard.content.rows[0].buttons[1].action.data).t, "question");
  const many = normalizeAskOptions(["1", "2", "3"]);
  assert.equal(buildAskKeyboard("n", many.options, "question").content.rows.length, 2);
});

test("问答文本作答解析：编号/选项名/多选/自由文本", () => {
  const options = [
    { label: "方案 A", value: "a" },
    { label: "方案 B", value: "b" },
    { label: "方案 C", value: "c" },
  ];
  assert.equal(parseAskTextAnswer(options, ""), null);
  assert.deepEqual(parseAskTextAnswer(options, "1").selected_values, ["a"]);
  assert.deepEqual(parseAskTextAnswer(options, "1,3").selected_values, ["a"]);
  assert.deepEqual(parseAskTextAnswer(options, "1,3", { multiSelect: true }).selected_values, ["a", "c"]);
  assert.deepEqual(parseAskTextAnswer(options, "1、1、3", { multiSelect: true }).selected_values, ["a", "c"]);
  assert.deepEqual(parseAskTextAnswer(options, "方案 B").selected_values, ["b"]);
  assert.deepEqual(parseAskTextAnswer(options, "c").selected_values, ["c"]);
  assert.deepEqual(parseAskTextAnswer(options, "方案 A, 方案 C", { multiSelect: true }).selected_values, ["a", "c"]);
  const custom = parseAskTextAnswer(options, "我想要方案 D");
  assert.deepEqual(custom.selected_values, []);
  assert.equal(custom.custom, "我想要方案 D");
  const free = parseAskTextAnswer([], "这是自由回答", { multiSelect: true });
  assert.equal(free.custom, "这是自由回答");
  assert.equal(normalizeAskOptions([], { allowEmpty: true }).ok, true);
  assert.equal(normalizeAskOptions([]).ok, false);
});

test("多选/自由文本提问渲染文案", () => {
  const multi = formatAskText({
    mode: "question",
    question: "选择要导出的字段",
    options: [{ label: "A" }, { label: "C" }],
    multiSelect: true,
    timeoutMs: 300000,
  });
  assert.ok(multi.includes("（可多选）"));
  assert.ok(multi.includes("1,3"));
  const free = formatAskText({ mode: "question", question: "请说明原因", options: [], timeoutMs: 60000 });
  assert.ok(free.includes("直接回复你的答案"));
  assert.ok(free.includes("1 分钟"));
  const noBtn = formatAskText({ mode: "question", question: "选一个", options: [{ label: "A" }], hasButtons: false });
  assert.ok(noBtn.includes("回复编号选择"));
});

test("确认/提问文本渲染包含关键信息", () => {
  const approvalText = formatAskText({
    mode: "approval",
    title: "删除确认",
    detail: "将删除 3 条记录",
    options: defaultApprovalOptions(),
    timeoutMs: 120000,
  });
  assert.ok(approvalText.includes("删除确认"));
  assert.ok(approvalText.includes("将删除 3 条记录"));
  assert.ok(approvalText.includes("2 分钟"));
  const questionText = formatAskText({
    mode: "question",
    title: "方式",
    question: "请选择处理方式",
    options: [{ label: "方案 A" }, { label: "方案 B" }],
    timeoutMs: 300000,
  });
  assert.ok(questionText.includes("1. 方案 A"));
  assert.ok(questionText.includes("2. 方案 B"));
  assert.ok(questionText.includes("5 分钟"));
});

test("INTERACTION_CREATE 事件解析", () => {
  const groupClick = parseInteractionEvent({
    id: "INT_1",
    type: 11,
    scene: "group",
    chat_type: 1,
    group_openid: "GROUP1",
    group_member_openid: "USER1",
    data: {
      resolved: {
        button_data: encodeButtonData({ t: "approval", n: "nonce1", i: 0 }),
        button_id: "opt0",
        message_id: "MSG1",
      },
    },
  });
  assert.equal(groupClick.kind, "button");
  assert.equal(groupClick.scene, "group");
  assert.equal(groupClick.peerId, "GROUP1");
  assert.equal(groupClick.clickerOpenid, "USER1");
  assert.equal(groupClick.decoded.n, "nonce1");

  const c2cClick = parseInteractionEvent({
    id: "INT_2",
    type: 11,
    user_openid: "P1",
    data: { resolved: { button_data: "bad" } },
  });
  assert.equal(c2cClick.scene, "c2c");
  assert.equal(c2cClick.peerId, "P1");
  assert.equal(c2cClick.clickerOpenid, "P1");
  assert.equal(c2cClick.decoded, null);

  const menu = parseInteractionEvent({ id: "INT_3", type: 12, data: { resolved: { feature_id: "auto_wake" } } });
  assert.equal(menu.kind, "menu");
  assert.equal(menu.featureId, "auto_wake");
  assert.equal(parseInteractionEvent({ type: 13 }).kind, null);
});

test("按钮点击校验：必须 nonce/会话/选项匹配且点击者是发起人或管理员", () => {
  const pending = {
    nonce: "n1",
    mode: "approval",
    chatType: "group",
    target: "GROUP1",
    requesterOpenid: "USER1",
    options: defaultApprovalOptions(),
  };
  const baseClick = {
    kind: "button",
    scene: "group",
    peerId: "GROUP1",
    clickerOpenid: "USER1",
    decoded: { t: "approval", n: "n1", i: 0 },
  };
  assert.equal(validateAskClick(baseClick, pending).ok, true);
  assert.equal(validateAskClick({ ...baseClick, clickerOpenid: "ADMIN1" }, pending, { adminOpenids: ["ADMIN1"] }).ok, true);
  assert.equal(validateAskClick({ ...baseClick, clickerOpenid: "OTHER" }, pending).ok, false);
  assert.equal(validateAskClick({ ...baseClick, clickerOpenid: "" }, pending).ok, false);
  assert.equal(validateAskClick({ ...baseClick, decoded: { t: "approval", n: "n2", i: 0 } }, pending).ok, false);
  assert.equal(validateAskClick({ ...baseClick, peerId: "GROUP2" }, pending).ok, false);
  assert.equal(validateAskClick({ ...baseClick, scene: "c2c" }, pending).ok, false);
  assert.equal(validateAskClick({ ...baseClick, decoded: { t: "approval", n: "n1", i: 5 } }, pending).ok, false);
  assert.equal(validateAskClick({ ...baseClick, decoded: { t: "question", n: "n1", i: 0 } }, pending).ok, false);
  assert.equal(validateAskClick(baseClick, null).ok, false);
  assert.equal(validateAskClick(baseClick, { ...pending, requesterOpenid: "" }).ok, false);
  assert.deepEqual(parseOpenidList("a, b\nc；d"), ["a", "b", "c", "d"]);
});

test("扫码凭据 AES-256-GCM 解密", () => {
  const key = crypto.randomBytes(32);
  const keyBase64 = key.toString("base64");
  const iv = crypto.randomBytes(12);
  const plain = JSON.stringify({ secret: "app-secret-值" });
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const packed = Buffer.concat([iv, encrypted, tag]).toString("base64");
  assert.equal(decryptBindSecret(packed, keyBase64), plain);
  assert.throws(() => decryptBindSecret(packed, crypto.randomBytes(32).toString("base64")));
  assert.throws(() => decryptBindSecret(packed, "short"));
  assert.throws(() => decryptBindSecret("AAA=", keyBase64));
});

test("扫码绑定协议：创建任务、轮询与二维码渲染", async () => {
  const url = buildBindConnectUrl("task/1", "xhai-orca-qqbot");
  assert.ok(url.startsWith("https://q.qq.com/qqbot/openclaw/connect.html?"));
  assert.ok(url.includes("task_id=task%2F1"));
  assert.ok(url.includes("source=xhai-orca-qqbot"));
  assert.ok(url.includes("_wv=2"));

  const calls = [];
  const fakeFetch = async (target, init) => {
    calls.push({ target, body: JSON.parse(init.body) });
    if (target.endsWith("/lite/create_bind_task")) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ retcode: 0, data: { task_id: "T1" } }) };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          retcode: 0,
          data: { status: BIND_STATUS.COMPLETED, bot_appid: "APP1", bot_encrypt_secret: "ENC", user_openid: "U1" },
        }),
    };
  };
  const task = await createBindTask({ fetchImpl: fakeFetch, key: "KEYSECRET" });
  assert.deepEqual(task, { taskId: "T1", key: "KEYSECRET" });
  const polled = await pollBindResult("T1", { fetchImpl: fakeFetch });
  assert.deepEqual(polled, { status: BIND_STATUS.COMPLETED, appId: "APP1", encryptedSecret: "ENC", userOpenid: "U1" });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.key, "KEYSECRET");
  assert.equal(calls[1].body.task_id, "T1");

  const failFetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ retcode: 1001, msg: "bad" }) });
  await assert.rejects(() => createBindTask({ fetchImpl: failFetch }), /bad/);
  const missingFetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ retcode: 0, data: {} }) });
  await assert.rejects(() => createBindTask({ fetchImpl: missingFetch }), /task_id/);

  const svg = renderQrSvg("https://q.qq.com/test", { size: 200 });
  assert.ok(svg.startsWith("<svg"));
  assert.ok(svg.includes("<path"));
  const dataUrl = renderQrSvgDataUrl("https://q.qq.com/test");
  assert.ok(dataUrl.startsWith("data:image/svg+xml;base64,"));
  assert.ok(Buffer.from(dataUrl.split(",")[1], "base64").toString("utf8").includes("<svg"));
});
