import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "./app.js";
import { createLogger } from "./logger.js";
import {
  GRAMMAR_MAX_RUN,
  type GrammarIssue,
  LONG_SENTENCE_WORDS,
  findLongRun,
  longSentenceIssues,
} from "./routes/grammar.js";

const post = (text: string) => ({
  method: "POST" as const,
  url: "/api/grammar-check",
  headers: { "content-type": "application/json" },
  payload: JSON.stringify({ text }),
});

function fakeApp(check: (text: string) => Promise<GrammarIssue[]>) {
  const calls: string[] = [];
  let failures = 0;
  const app = buildApp({
    logger: createLogger(() => {}),
    sendFeedback: null,
    grammar: {
      check: async (text) => {
        calls.push(text);
        return check(text);
      },
      onCheckFailure: () => {
        failures++;
      },
    },
  });
  return { app, calls, failures: () => failures };
}

test("findLongRun counts letters, digits and apostrophes in code points", () => {
  assert.equal(findLongRun("Pneumonoultramicroscopicsilicovolcanoconiosis is long."), null);
  assert.equal(findLongRun(`x ${"a".repeat(GRAMMAR_MAX_RUN)} y`), null);
  assert.deepEqual(findLongRun(`x ${"a".repeat(GRAMMAR_MAX_RUN + 1)} y`), {
    length: GRAMMAR_MAX_RUN + 1,
  });
  // Apostrophes join a word for Harper ("don't"); hyphens, dots and slashes split it.
  assert.ok(findLongRun("ab'".repeat(150)));
  assert.equal(findLongRun("abcd-".repeat(200)), null);
  assert.equal(findLongRun("https://example.com/a/b/c?d=e".repeat(100)), null);
  // Counted in code points: 150 decomposed "é" are 300, at the limit.
  assert.equal(findLongRun("e\u0301".repeat(150)), null);
});

test("a text with an unbroken run is refused before Harper sees it", async () => {
  const { app, calls } = fakeApp(async () => []);
  const ready = await app;
  const token = `Token: ${"q7".repeat(400)} end.`;
  const r = await ready.inject(post(token));
  assert.equal(r.statusCode, 400);
  assert.equal(r.json().code, "long-run");
  assert.equal(r.json().maxRun, GRAMMAR_MAX_RUN);
  assert.deepEqual(calls, []);
  const ok = await ready.inject(post("See you tomorow."));
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(calls, ["See you tomorow."]);
  await ready.close();
});

test("after the checker fails, the route answers 500 and asks for a restart once", async () => {
  const { app, calls, failures } = fakeApp(async (text) => {
    if (text.startsWith("boom")) throw new Error("unreachable");
    return [];
  });
  const ready = await app;
  const r = await ready.inject(post("boom"));
  assert.equal(r.statusCode, 500);
  assert.equal(failures(), 1);
  // Until the process is replaced, nothing more goes to the broken instance.
  const later = await ready.inject(post("See you tomorow."));
  assert.equal(later.statusCode, 503);
  assert.deepEqual(calls, ["boom"]);
  assert.equal(failures(), 1);
  await ready.close();
});

const LINES =
  "Hello team\nI has a update about the project\nWe has finished the the first part\nThere is a issue with a old server\nShe should of called the client\nI didn't saw the report\nPlease send it tomorow\nBest regards\nSergey";

test("grammar: a message written line by line has no length remark (each line is a sentence)", () => {
  assert.deepEqual(longSentenceIssues(LINES), []);
  const list = Array.from(
    { length: 9 },
    (_, i) => `- item ${i} has a update for the the team`,
  ).join("\n");
  assert.deepEqual(longSentenceIssues(list), []);
});

test("grammar: one sentence over the bound gets one style remark over exactly that sentence", () => {
  const long = `${Array.from({ length: 45 }, (_, i) => `w${i}`).join(" ")}.`;
  const text = `Short one. ${long} Another short one.`;
  const issues = longSentenceIssues(text);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].message, "This sentence is 45 words long.");
  assert.equal(issues[0].category, "style");
  assert.equal(issues[0].suggestion, "");
  assert.equal(text.slice(issues[0].offset, issues[0].offset + issues[0].length), long);
});

test("grammar: the bound is the same as Harper's (over 40 words)", () => {
  const words = (n: number) => `${Array.from({ length: n }, () => "word").join(" ")}.`;
  assert.equal(longSentenceIssues(words(LONG_SENTENCE_WORDS)).length, 0);
  assert.equal(longSentenceIssues(words(LONG_SENTENCE_WORDS + 1)).length, 1);
  assert.equal(longSentenceIssues(`${words(41)}\n${words(41)}`).length, 2);
  assert.deepEqual(longSentenceIssues(""), []);
  assert.deepEqual(longSentenceIssues("\n\n  \n"), []);
});
