import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance, FastifyRequest } from "fastify";

/**
 * Per-IP request limits. The API listens on 127.0.0.1 only, so every request
 * comes through nginx, which sets X-Real-IP to the visitor's address (taken from
 * CF-Connecting-IP for traffic proxied by Cloudflare). That header is therefore
 * trusted here; anything else falls back to the socket address.
 *
 * Each route has its own budget per minute: the counter key is "ip|route", so
 * polling a webhook bin does not eat into DNS lookups, and an unknown path
 * shares the default budget.
 *
 * The counters live in memory only (CounterStore below). A counter is deleted
 * as soon as its one-minute window is over (checked every SWEEP_MS), so an IP
 * address is held for at most WINDOW_MS + SWEEP_MS after its last request. The
 * plugin's own store would keep up to 5,000 expired keys until newer ones push
 * them out, which is why it is not used.
 */
// Budgets are per IP, and an office behind NAT or a VPN exit shares one IP, so
// they are generous: they only stop scripted abuse. Floods are stopped earlier
// by Cloudflare (50 requests / 10 s per IP) and nginx (10 r/s per IP).
const WINDOW_MS = 60_000;
const SWEEP_MS = 60_000;
/** Upper bound on counters held at once; past it the oldest are dropped. */
const MAX_COUNTERS = 50_000;
const DEFAULT_MAX = 300;
const ROUTE_MAX: Record<string, number> = {
  "/api/dns": 60, // each lookup fans out to several upstream DNS queries
  "/api/grammar-check": 60, // CPU work on up to 20,000 characters
  "/api/webhook/new": 30, // creates server-side state (at most 400 bins in total)
  "/api/webhook/:id": 300, // the tool polls every 3 s, 20/min per open tab
  "/api/webhook/:id/clear": 60,
  "/api/webhook/:id/response": 60,
  "/hook/:id": 120, // third-party senders; a bin keeps 30 requests anyway
  "/hook/:id/*": 120,
  "/api/feedback": 5, // messages the owner; there is also a daily cap (routes/feedback.ts)
};

interface Counter {
  count: number;
  start: number;
}

/**
 * Fixed-window counters in a Map, deleted when their window ends. Implements the
 * store interface of @fastify/rate-limit (`incr`, `child`).
 */
export class CounterStore {
  readonly counters = new Map<string, Counter>();
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly max: number = MAX_COUNTERS,
  ) {
    this.timer = setInterval(() => this.sweep(), SWEEP_MS);
    this.timer.unref();
  }

  incr(
    key: string,
    callback: (error: Error | null, result?: { current: number; ttl: number }) => void,
    timeWindow: number = WINDOW_MS,
  ): void {
    const now = this.now();
    let counter = this.counters.get(key);
    if (!counter || counter.start + timeWindow <= now) {
      if (counter) this.counters.delete(key);
      counter = { count: 0, start: now };
      // Insertion order is age order, so the first key is the oldest counter.
      while (this.counters.size >= this.max) {
        const oldest = this.counters.keys().next().value;
        if (oldest === undefined) break;
        this.counters.delete(oldest);
      }
      this.counters.set(key, counter);
    }
    counter.count += 1;
    callback(null, { current: counter.count, ttl: counter.start + timeWindow - now });
  }

  child(): CounterStore {
    return this;
  }

  /** Delete every counter whose window is over. */
  sweep(timeWindow: number = WINDOW_MS): void {
    const now = this.now();
    for (const [key, counter] of this.counters) {
      if (counter.start + timeWindow <= now) this.counters.delete(key);
    }
  }

  close(): void {
    clearInterval(this.timer);
  }
}

export function clientIp(request: FastifyRequest): string {
  const real = request.headers["x-real-ip"];
  if (typeof real === "string" && real.trim()) return real.trim();
  return request.ip;
}

function routeOf(request: FastifyRequest): string {
  return request.routeOptions?.url ?? "*";
}

export async function registerRateLimit(app: FastifyInstance): Promise<void> {
  let store: CounterStore | undefined;
  // @fastify/rate-limit constructs the store itself (`new Store(options)`).
  class Store extends CounterStore {
    constructor() {
      super();
      store = this;
    }
  }
  await app.register(rateLimit, {
    global: true,
    timeWindow: WINDOW_MS,
    max: (request) => ROUTE_MAX[routeOf(request)] ?? DEFAULT_MAX,
    keyGenerator: (request) => `${clientIp(request)}|${routeOf(request)}`,
    store: Store,
    errorResponseBuilder: (_request, context) => ({
      statusCode: 429,
      error: `Too many requests. Please wait ${context.after} and try again.`,
    }),
  });
  app.addHook("onClose", async () => {
    store?.close();
  });
}

export const RATE_LIMITS = { WINDOW_MS, SWEEP_MS, MAX_COUNTERS, DEFAULT_MAX, ROUTE_MAX };
