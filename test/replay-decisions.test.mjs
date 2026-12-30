import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveGroupDecision } from "../assets/matching.mjs";

const fixturePath = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "replay-messages.json");
const cases = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
const NOW = 1798560000000;
const WINDOW_MS = 10 * 60 * 1000;

test("真实历史消息回放：唤醒/引用/@他人/任务分流符合预期", () => {
  assert.ok(Array.isArray(cases) && cases.length >= 8, "回放用例数量不足");
  for (const c of cases) {
    const decision = resolveGroupDecision(c.event, {
      wakeKeywords: ["小嘻"],
      selfNames: ["程小嘻（鹏业）"],
      botRefs: c.botRefs || [],
      lastWakeAt: c.inWindow ? NOW - 60 * 1000 : 0,
      now: NOW,
      windowMs: WINDOW_MS,
    });
    const quoted = decision.quote.quotedBot ? "bot" : decision.quote.quotedOther ? "other" : "";
    const exp = c.expect || {};
    if ("wakeReason" in exp) assert.equal(decision.wakeReason, exp.wakeReason, `${c.name}: wakeReason`);
    if ("selfMentioned" in exp) assert.equal(decision.selfMentioned, exp.selfMentioned, `${c.name}: selfMentioned`);
    if ("keyword" in exp) assert.equal(decision.keyword, exp.keyword, `${c.name}: keyword`);
    if ("mentionedOther" in exp) assert.equal(decision.mentionedOther, exp.mentionedOther, `${c.name}: mentionedOther`);
    if ("quoted" in exp) assert.equal(quoted, exp.quoted, `${c.name}: quoted`);
    if ("statusQuery" in exp) assert.equal(decision.statusQuery, exp.statusQuery, `${c.name}: statusQuery`);
    if ("lane" in exp) assert.equal(decision.classification.lane, exp.lane, `${c.name}: lane`);
  }
});
