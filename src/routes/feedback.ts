import { createHash, randomBytes } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { clientIp } from "../plugins/rate-limit.js";

/** One message from the "Report a problem" form, as it goes to the owner. */
export interface FeedbackMessage {
  subject: string;
  text: string;
  /** The sender's email when they gave one (also in `text`), for a reply. */
  replyTo?: string;
}

/** Delivers one message (telegram.ts); rejects when delivery fails. */
export type SendFeedback = (message: FeedbackMessage) => Promise<void>;

const KINDS = ["bug", "idea", "other"] as const;
type Kind = (typeof KINDS)[number];

const MESSAGE_MIN = 10;
const MESSAGE_MAX = 3000;
const EMAIL_MAX = 200;
const PAGE_MAX = 200;
const UA_MAX = 300;
/** A person needs a few seconds to type a message; a script posts at once. */
const MIN_FILL_MS = 3000;
/** Spam is mostly links; a bug report rarely needs more than two. */
const MAX_LINKS = 2;
const PER_IP_PER_DAY = 10;
/** All senders together: past this the form is closed until the next day. */
const PER_DAY_TOTAL = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
const DUPLICATE_MS = 60 * 60 * 1000;
const BODY_LIMIT = 16 * 1024;

/** The limits above, for the tests and for the page that says what the server keeps. */
export const FEEDBACK_LIMITS = {
  MESSAGE_MIN,
  MESSAGE_MAX,
  EMAIL_MAX,
  MIN_FILL_MS,
  MAX_LINKS,
  PER_IP_PER_DAY,
  PER_DAY_TOTAL,
  DUPLICATE_MS,
};

// The top-level domain may be in any script (.рф) or punycode (xn--p1ai).
const EMAIL_RE = /^[^\s@<>()",;:\\]{1,64}@[^\s@<>()",;:\\]{1,190}\.(?:\p{L}{2,}|xn--[a-z0-9-]+)$/iu;
const PAGE_RE = /^\/[a-z0-9\-/]*$/;
const LINK_RE = /https?:\/\/|www\./gi;

/**
 * Daily counters, in memory only. Addresses are kept as SHA-256 with a random salt
 * that is replaced every 24 hours together with all counters, so a hash cannot be
 * matched to an address afterwards and nothing outlives the day.
 */
export class FeedbackGate {
  private dayStart: number;
  private salt = randomBytes(16);
  private readonly perIp = new Map<string, number>();
  private readonly recent = new Map<string, number>();
  private total = 0;

  constructor(private readonly now: () => number = Date.now) {
    this.dayStart = now();
  }

  private roll(): void {
    const now = this.now();
    if (now - this.dayStart < DAY_MS) return;
    this.dayStart = now;
    this.salt = randomBytes(16);
    this.perIp.clear();
    this.recent.clear();
    this.total = 0;
  }

  private hash(value: string): string {
    return createHash("sha256").update(this.salt).update(value).digest("hex");
  }

  /** "ok" to send; otherwise why not. Counts the attempt when it is "ok". */
  admit(ip: string, message: string): "ok" | "ip-limit" | "day-limit" | "duplicate" {
    this.roll();
    const now = this.now();
    for (const [key, at] of this.recent) if (now - at >= DUPLICATE_MS) this.recent.delete(key);
    const msgKey = this.hash(`msg|${message.trim().toLowerCase()}`);
    if (this.recent.has(msgKey)) return "duplicate";
    const ipKey = this.hash(`ip|${ip}`);
    const used = this.perIp.get(ipKey) ?? 0;
    if (used >= PER_IP_PER_DAY) return "ip-limit";
    if (this.total >= PER_DAY_TOTAL) return "day-limit";
    this.perIp.set(ipKey, used + 1);
    this.recent.set(msgKey, now);
    this.total += 1;
    return "ok";
  }

