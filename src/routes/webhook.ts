import { randomBytes } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";

declare module "fastify" {
  interface FastifyContextConfig {
    /** Read by @fastify/cors: false turns the site-wide CORS handling off for a route. */
    cors?: boolean;
  }
}

interface CapturedRequest {
  seq: number;
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  /** UTF-8 text, or base64 when the bytes are not valid UTF-8 (see bodyEncoding). */
  body: string;
  bodyEncoding: "utf8" | "base64";
  bodyBytes: number;
  truncated: boolean;
  ip: string;
  receivedAt: string;
  /** The status code the capture URL answered with. */
  responseStatus: number;
}

interface Bin {
  id: string;
  createdAt: number;
  expiresAt: number;
  seq: number;
  bytes: number;
  responseStatus: number;
  requests: CapturedRequest[];
}

/** Idle bins disappear after two hours; an open tab keeps its bin alive up to a day. */
const BIN_TTL_MS = 2 * 60 * 60 * 1000;
const BIN_MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;
const MAX_BINS = 400;
const MAX_REQUESTS_PER_BIN = 30;
/** Stored per request. GitHub and Shopify payloads often pass 8 KB; 256 KB holds them whole. */
const MAX_BODY_BYTES = 256 * 1024;
const MAX_HEADERS = 64;
const MAX_HEADER_VALUE = 1024;
const MAX_TOTAL_BYTES = 48 * 1024 * 1024;
/** Larger requests are refused (413). nginx in front allows 1 MB (its default). */
const CAPTURE_BODY_LIMIT = 1024 * 1024;
const CAPTURE_METHODS = ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"] as const;
/** The answers a bin can be set to give, so a sender's retry logic can be tried out. */
const RESPONSE_STATUSES = [200, 201, 202, 204, 400, 401, 403, 404, 410, 429, 500, 502, 503];

/** The limits above, for the tests and for the page that says what the server keeps. */
export const WEBHOOK_LIMITS = {
  BIN_TTL_MS,
  BIN_MAX_LIFETIME_MS,
  MAX_BINS,
  MAX_REQUESTS_PER_BIN,
  MAX_BODY_BYTES,
  MAX_HEADERS,
  MAX_HEADER_VALUE,
  MAX_TOTAL_BYTES,
  CAPTURE_BODY_LIMIT,
};

export const WEBHOOK_RESPONSE_STATUSES: readonly number[] = RESPONSE_STATUSES;

const ID_RE = /^[0-9a-f]{16}$/;

const bins = new Map<string, Bin>();
let totalBytes = 0;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function dropBin(id: string): void {
  const bin = bins.get(id);
  if (!bin) return;
  totalBytes -= bin.bytes;
  bins.delete(id);
}

function sweep(now: number): void {
  for (const [id, bin] of bins) {
    if (bin.expiresAt <= now) dropBin(id);
  }
}

/** Map iteration follows insertion order, so the first key is always the oldest bin. */
function evictOldest(keepId?: string): boolean {
  for (const id of bins.keys()) {
    if (id === keepId) continue;
    dropBin(id);
    return true;
  }
  return false;
}

function createBin(now: number): Bin {
  sweep(now);
  while (bins.size >= MAX_BINS && evictOldest()) {
    // keep evicting until there is room
  }
  const id = randomBytes(8).toString("hex");
  const bin: Bin = {
    id,
    createdAt: now,
    expiresAt: now + BIN_TTL_MS,
    seq: 0,
    bytes: 0,
    responseStatus: 200,
    requests: [],
  };
  bins.set(id, bin);
  return bin;
}

function touch(bin: Bin, now: number): void {
  bin.expiresAt = Math.min(now + BIN_TTL_MS, bin.createdAt + BIN_MAX_LIFETIME_MS);
}

function collectHeaders(request: FastifyRequest): Record<string, string> {
  const out: Record<string, string> = {};
  let count = 0;
  for (const [name, value] of Object.entries(request.headers)) {
    if (count >= MAX_HEADERS) break;
    if (value === undefined) continue;
    const flat = Array.isArray(value) ? value.join(", ") : String(value);
    out[name] = flat.slice(0, MAX_HEADER_VALUE);
    count++;
  }
  return out;
}

