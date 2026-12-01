import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "./app.js";
import { createLogger } from "./logger.js";
import { FEEDBACK_LIMITS, FeedbackGate, type FeedbackMessage } from "./routes/feedback.js";

const quiet = () => createLogger(() => {});

function valid(extra: Record<string, unknown> = {}) {
  return {
    kind: "bug",
    message: "The Secret Santa draw shows nothing after I press the button.",
    email: "reader@example.com",
    page: "/ru/utility/random-name-picker/",
    lang: "ru",
    ua: "Mozilla/5.0 Test",
    elapsed: 12_000,
    website: "",
    ...extra,
  };
}

async function setup(opts: { fail?: boolean; gate?: FeedbackGate; mailer?: null } = {}) {
  const sent: FeedbackMessage[] = [];
  const sendFeedback =
    opts.mailer === null
      ? null
      : async (m: FeedbackMessage) => {
          if (opts.fail) throw new Error("telegram down");
          sent.push(m);
        };
  const app = await buildApp({ logger: quiet(), sendFeedback, feedbackGate: opts.gate });
  let n = 0;
  // A new address per request unless one is given: the per-minute route limit
  // (5 per address) is not what these tests are about.
  const post = (body: unknown, ip = `198.51.100.${++n}`) =>
    app.inject({
      method: "POST",
      url: "/api/feedback",
      payload: body as object,
      headers: { "x-real-ip": ip },
    });
  return { app, sent, post };
}

test("a valid message is sent with page, language, browser and reply-to", async () => {
  const { app, sent, post } = await setup();
  const r = await post(valid());
  await app.close();
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json(), { ok: true });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, "belun.app feedback: bug, /ru/utility/random-name-picker/");
  assert.equal(sent[0].replyTo, "reader@example.com");
  assert.match(
    sent[0].text,
    /^Kind: bug\nPage: https:\/\/belun\.app\/ru\/utility\/random-name-picker\/\n/,
  );
  assert.match(
    sent[0].text,
    /Language: ru\nBrowser: Mozilla\/5\.0 Test\nReply to: reader@example\.com/,
  );
  assert.match(sent[0].text, /The Secret Santa draw shows nothing/);
});

test("traps: honeypot and a form sent too fast are dropped silently", async () => {
  const { app, sent, post } = await setup();
  const a = await post(valid({ website: "http://spam.example" }));
  const b = await post(valid({ elapsed: FEEDBACK_LIMITS.MIN_FILL_MS - 1 }));
  const c = await post(valid({ elapsed: "9999" }));
  await app.close();
  for (const r of [a, b, c]) assert.deepEqual(r.json(), { ok: true });
  assert.equal(sent.length, 0);
});

test("validation: message length, links, email; unknown kind and page are neutralised", async () => {
  const { app, sent, post } = await setup();
  const short = await post(valid({ message: "too short" }));
  const long = await post(valid({ message: "x".repeat(FEEDBACK_LIMITS.MESSAGE_MAX + 1) }));
  const links = await post(
    valid({ message: "see http://a.example http://b.example www.c.example now" }),
  );
  const email = await post(valid({ email: "not an email" }));
  const header = await post(valid({ email: "a@b.com\r\nBcc: x@y.com" }));
  const odd = await post(
    valid({
      kind: "<script>",
      page: "/x?<b>\r\nBcc: evil@example.com",
      ua: "UA\r\nBcc: x",
      email: "",
    }),
  );
  await app.close();
  assert.equal(short.statusCode, 400);
  assert.equal(long.statusCode, 400);
  assert.equal(links.json().error, "too-many-links");
  assert.equal(email.json().error, "email");
  assert.equal(header.statusCode, 400);
  assert.equal(odd.statusCode, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, "belun.app feedback: other, (unknown)");
  assert.equal(sent[0].replyTo, undefined);
  assert.ok(!sent[0].text.includes("\r"), "no CR in the message");
  assert.match(sent[0].text, /Browser: UA {2}Bcc: x\n/);
});

test("the same message twice within an hour is sent once", async () => {
  const { app, sent, post } = await setup();
  await post(valid());
  const again = await post(
    valid({ message: "  THE SECRET SANTA DRAW SHOWS NOTHING AFTER I PRESS THE BUTTON.  " }),
  );
  await app.close();
  assert.deepEqual(again.json(), { ok: true });
  assert.equal(sent.length, 1);
});

test("daily limits: per address, then for everyone; a new day resets both", () => {
  let now = 1_000_000;
  const gate = new FeedbackGate(() => now);
  const msg = (i: number) => `Message number ${i} about a broken tool.`;
  for (let i = 0; i < FEEDBACK_LIMITS.PER_IP_PER_DAY; i++) {
    assert.equal(gate.admit("203.0.113.1", msg(i)), "ok");
  }
  assert.equal(gate.admit("203.0.113.1", msg(99)), "ip-limit");
  let i = 100;
  for (let k = FEEDBACK_LIMITS.PER_IP_PER_DAY; k < FEEDBACK_LIMITS.PER_DAY_TOTAL; k++, i++) {
    assert.equal(gate.admit(`203.0.113.${(i % 200) + 2}`, msg(i)), "ok");
  }
  assert.equal(gate.admit("192.0.2.50", msg(i)), "day-limit");
  now += 24 * 60 * 60 * 1000;
  assert.equal(gate.admit("203.0.113.1", msg(i + 1)), "ok");
});

