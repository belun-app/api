import { randomBytes } from "node:crypto";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";

interface CapturedRequest {
  seq: number;
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: string;
  bodyBytes: number;
  truncated: boolean;
  ip: string;
  receivedAt: string;
}

interface Bin {
  id: string;
  createdAt: number;
  expiresAt: number;
  seq: number;
  bytes: number;
  requests: CapturedRequest[];
}

/** Idle bins disappear after two hours; an open tab keeps its bin alive up to a day. */
const BIN_TTL_MS = 2 * 60 * 60 * 1000;
const BIN_MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;
const MAX_BINS = 400;
const MAX_REQUESTS_PER_BIN = 30;
const MAX_BODY_BYTES = 8 * 1024;
const MAX_HEADERS = 40;
const MAX_HEADER_VALUE = 1024;
const MAX_TOTAL_BYTES = 24 * 1024 * 1024;
const CAPTURE_BODY_LIMIT = 256 * 1024;
const CAPTURE_METHODS = ["GET", "POST", "PUT", "DELETE", "PATCH"] as const;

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

const ID_RE = /^[0-9a-f]{16}$/;

const bins = new Map<string, Bin>();
let totalBytes = 0;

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

function capture(bin: Bin, request: FastifyRequest, now: number): CapturedRequest {
  const raw = request.body;
  const buffer = Buffer.isBuffer(raw) ? raw : Buffer.alloc(0);
  const bodyBytes = buffer.length;
  const truncated = bodyBytes > MAX_BODY_BYTES;
  const body = buffer.subarray(0, MAX_BODY_BYTES).toString("utf8");
  const forwarded = request.headers["x-real-ip"];

  bin.seq += 1;
  const entry: CapturedRequest = {
    seq: bin.seq,
    method: request.method.toUpperCase(),
    path: request.url,
    query: collectQuery(request),
    headers: collectHeaders(request),
    body,
    bodyBytes,
    truncated,
    ip: (typeof forwarded === "string" ? forwarded : request.ip).slice(0, 45),
    receivedAt: new Date(now).toISOString(),
  };

  bin.requests.unshift(entry);
  bin.bytes += Buffer.byteLength(body) + 512;
  totalBytes += Buffer.byteLength(body) + 512;

  while (bin.requests.length > MAX_REQUESTS_PER_BIN) {
    const dropped = bin.requests.pop();
    if (!dropped) break;
    const freed = Buffer.byteLength(dropped.body) + 512;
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
    return {
      id: bin.id,
      url: buildHookUrl(request, bin.id),
      expiresAt: new Date(bin.expiresAt).toISOString(),
      maxRequests: MAX_REQUESTS_PER_BIN,
    };
  });

  app.get<{ Params: { id: string }; Querystring: { since?: string } }>(
    "/api/webhook/:id",
    async (request, reply) => {
      const { id } = request.params;
      if (!ID_RE.test(id)) {
        return reply.code(400).send({ error: "Invalid request bin id" });
      }
      const now = Date.now();
      sweep(now);
      const bin = bins.get(id);
      if (!bin) {
        return reply.code(404).send({ error: "This request bin has expired or never existed." });
      }
      touch(bin, now);

      const since = Number(request.query.since ?? 0);
      const requests =
        Number.isFinite(since) && since > 0
          ? bin.requests.filter((r) => r.seq > since)
          : bin.requests;

      return {
        id,
        total: bin.seq,
        expiresAt: new Date(bin.expiresAt).toISOString(),
        requests,
      };
    },
  );

  app.post<{ Params: { id: string } }>("/api/webhook/:id/clear", async (request, reply) => {
    const { id } = request.params;
    if (!ID_RE.test(id)) {
      return reply.code(400).send({ error: "Invalid request bin id" });
    }
    const now = Date.now();
    sweep(now);
    const bin = bins.get(id);
    if (!bin) {
      return reply.code(404).send({ error: "This request bin has expired or never existed." });
    }
    totalBytes -= bin.bytes;
    bin.bytes = 0;
    bin.seq = 0;
    bin.requests = [];
    touch(bin, now);
    return { id, total: 0 };
  });

  app.route<{ Params: { id: string } }>({
    method: [...CAPTURE_METHODS],
    url: "/hook/:id",
    bodyLimit: CAPTURE_BODY_LIMIT,
    handler: async (request, reply) => {
      // Webhook senders are arbitrary third parties, so this endpoint stays open.
      reply.header("access-control-allow-origin", "*");
      const { id } = request.params;
      const now = Date.now();
      sweep(now);
      const bin = ID_RE.test(id) ? bins.get(id) : undefined;
      if (!bin) {
        return reply.code(404).send({ ok: false, error: "Unknown or expired request bin." });
      }
      const entry = capture(bin, request, now);
      return reply.code(200).send({ ok: true, id, seq: entry.seq, receivedAt: entry.receivedAt });
    },
  });

  const timer = setInterval(() => sweep(Date.now()), 5 * 60 * 1000);
  timer.unref();
  app.addHook("onClose", async () => {
    clearInterval(timer);
  });
};
