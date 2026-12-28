import test from "node:test";
import assert from "node:assert/strict";
import {
  createInitialRuntimeConfig,
  parsePromptConfig,
  runtimeCfgFromPrompt,
} from "../assets/runtime-config.mjs";

function promptBlock(lines) {
  return `你收到一条 QQ 消息。\n\n[qqbot-config]\n${lines.join("\n")}\n[/qqbot-config]`;
}

test("桥接初始运行时配置 fail closed：不使用硬编码默认唤醒词", () => {
  const init = createInitialRuntimeConfig();
  assert.deepEqual(init.wakeKeywords, []);
  assert.equal(init.wakeWindowMinutes, 0);
  assert.equal(init.allowedChatKeys, null);
  assert.ok(Array.isArray(init.commands));
});

test("prompt 缺 wakeKeywords 字段时不回退硬编码默认，沿用已加载配置或空", () => {
  const p = promptBlock(["wakeWindowMinutes=5", "phrasesBase64="]);
  const fromPrevious = runtimeCfgFromPrompt(p, { wakeKeywords: ["上次唤醒词"], wakeWindowMinutes: 10 });
  assert.deepEqual(fromPrevious.wakeKeywords, ["上次唤醒词"]);
  assert.equal(fromPrevious.wakeWindowMinutes, 5);

  const noPrevious = runtimeCfgFromPrompt(p, {});
  assert.deepEqual(noPrevious.wakeKeywords, []);
  assert.equal(noPrevious.wakeWindowMinutes, 5);

  // 初始配置（窗口 0）下缺 wakeWindowMinutes 时保持 0，不凭空打开续聊
  const pNoWindow = promptBlock(["wakeKeywords=小助理"]);
  const initial = createInitialRuntimeConfig();
  const cfg = runtimeCfgFromPrompt(pNoWindow, {
    wakeKeywords: initial.wakeKeywords,
    wakeWindowMinutes: initial.wakeWindowMinutes,
  });
  assert.deepEqual(cfg.wakeKeywords, ["小助理"]);
  assert.equal(cfg.wakeWindowMinutes, 0);
});

test("prompt 显式空 wakeKeywords 得空列表；支持中文逗号/顿号分隔并去重", () => {
  const empty = runtimeCfgFromPrompt(promptBlock(["wakeKeywords=", "wakeWindowMinutes=0"]), {
    wakeKeywords: ["旧词"],
  });
  assert.deepEqual(empty.wakeKeywords, []);

  const cfg = runtimeCfgFromPrompt(
    promptBlock(["wakeKeywords=小助理，程少的小助理、小助理", "wakeWindowMinutes=10"]),
    {},
  );
  assert.deepEqual(cfg.wakeKeywords, ["小助理", "程少的小助理"]);
  assert.equal(cfg.wakeWindowMinutes, 10);
});

test("prompt 没有 [qqbot-config] 块返回 null，调用方沿用当前配置", () => {
  assert.equal(parsePromptConfig("普通提示词"), null);
  assert.equal(runtimeCfgFromPrompt("普通提示词", {}), null);
  assert.equal(runtimeCfgFromPrompt("", {}), null);
});

test("prompt 可解析 commandsBase64 / phrasesBase64", () => {
  const commands = [{ trigger: "帮助,指令", action: "help", replies: [], description: "查看帮助", enabled: true }];
  const phrases = { help_title: ["📖 自定义标题"] };
  const p = promptBlock([
    "wakeKeywords=小助理",
    "wakeWindowMinutes=10",
    `commandsBase64=${Buffer.from(JSON.stringify(commands), "utf8").toString("base64")}`,
    `phrasesBase64=${Buffer.from(JSON.stringify(phrases), "utf8").toString("base64")}`,
  ]);
  const cfg = runtimeCfgFromPrompt(p, {});
  assert.equal(cfg.commands.length, 1);
  assert.equal(cfg.commands[0].trigger, "帮助,指令");
  assert.deepEqual(cfg.phrases, phrases);
});
