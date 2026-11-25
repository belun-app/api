/**
 * The API's logger: it records failures of the server, never the traffic.
 *
 * - `trace`, `debug`, `info` and `warn` write nothing. Fastify logs every request at
 *   `info` ("incoming request", "request completed" with the URL, the query string and
 *   the client address); those lines are never produced.
 * - `error` and `fatal` write one JSON line to stderr, built only from these fields:
 *     time, level, scope ("server" or "request"),
 *     err    the error's class name, its code when it is a constant such as EADDRINUSE,
 *            and up to ten stack frames (code locations). The error message is dropped,
 *            because a message can quote input ("Unexpected token in {...}").
 *     route  the route pattern as written in the code ("/api/webhook/:id"), never the
 *            requested URL, so no query string and no bin id
 *     method the HTTP method
 *     status the response status code
 *     msg    only on the server scope: text written by the code itself ("could not
 *            start"). Messages logged on a request's logger are dropped.
 *   Anything else passed to the logger (request objects, headers, bodies, IP addresses)
 *   is ignored, whatever the caller passes.
 *
 * Fastify creates a child logger for each request (with the request id as binding);
 * children with bindings are the "request" scope.
 */

export type LogWrite = (line: string) => void;

type LogFn = (objOrMsg?: unknown, msg?: unknown, ...rest: unknown[]) => void;

export interface ApiLogger {
  level: string;
  trace: LogFn;
  debug: LogFn;
  info: LogFn;
  warn: LogFn;
  error: LogFn;
  fatal: LogFn;
  silent: LogFn;
  child(bindings?: Record<string, unknown>, options?: unknown): ApiLogger;
}

export interface ErrorFields {
  type: string;
  code?: string;
  stack?: string[];
}

export interface LogRecord {
  time: string;
  level: "error" | "fatal";
  scope: "server" | "request";
  msg?: string;
  err?: ErrorFields;
  route?: string;
  method?: string;
  status?: number;
}

const MAX_FRAMES = 10;
const MAX_MSG = 200;
const FRAME = /^\s+at /;
const CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
const ROUTE = /^\/[\w/:.*-]{0,200}$/;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"]);

/** Class name, constant code and stack frames of an error; never its message. */
export function errorFields(err: unknown): ErrorFields {
  if (!(err instanceof Error)) return { type: err === null ? "null" : typeof err };
  const out: ErrorFields = { type: String(err.name).slice(0, 64) || "Error" };
  const code = (err as { code?: unknown }).code;
  if (typeof code === "string" && CODE.test(code)) out.code = code;
  const frames = (err.stack ?? "")
    .split("\n")
    .filter((line) => FRAME.test(line))
    .slice(0, MAX_FRAMES)
    .map((line) => line.trim().slice(0, 300));
  if (frames.length) out.stack = frames;
  return out;
}

/** The route pattern, method and status of Fastify's request and reply objects. */
function requestFields(source: Record<string, unknown>, record: LogRecord): void {
  const req = source.req as
    | { method?: unknown; routeOptions?: { url?: unknown }; routerPath?: unknown }
    | undefined;
  const res = source.res as { statusCode?: unknown } | undefined;
  const route = source.route ?? req?.routeOptions?.url;
  const method = source.method ?? req?.method;
  const status = source.status ?? res?.statusCode;
  if (typeof route === "string" && ROUTE.test(route)) record.route = route;
  if (typeof method === "string" && METHODS.has(method)) record.method = method;
  if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status < 600) {
    record.status = status;
  }
}

export function buildRecord(
  level: "error" | "fatal",
  scope: "server" | "request",
  args: unknown[],
): LogRecord {
  const record: LogRecord = { time: new Date().toISOString(), level, scope };
  const [first, second] = args;
  let msg: unknown;
  if (first instanceof Error) {
    record.err = errorFields(first);
    msg = second;
  } else if (first && typeof first === "object") {
    const obj = first as Record<string, unknown>;
    if (obj.err !== undefined) record.err = errorFields(obj.err);
    requestFields(obj, record);
    msg = second;
  } else {
    msg = first;
  }
  if (scope === "server" && typeof msg === "string" && msg) record.msg = msg.slice(0, MAX_MSG);
  return record;
}

const stderr: LogWrite = (line) => {
  process.stderr.write(line);
};

const noop: LogFn = () => {};

/** A Fastify-compatible logger that writes only sanitised error lines. */
export function createLogger(write: LogWrite = stderr): ApiLogger {
  const make = (scope: "server" | "request"): ApiLogger => {
    const emit =
      (level: "error" | "fatal"): LogFn =>
      (...args) => {
        try {
          write(`${JSON.stringify(buildRecord(level, scope, args))}\n`);
        } catch {
          // A logger must never take the request down with it.
        }
      };
    return {
      level: "error",
      trace: noop,
      debug: noop,
      info: noop,
      warn: noop,
      silent: noop,
      error: emit("error"),
      fatal: emit("fatal"),
      child(bindings) {
        const scoped = scope === "request" || Object.keys(bindings ?? {}).length > 0;
        return make(scoped ? "request" : "server");
      },
    };
  };
  return make("server");
}