function collectQuery(request: FastifyRequest): Record<string, string> {
  const out: Record<string, string> = {};
  const query = request.query;
  if (!query || typeof query !== "object") return out;
  for (const [name, value] of Object.entries(query as Record<string, unknown>)) {
    if (value === undefined || value === null) continue;
    out[name] = (Array.isArray(value) ? value.join(", ") : String(value)).slice(
      0,
      MAX_HEADER_VALUE,
    );
  }
  return out;
}

/**
 * Where to cut a body of more than `max` bytes: never inside a UTF-8 sequence, so a
 * cut text body stays valid UTF-8. Continuation bytes are 10xxxxxx.
 */
export function utf8CutPoint(buffer: Uint8Array, max: number): number {
  if (buffer.length <= max) return buffer.length;
  let end = max;
  while (end > 0 && max - end < 4 && (buffer[end] & 0xc0) === 0x80) end--;
  return max - end < 4 ? end : max;
}

/** The stored form of a body: text when it is valid UTF-8, base64 otherwise. */
export function encodeBody(buffer: Buffer): { body: string; bodyEncoding: "utf8" | "base64" } {
  try {
    return { body: utf8.decode(buffer), bodyEncoding: "utf8" };
  } catch {
    return { body: buffer.toString("base64"), bodyEncoding: "base64" };
  }
}

function capture(bin: Bin, request: FastifyRequest, now: number, status: number): CapturedRequest {
  const raw = request.body;
  const buffer = Buffer.isBuffer(raw) ? raw : Buffer.alloc(0);
  const bodyBytes = buffer.length;
  const truncated = bodyBytes > MAX_BODY_BYTES;
  const kept = truncated ? buffer.subarray(0, utf8CutPoint(buffer, MAX_BODY_BYTES)) : buffer;
  const { body, bodyEncoding } = encodeBody(kept);
  const forwarded = request.headers["x-real-ip"];

  bin.seq += 1;
  const entry: CapturedRequest = {
    seq: bin.seq,
    method: request.method.toUpperCase(),
    path: request.url,
    query: collectQuery(request),
    headers: collectHeaders(request),
    body,
    bodyEncoding,
    bodyBytes,
    truncated,
    ip: (typeof forwarded === "string" ? forwarded : request.ip).slice(0, 45),
    receivedAt: new Date(now).toISOString(),
    responseStatus: status,
  };

  const cost = Buffer.byteLength(body) + 1024;
  bin.requests.unshift(entry);
  bin.bytes += cost;
  totalBytes += cost;

  while (bin.requests.length > MAX_REQUESTS_PER_BIN) {
    const dropped = bin.requests.pop();
    if (!dropped) break;
    const freed = Buffer.byteLength(dropped.body) + 1024;
    bin.bytes -= freed;
    totalBytes -= freed;
  }

  while (totalBytes > MAX_TOTAL_BYTES && evictOldest(bin.id)) {
    // shed the oldest bins until memory use is back under budget
  }

  touch(bin, now);
  return entry;
}

function buildHookUrl(request: FastifyRequest, id: string): string {
  const proto = request.headers["x-forwarded-proto"];
  const scheme = typeof proto === "string" && proto ? proto.split(",")[0].trim() : request.protocol;
  const host = request.headers.host ?? "api.belun.app";
  return `${scheme}://${host}/hook/${id}`;
}

function binInfo(bin: Bin) {
  return {
    expiresAt: new Date(bin.expiresAt).toISOString(),
    maxRequests: MAX_REQUESTS_PER_BIN,
    maxBodyBytes: MAX_BODY_BYTES,
    responseStatus: bin.responseStatus,
  };
}