test("the route answers 429 and 503 for the daily limits", async () => {
  const gate = new FeedbackGate();
  const { app, post } = await setup({ gate });
  for (let i = 0; i < FEEDBACK_LIMITS.PER_IP_PER_DAY; i++)
    gate.admit("203.0.113.9", `filler message ${i}`);
  const perIp = await post(valid(), "203.0.113.9");
  for (let i = 0; i < FEEDBACK_LIMITS.PER_DAY_TOTAL; i++)
    gate.admit(`192.0.2.${i}`, `other filler ${i}`);
  const day = await post(valid({ message: "A different message about the wheel." }));
  await app.close();
  assert.equal(perIp.statusCode, 429);
  assert.equal(day.statusCode, 503);
  assert.equal(day.json().error, "day-limit");
});

test("the route limit: a sixth request in a minute from one address is refused", async () => {
  const { app, post } = await setup();
  const codes: number[] = [];
  for (let i = 0; i < 6; i++) {
    codes.push(
      (await post(valid({ message: `Rapid message number ${i} here.` }), "203.0.113.200"))
        .statusCode,
    );
  }
  await app.close();
  assert.deepEqual(codes, [200, 200, 200, 200, 200, 429]);
});

test("delivery not configured: 503, nothing pretends to be sent", async () => {
  const { app, post } = await setup({ mailer: null });
  const r = await post(valid());
  await app.close();
  assert.equal(r.statusCode, 503);
  assert.equal(r.json().error, "not-configured");
});

test("a failed send answers 502 and does not use up the budget or block a retry", async () => {
  const gate = new FeedbackGate();
  const failing = await setup({ fail: true, gate });
  const r = await failing.post(valid());
  await failing.app.close();
  assert.equal(r.statusCode, 502);
  const ok = await setup({ gate });
  const retry = await ok.post(valid());
  await ok.app.close();
  assert.equal(retry.statusCode, 200);
  assert.equal(ok.sent.length, 1);
});

test("the message text never reaches the log, even when the send fails", async () => {
  const lines: string[] = [];
  const app = await buildApp({
    logger: createLogger((line) => lines.push(line)),
    sendFeedback: async () => {
      throw new Error("secret-feedback-text telegram refused");
    },
  });
  await app.inject({
    method: "POST",
    url: "/api/feedback",
    payload: valid({
      message: "secret-feedback-text in the message body",
      email: "secret@example.com",
    }),
  });
  await app.close();
  const all = lines.join("\n");
  assert.ok(lines.length > 0, "the failure is logged");
  assert.ok(!all.includes("secret-feedback-text in the message"), "message not logged");
  assert.ok(!all.includes("secret@example.com"), "email not logged");
});

test("an address on a non-Latin top-level domain is accepted", async () => {
  const { app, sent, post } = await setup();
  const r = await post(
    valid({ email: "почта@пример.рф", message: "Message with a Cyrillic reply address." }),
  );
  const p = await post(
    valid({ email: "a@xn--e1afmkfd.xn--p1ai", message: "Message with a punycode reply address." }),
  );
  await app.close();
  assert.equal(r.statusCode, 200);
  assert.equal(p.statusCode, 200);
  assert.equal(sent[0].replyTo, "почта@пример.рф");
});

test("GET / says whether feedback delivery is configured", async () => {
  const on = await buildApp({ logger: quiet(), sendFeedback: async () => {} });
  const off = await buildApp({ logger: quiet(), sendFeedback: null });
  const a = (await on.inject({ method: "GET", url: "/" })).json();
  const b = (await off.inject({ method: "GET", url: "/" })).json();
  await on.close();
  await off.close();
  assert.equal(a.feedback, true);
  assert.equal(b.feedback, false);
});

test("Telegram sender: plain text to the configured chat; null without settings", async () => {
  const { telegramFromEnv } = await import("./telegram.js");
  assert.equal(telegramFromEnv({}), null);
  assert.equal(telegramFromEnv({ TG_TOKEN: "t" }), null);
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const send = telegramFromEnv({ TG_TOKEN: "123:abc", TG_CHAT_ID: "42" }, fake);
  assert.ok(send);
  await send({ subject: "belun.app feedback: bug, /x/", text: "Kind: bug\n\n<b>hi</b> *there*" });
  assert.equal(calls[0].url, "https://api.telegram.org/bot123:abc/sendMessage");
  assert.equal(calls[0].body.chat_id, "42");
  assert.equal(calls[0].body.parse_mode, undefined);
  assert.equal(
    calls[0].body.text,
    "belun.app feedback: bug, /x/\n\nKind: bug\n\n<b>hi</b> *there*",
  );
});

test("Telegram sender: a refusal throws without the token in the error", async () => {
  const { telegramFromEnv } = await import("./telegram.js");
  const fake = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
  const send = telegramFromEnv({ TG_TOKEN: "999:secret-token", TG_CHAT_ID: "42" }, fake);
  await assert.rejects(
    send?.({ subject: "s", text: "t" }) ?? Promise.resolve(),
    (err: Error & { code?: string }) => {
      assert.equal(err.code, "HTTP_401");
      assert.ok(!String(err.message).includes("secret-token"));
      assert.ok(!String(err.stack).includes("secret-token"));
      return true;
    },
  );
});
