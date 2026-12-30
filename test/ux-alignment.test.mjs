import test from "node:test";
import assert from "node:assert/strict";
import {
  chunkMarkdownText,
  classifyOutboundFileType,
  correctImageFileName,
  detectImageExtension,
  detectLocalCommand,
  extractQuotedAttachments,
} from "../assets/matching.mjs";

test("Markdown 分块：保护代码块与表格，超长单行硬切分", () => {
  assert.deepEqual(chunkMarkdownText("hello", 100), ["hello"]);
  assert.deepEqual(chunkMarkdownText("", 100), []);

  const withCode = ["前文", "```js", "const a = 1;", "const b = 2;", "```", "后文"].join("\n");
  const codeChunks = chunkMarkdownText(withCode, 40);
  assert.ok(codeChunks.length >= 2);
  assert.ok(codeChunks.some((c) => c.includes("```js") && c.includes("const a = 1;")));

  const table = ["说明", "| A | B |", "| 1 | 2 |", "| 3 | 4 |", "结尾"].join("\n");
  const tableChunks = chunkMarkdownText(table, 25);
  assert.ok(tableChunks.every((c) => c.length <= 25));
  assert.ok(tableChunks.some((c) => c.includes("| A | B |") && c.includes("| 1 | 2 |")));

  const longLine = "x".repeat(35);
  const lineChunks = chunkMarkdownText(longLine, 10);
  assert.deepEqual(lineChunks.map((c) => c.length), [10, 10, 10, 5]);
});

test("出站文件类型：按扩展名与软限制选择 file_type", () => {
  assert.equal(classifyOutboundFileType("a.png", 100), 1);
  assert.equal(classifyOutboundFileType("a.JPEG", 100), 1);
  assert.equal(classifyOutboundFileType("a.png", 21 * 1024 * 1024), 4);
  assert.equal(classifyOutboundFileType("a.mp4", 100), 2);
  assert.equal(classifyOutboundFileType("a.mp4", 31 * 1024 * 1024), 4);
  assert.equal(classifyOutboundFileType("a.mp3", 100), 3);
  assert.equal(classifyOutboundFileType("a.pdf", 100), 4);
  assert.equal(classifyOutboundFileType("noext", 100), 4);
});

test("图片 magic bytes 识别与扩展名校正", () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const gif = Buffer.from("GIF89a000000", "latin1");
  assert.equal(detectImageExtension(png), ".png");
  assert.equal(detectImageExtension(jpg), ".jpg");
  assert.equal(detectImageExtension(gif), ".gif");
  assert.equal(detectImageExtension(Buffer.from("hello")), "");
  assert.equal(correctImageFileName("photo.png", jpg), "photo.jpg");
  assert.equal(correctImageFileName("photo.jpeg", jpg), "photo.jpeg");
  assert.equal(correctImageFileName("photo", png), "photo.png");
  assert.equal(correctImageFileName("photo.png", Buffer.from("raw")), "photo.png");
});

test("引用消息附件提取（支持嵌套）", () => {
  const d = {
    message_type: 103,
    message_scene: { ext: ["ref_msg_idx=REFIDX_1=="] },
    msg_elements: [
      { content: "引用文字", attachments: [{ url: "https://a/1.png", content_type: "image/png" }] },
      { msg_elements: [{ attachments: [{ url: "https://a/2.pdf", content_type: "file" }] }] },
    ],
  };
  const list = extractQuotedAttachments(d);
  assert.equal(list.length, 2);
  assert.equal(list[0].url, "https://a/1.png");
  assert.equal(list[1].url, "https://a/2.pdf");
  assert.deepEqual(extractQuotedAttachments({ content: "普通消息" }), []);
});

test("本地指令支持前导斜杠", () => {
  const commands = [{ trigger: "帮助,指令", action: "help", enabled: true }];
  assert.equal(detectLocalCommand("/帮助", { commands, wakeKeywords: [] })?.action, "help");
  assert.equal(detectLocalCommand("/指令", { commands, wakeKeywords: [] })?.action, "help");
  assert.equal(detectLocalCommand("/不存在", { commands, wakeKeywords: [] }), null);
});