function findBin(id: string, reply: FastifyReply, now: number): Bin | null {
  if (!ID_RE.test(id)) {
    reply.code(400).send({ error: "Invalid request bin id" });
    return null;
  }
  sweep(now);
  const bin = bins.get(id);
  if (!bin) {
    reply.code(404).send({ error: "This request bin has expired or never existed." });
    return null;
  }
  touch(bin, now);
  return bin;
}

export const webhookRoutes: FastifyPluginAsync = async (app) => {
  // Capture whatever arrives verbatim — JSON, form data, XML or raw bytes all
  // need to reach the handler unparsed. Scoped to this plugin only.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser(
    "*",
    { parseAs: "buffer", bodyLimit: CAPTURE_BODY_LIMIT },
    (_request, body, done) => {
      done(null, body);
    },
  );

  app.get("/api/webhook/new", async (request) => {
    const now = Date.now();
    const bin = createBin(now);
    return { id: bin.id, url: buildHookUrl(request, bin.id), ...binInfo(bin) };
  });

  app.get<{ Params: { id: string }; Querystring: { since?: string } }>(
    "/api/webhook/:id",
    async (request, reply) => {
      const bin = findBin(request.params.id, reply, Date.now());
      if (!bin) return reply;

      const since = Number(request.query.since ?? 0);
      const requests =
        Number.isFinite(since) && since > 0
          ? bin.requests.filter((r) => r.seq > since)
          : bin.requests;

      return { id: bin.id, total: bin.seq, ...binInfo(bin), requests };
    },
  );

  app.post<{ Params: { id: string } }>("/api/webhook/:id/clear", async (request, reply) => {
    const bin = findBin(request.params.id, reply, Date.now());
    if (!bin) return reply;
    totalBytes -= bin.bytes;
    bin.bytes = 0;
    bin.seq = 0;
    bin.requests = [];
    return { id: bin.id, total: 0 };
  });

  app.post<{ Params: { id: string }; Querystring: { status?: string } }>(
    "/api/webhook/:id/response",
    async (request, reply) => {
      const status = Number(request.query.status);
      if (!RESPONSE_STATUSES.includes(status)) {
        return reply
          .code(400)
          .send({ error: `status must be one of ${RESPONSE_STATUSES.join(", ")}` });
      }
      const bin = findBin(request.params.id, reply, Date.now());
      if (!bin) return reply;
      bin.responseStatus = status;
      return { id: bin.id, ...binInfo(bin) };
    },
  );

  const handler = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    // Webhook senders are arbitrary third parties, so this endpoint stays open to any
    // origin, preflight included (the site-wide CORS plugin is off for these routes).
    reply.header("access-control-allow-origin", "*");
    const preflight = request.method === "OPTIONS";
    if (preflight) {
      const asked = request.headers["access-control-request-headers"];
      reply.header("access-control-allow-methods", CAPTURE_METHODS.join(", "));
      reply.header("access-control-allow-headers", typeof asked === "string" ? asked : "*");
      reply.header("access-control-max-age", "600");
    }
    const { id } = request.params;
    const now = Date.now();
    sweep(now);
    const bin = ID_RE.test(id) ? bins.get(id) : undefined;
    if (!bin) {
      return reply.code(404).send({ ok: false, error: "Unknown or expired request bin." });
    }
    // A preflight must succeed or a browser never sends the real request.
    const status = preflight ? 204 : bin.responseStatus;
    const entry = capture(bin, request, now, status);
    if (status === 204) return reply.code(204).send();
    return reply
      .code(status)
      .send({ ok: status < 400, id, seq: entry.seq, receivedAt: entry.receivedAt, status });
  };

  for (const url of ["/hook/:id", "/hook/:id/*"]) {
    app.route<{ Params: { id: string } }>({
      method: [...CAPTURE_METHODS],
      url,
      bodyLimit: CAPTURE_BODY_LIMIT,
      config: { cors: false },
      handler,
    });
  }

  const timer = setInterval(() => sweep(Date.now()), 5 * 60 * 1000);
  timer.unref();
  app.addHook("onClose", async () => {
    clearInterval(timer);
  });
};
