import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { buildRecord, createLogger, errorFields } from "./logger.js";

/**
 * The server must not record its traffic: no request line, no URL, query string,
 * header, body or client address in anything it writes.
 */

const SECRET_IP = "203.0.113.77";
const SECRETS = [
  SECRET_IP,
  "secret-domain-xyz",
  "secret-query-value",
  "secret-header-value",
  "secret-body-text",
  "Mozilla/5.0 (secret-agent)",
];

function collector() {
  const lines: string[] = [];
  return { lines, logger: createLogger((line) => lines.push(line)) };
}

function assertNoSecrets(lines: string[]) {
  const all = lines.join("");
  for (const secret of SECRETS) assert.ok(!all.includes(secret), `log contains ${secret}`);
  assert.ok(!/\?[\w-]+=/.test(all), "log contains a query string");
  assert.ok(!/"url"/.test(all), "log contains a url field");
}

const headers = {
  "x-real-ip": SECRET_IP,
  "x-forwarded-for": SECRET_IP,
  "user-agent": "Mozilla/5.0 (secret-agent)",
  "x-custom": "secret-header-value",
};

describe("normal traffic writes nothing", () => {
  const { lines, logger } = collector();
  let app: FastifyInstance;

  before(async () => {
    app = await buildApp({ logger });
    await app.ready();
  });
  after(() => app.close());

  test("every route, including errors a client causes, leaves no line", async () => {
    const responses = [
      await app.inject({ method: "GET", url: "/", headers }),
      await app.inject({ method: "GET", url: "/version", headers }),
      // invalid domain: 400 without a DNS query
      await app.inject({ method: "GET", url: "/api/dns?domain=secret-domain-xyz", headers }),
      await app.inject({ method: "GET", url: "/api/dns?type=A", headers }),
      await app.inject({
        method: "POST",
        url: "/api/grammar-check",
        headers: { ...headers, "content-type": "application/json" },
        payload: JSON.stringify({ text: "   " }),
      }),
      await app.inject({
        method: "POST",
        url: "/api/grammar-check",
        headers: { ...headers, "content-type": "application/json" },
        payload: "{not json secret-body-text",
      }),
      await app.inject({ method: "GET", url: "/nowhere?q=secret-query-value", headers }),
      await app.inject({ method: "GET", url: "/api/webhook/zz?since=secret-query-value", headers }),
    ];
    const created = await app.inject({ method: "GET", url: "/api/webhook/new", headers });
    const { id } = created.json() as { id: string };
    responses.push(
      created,
      await app.inject({
        method: "POST",
        url: `/hook/${id}?secret-query-value=1`,
        headers: { ...headers, "content-type": "text/plain" },
        payload: "secret-body-text",
      }),
      await app.inject({ method: "GET", url: `/api/webhook/${id}`, headers }),
      await app.inject({ method: "POST", url: `/api/webhook/${id}/clear`, headers }),
    );

    assert.deepEqual(
      responses.map((r) => r.statusCode),
      [200, 200, 400, 400, 200, 400, 404, 400, 200, 200, 200, 200],
    );
    assert.deepEqual(lines, []);
  });

  test("the rate limiter's 429 leaves no line either", async () => {
    let last = 0;
    for (let i = 0; i < 32; i++) {
      const r = await app.inject({ method: "GET", url: "/api/webhook/new", headers });
      last = r.statusCode;
    }
    assert.equal(last, 429);
    assert.deepEqual(lines, []);
  });
});

describe("a failure inside the server leaves one line without request data", () => {
  const { lines, logger } = collector();
  let app: FastifyInstance;

  before(async () => {
    app = await buildApp({ logger });
    app.get("/test-crash", async () => {
      throw new Error(`crash while handling secret-body-text from ${SECRET_IP}`);
    });
    await app.ready();
  });
  after(() => app.close());

  test("status, route pattern, method and stack frames only", async () => {
    const r = await app.inject({
      method: "GET",
      url: "/test-crash?q=secret-query-value",
      headers,
    });
    assert.equal(r.statusCode, 500);
    assert.equal(lines.length, 1);
    const record = JSON.parse(lines[0]);
    assert.equal(record.level, "error");
    assert.equal(record.scope, "request");
    assert.equal(record.route, "/test-crash");
    assert.equal(record.method, "GET");
    assert.equal(record.status, 500);
    assert.equal(record.err.type, "Error");
    assert.ok(Array.isArray(record.err.stack) && record.err.stack.length > 0);
    assert.equal(record.msg, undefined);
    assert.deepEqual(
      Object.keys(record).sort(),
      ["err", "level", "method", "route", "scope", "status", "time"].sort(),
    );
    assertNoSecrets(lines);
  });
});

describe("logger", () => {
  test("info, warn, debug and trace write nothing", () => {
    const { lines, logger } = collector();
    for (const log of [logger, logger.child({}), logger.child({ reqId: "req-1" })]) {
      log.info({ req: { url: "/?q=secret-query-value" } }, "incoming request");
      log.warn("Reply was already sent for /api/dns?domain=secret-domain-xyz");
      log.debug("x");
      log.trace("x");
    }
    assert.deepEqual(lines, []);
  });

  test("a request logger drops the message and every field but the safe ones", () => {
    const { lines, logger } = collector();
    const request = logger.child({}).child({ reqId: "req-7" });
    request.error(
      {
        req: {
          method: "POST",
          url: "/hook/0123456789abcdef?secret-query-value",
          ip: SECRET_IP,
          headers,
          body: "secret-body-text",
          routeOptions: { url: "/hook/:id" },
        },
        res: { statusCode: 502 },
        err: new Error("secret-body-text"),
        body: "secret-body-text",
        ip: SECRET_IP,
      },
      `request from ${SECRET_IP}`,
    );
    assert.equal(lines.length, 1);
    const record = JSON.parse(lines[0]);
    assert.equal(record.route, "/hook/:id");
    assert.equal(record.method, "POST");
    assert.equal(record.status, 502);
    assert.equal(record.msg, undefined);
    assertNoSecrets(lines);
  });

  test("the server logger keeps its own message and the error code", () => {
    const { lines, logger } = collector();
    const err = Object.assign(new Error(`listen EADDRINUSE: address in use ${SECRET_IP}`), {
      code: "EADDRINUSE",
    });
    logger.child({}).fatal({ err }, "could not start");
    const record = JSON.parse(lines[0]);
    assert.equal(record.level, "fatal");
    assert.equal(record.scope, "server");
    assert.equal(record.msg, "could not start");
    assert.equal(record.err.code, "EADDRINUSE");
    assertNoSecrets(lines);
  });

  test("a route pattern that is not a pattern is not written", () => {
    const record = buildRecord("error", "request", [
      { route: "/api/dns?domain=secret-domain-xyz", method: "BREW", status: 9000 },
    ]);
    assert.equal(record.route, undefined);
    assert.equal(record.method, undefined);
    assert.equal(record.status, undefined);
  });

  test("errorFields never carries the message", () => {
    const fields = errorFields(new TypeError("secret-body-text"));
    assert.equal(fields.type, "TypeError");
    assert.ok(!JSON.stringify(fields).includes("secret-body-text"));
    assert.deepEqual(errorFields("secret-body-text"), { type: "string" });
  });
});