  /** A send that failed does not use up the day's budget. */
  refund(ip: string, message: string): void {
    const ipKey = this.hash(`ip|${ip}`);
    const used = this.perIp.get(ipKey) ?? 0;
    if (used > 0) this.perIp.set(ipKey, used - 1);
    this.recent.delete(this.hash(`msg|${message.trim().toLowerCase()}`));
    if (this.total > 0) this.total -= 1;
  }
}

interface Body {
  kind?: unknown;
  message?: unknown;
  email?: unknown;
  page?: unknown;
  lang?: unknown;
  ua?: unknown;
  elapsed?: unknown;
  website?: unknown;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
/** One line, no control characters: for the short fields at the top of the message. */
const oneLine = (v: string, max: number) =>
  Array.from(v, (ch) => {
    const c = ch.charCodeAt(0);
    return c < 0x20 || c === 0x7f ? " " : ch;
  })
    .join("")
    .trim()
    .slice(0, max);

export interface FeedbackOptions {
  /** null when delivery is not configured: the route then answers 503. */
  send: SendFeedback | null;
  gate?: FeedbackGate;
}

export const feedbackRoutes: FastifyPluginAsync<FeedbackOptions> = async (app, opts) => {
  const gate = opts.gate ?? new FeedbackGate();

  app.post<{ Body: Body }>("/feedback", { bodyLimit: BODY_LIMIT }, async (request, reply) => {
    const b = (request.body ?? {}) as Body;

    // Traps for scripts: a hidden field a person never fills, and a form sent in under
    // three seconds. They get the same answer as a real message, so they learn nothing.
    if (str(b.website) !== "") return { ok: true };
    const elapsed = typeof b.elapsed === "number" ? b.elapsed : 0;
    if (!(elapsed >= MIN_FILL_MS)) return { ok: true };

    const kind: Kind = KINDS.includes(b.kind as Kind) ? (b.kind as Kind) : "other";
    const message = str(b.message).replace(/\r\n?/g, "\n").trim();
    if (message.length < MESSAGE_MIN || message.length > MESSAGE_MAX) {
      return reply.code(400).send({ error: "message-length" });
    }
    if ((message.match(LINK_RE) ?? []).length > MAX_LINKS) {
      return reply.code(400).send({ error: "too-many-links" });
    }
    const emailRaw = oneLine(str(b.email), EMAIL_MAX + 1);
    if (emailRaw && (emailRaw.length > EMAIL_MAX || !EMAIL_RE.test(emailRaw))) {
      return reply.code(400).send({ error: "email" });
    }
    const pageRaw = str(b.page);
    const page = pageRaw.length <= PAGE_MAX && PAGE_RE.test(pageRaw) ? pageRaw : "(unknown)";
    const lang = b.lang === "ru" ? "ru" : "en";
    const ua = oneLine(str(b.ua), UA_MAX) || "(not sent)";

    if (!opts.send) return reply.code(503).send({ error: "not-configured" });

    const ip = clientIp(request);
    const verdict = gate.admit(ip, message);
    if (verdict === "duplicate") return { ok: true };
    if (verdict === "ip-limit") return reply.code(429).send({ error: "ip-limit" });
    if (verdict === "day-limit") return reply.code(503).send({ error: "day-limit" });

    const pageUrl = page === "(unknown)" ? page : `https://belun.app${page}`;
    const note: FeedbackMessage = {
      subject: `belun.app feedback: ${kind}, ${page}`,
      text: [
        `Kind: ${kind}`,
        `Page: ${pageUrl}`,
        `Language: ${lang}`,
        `Browser: ${ua}`,
        `Reply to: ${emailRaw || "(not given)"}`,
        "",
        message,
        "",
      ].join("\n"),
      ...(emailRaw ? { replyTo: emailRaw } : {}),
    };
    try {
      await opts.send(note);
    } catch (err) {
      gate.refund(ip, message);
      // The logger keeps only the error's class, code and stack, never the message text.
      request.log.error({ err, route: "/api/feedback" }, "feedback delivery failed");
      return reply.code(502).send({ error: "send-failed" });
    }
    return { ok: true };
  });
};
