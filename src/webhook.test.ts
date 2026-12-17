import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "./app.js";
import { createLogger } from "./logger.js";
import { WEBHOOK_LIMITS, encodeBody, utf8CutPoint } from "./routes/webhook.js";

async function withBin() {
  const app = await buildApp({ logger: createLogger(() => {}), sendFeedback: null });
  const created = await app.inject({ method: "GET", url: "/api/webhook/new" });
  const { id } = created.json() as { id: string };
  const read = async (since = 0) =>
    (await app.inject({ method: "GET", url: `/api/webhook/${id}?since=${since}` })).json();
  return { app, id, created: created.json(), read };
}

test("webhook: a 9.8 KB JSON body is stored whole (review M1)", async () => {
  const { app, id, created, read } = await withBin();
  assert.equal(created.maxBodyBytes, WEBHOOK_LIMITS.MAX_BODY_BYTES);
  const payload = JSON.stringify({ repository: { description: "x".repeat(10_000) } });
  const r = await app.inject({
    method: "POST",
    url: `/hook/${id}`,
    headers: { "content-type": "application/json" },
    payload,
  });
  assert.equal(r.statusCode, 200);
  const bin = await read();
  await app.close();
  assert.equal(bin.requests[0].truncated, false);
  assert.equal(bin.requests[0].body, payload);
  assert.equal(bin.requests[0].bodyEncoding, "utf8");
});

test("webhook: a body over the stored limit is cut on a character boundary", async () => {
  const { app, id, read } = await withBin();
  // 3-byte characters do not divide 256 KB, so a byte cut would split one.
  const payload = "ж".repeat(10) + "€".repeat(WEBHOOK_LIMITS.MAX_BODY_BYTES / 3 + 10);
  await app.inject({
    method: "POST",
    url: `/hook/${id}`,
    headers: { "content-type": "text/plain" },
    payload,
  });
  const bin = await read();
  await app.close();
  const got = bin.requests[0];
  assert.equal(got.truncated, true);
  assert.equal(got.bodyEncoding, "utf8");
  assert.equal(got.bodyBytes, Buffer.byteLength(payload));
  assert.ok(Buffer.byteLength(got.body) <= WEBHOOK_LIMITS.MAX_BODY_BYTES);
  assert.ok(payload.startsWith(got.body));
});

test("webhook: bytes that are not UTF-8 are kept exactly, as base64", async () => {
  const bytes = Buffer.from([0xff, 0x00, 0xc3, 0x28, 0x41]);
  assert.deepEqual(encodeBody(bytes), { body: bytes.toString("base64"), bodyEncoding: "base64" });
  assert.deepEqual(encodeBody(Buffer.from("\ufeffhi")), { body: "\ufeffhi", bodyEncoding: "utf8" });
  assert.equal(utf8CutPoint(Buffer.from("aé"), 2), 1);
  assert.equal(utf8CutPoint(Buffer.from("abc"), 2), 2);
});

test("webhook: paths below the capture URL and OPTIONS are captured (review N1)", async () => {
  const { app, id, read } = await withBin();
  const sub = await app.inject({ method: "POST", url: `/hook/${id}/stripe/events?x=1` });
  assert.equal(sub.statusCode, 200);
  const pre = await app.inject({
    method: "OPTIONS",
    url: `/hook/${id}/stripe/events`,
    headers: {
      origin: "https://example.com",
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type, x-signature",
    },
  });
  assert.equal(pre.statusCode, 204);
  assert.equal(pre.headers["access-control-allow-origin"], "*");
  assert.equal(pre.headers["access-control-allow-headers"], "content-type, x-signature");
  // A bare OPTIONS without the preflight headers is captured too, not refused.
  const bare = await app.inject({ method: "OPTIONS", url: `/hook/${id}` });
  assert.equal(bare.statusCode, 204);
  const bin = await read();
  await app.close();
  assert.equal(bin.total, 3);
  assert.deepEqual(
    bin.requests.map((r: { method: string; path: string }) => `${r.method} ${r.path}`),
    [
      `OPTIONS /hook/${id}`,
      `OPTIONS /hook/${id}/stripe/events`,
      `POST /hook/${id}/stripe/events?x=1`,
    ],
  );
  assert.deepEqual(bin.requests[2].query, { x: "1" });
});

test("webhook: the bin answers with the status it is set to", async () => {
  const { app, id, read } = await withBin();
  const bad = await app.inject({ method: "POST", url: `/api/webhook/${id}/response?status=299` });
  assert.equal(bad.statusCode, 400);
  const set = await app.inject({ method: "POST", url: `/api/webhook/${id}/response?status=503` });
  assert.equal(set.json().responseStatus, 503);
  const r = await app.inject({ method: "POST", url: `/hook/${id}`, payload: "{}" });
  assert.equal(r.statusCode, 503);
  await app.inject({ method: "POST", url: `/api/webhook/${id}/response?status=204` });
  const empty = await app.inject({ method: "PUT", url: `/hook/${id}` });
  assert.equal(empty.statusCode, 204);
  assert.equal(empty.body, "");
  const bin = await read();
  await app.close();
  assert.equal(bin.responseStatus, 204);
  assert.deepEqual(
    bin.requests.map((x: { responseStatus: number }) => x.responseStatus),
    [204, 503],
  );
});

test("webhook: since= returns only newer requests, total counts every arrival", async () => {
  const { app, id, read } = await withBin();
  for (let i = 0; i < WEBHOOK_LIMITS.MAX_REQUESTS_PER_BIN + 4; i++) {
    await app.inject({ method: "GET", url: `/hook/${id}?n=${i}` });
  }
  const all = await read();
  const newer = await read(all.total - 2);
  await app.close();
  assert.equal(all.total, WEBHOOK_LIMITS.MAX_REQUESTS_PER_BIN + 4);
  assert.equal(all.requests.length, WEBHOOK_LIMITS.MAX_REQUESTS_PER_BIN);
  assert.deepEqual(
    newer.requests.map((r: { seq: number }) => r.seq),
    [all.total, all.total - 1],
  );
});

test("CORS: belun.app and loopback origins on any port, nothing else", async () => {
  const app = await buildApp({ logger: createLogger(() => {}), sendFeedback: null });
  const acao = async (origin: string) =>
    (await app.inject({ method: "GET", url: "/version", headers: { origin } })).headers[
      "access-control-allow-origin"
    ];
  assert.equal(await acao("https://belun.app"), "https://belun.app");
  assert.equal(await acao("http://127.0.0.1:51552"), "http://127.0.0.1:51552");
  assert.equal(await acao("http://localhost:4321"), "http://localhost:4321");
  assert.equal(await acao("https://evil.example"), undefined);
  assert.equal(await acao("http://localhost.evil.example"), undefined);
  assert.equal(await acao("http://127.0.0.1.evil.example:80"), undefined);
  await app.close();
});
