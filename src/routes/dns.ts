import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import type { FastifyPluginAsync } from "fastify";

/**
 * DNS lookup over DNS-over-HTTPS (JSON API). Each record type is asked of two public
 * resolvers at once: the first one that answers gives the records with their TTL, the
 * other one is compared with it, so a record that one resolver still caches in its old
 * form shows up as a difference. The rcode tells a name that does not exist (NXDOMAIN)
 * from a name without records of that type.
 */

export type RecordType =
  | "A"
  | "AAAA"
  | "CNAME"
  | "MX"
  | "NS"
  | "TXT"
  | "SOA"
  | "CAA"
  | "SRV"
  | "PTR";

export const TYPE_CODES: Record<RecordType, number> = {
  A: 1,
  NS: 2,
  CNAME: 5,
  SOA: 6,
  PTR: 12,
  MX: 15,
  TXT: 16,
  AAAA: 28,
  SRV: 33,
  CAA: 257,
};

/** What "All records" asks for. SRV and PTR live on special names, so only on request. */
export const ALL_TYPES: RecordType[] = ["A", "AAAA", "CNAME", "MX", "NS", "TXT", "SOA", "CAA"];
const VALID_TYPES = new Set<string>(Object.keys(TYPE_CODES));

export interface Resolver {
  id: string;
  name: string;
  ip: string;
  url: string;
  /** Cloudflare returns TXT data as quoted character-strings, Google as plain text. */
  quotedTxt: boolean;
}

export const RESOLVERS: Resolver[] = [
  {
    id: "cloudflare",
    name: "Cloudflare",
    ip: "1.1.1.1",
    url: "https://cloudflare-dns.com/dns-query",
    quotedTxt: true,
  },
  {
    id: "google",
    name: "Google Public DNS",
    ip: "8.8.8.8",
    url: "https://dns.google/resolve",
    quotedTxt: false,
  },
];

const TIMEOUT_MS = 4000;

// ── Names ────────────────────────────────────────────────────────────────────

const LABEL_RE = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;
const TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

export type NameError = "empty" | "too_long" | "invalid";

/** The reverse-lookup name of an IPv4 or IPv6 address, or null. */
export function reverseName(ip: string): string | null {
  const kind = isIP(ip);
  if (kind === 4) return `${ip.split(".").reverse().join(".")}.in-addr.arpa`;
  if (kind !== 6) return null;
  let text = ip.toLowerCase();
  const v4 = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const [a, b, c, d] = v4[1].split(".").map(Number);
    const hex = (x: number, y: number) => ((x << 8) | y).toString(16);
    text = `${text.slice(0, -v4[1].length)}${hex(a, b)}:${hex(c, d)}`;
  }
  const [head, tail] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const fill = tail === undefined ? [] : Array(8 - left.length - right.length).fill("0");
  const groups = [...left, ...fill, ...right];
  const nibbles = groups.map((g) => g.padStart(4, "0")).join("");
  return `${nibbles.split("").reverse().join(".")}.ip6.arpa`;
}

/**
 * The ASCII name to query, or why there is none. Accepts Unicode (IDN) names,
 * punycode, underscore labels (_dmarc, selector._domainkey, _sip._tcp) and IP
 * addresses, which become their PTR name.
 */
export function normalizeName(
  raw: string,
): { ok: true; name: string; ptr: boolean } | { ok: false; error: NameError } {
  const text = raw.trim().replace(/\.$/, "");
  if (!text) return { ok: false, error: "empty" };
  const bare = text.replace(/^\[(.*)\]$/, "$1");
  const reversed = reverseName(bare);
  if (reversed) return { ok: true, name: reversed, ptr: true };
  if (text.length > 1000) return { ok: false, error: "too_long" };
  const name = domainToASCII(text.toLowerCase());
  if (!name) return { ok: false, error: "invalid" };
  if (name.length > 253) return { ok: false, error: "too_long" };
  const labels = name.split(".");
  if (labels.length < 2) return { ok: false, error: "invalid" };
  if (labels.some((l) => l.length > 63)) return { ok: false, error: "too_long" };
  const tld = labels[labels.length - 1];
  if (!TLD_RE.test(tld) || !labels.every((l) => LABEL_RE.test(l))) {
    return { ok: false, error: "invalid" };
  }
  return { ok: true, name, ptr: false };
}

// ── Record data ──────────────────────────────────────────────────────────────

const stripDot = (name: string) => (name.length > 1 ? name.replace(/\.$/, "") : name);

/** `"v=DKIM1; k=rsa; p=MIIB" "IjANBg"` → the joined text, escapes decoded. */
export function joinCharacterStrings(data: string): string {
  if (!data.startsWith('"')) return data;
  const bytes: number[] = [];
  const enc = new TextEncoder();
  let inside = false;
  for (let i = 0; i < data.length; i++) {
    const ch = data[i];
    if (!inside) {
      if (ch === '"') inside = true;
      continue;
    }
    if (ch === '"') {
      inside = false;
      continue;
    }
    if (ch === "\\" && i + 1 < data.length) {
      const dec = data.slice(i + 1, i + 4);
      if (/^\d{3}$/.test(dec)) {
        bytes.push(Number(dec) & 0xff);
        i += 3;
      } else {
        bytes.push(...enc.encode(data[i + 1]));
        i += 1;
      }
      continue;
    }
    bytes.push(...enc.encode(ch));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** RFC 3597 `\# 19 00 05 69 73 73 75 65 …` CAA data → `0 issue "pki.goog"`. */
function decodeGenericCaa(data: string): string {
  const hex = data.replace(/^\\#\s+\d+\s*/, "").replace(/\s+/g, "");
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) return data;
  const b = hex.match(/../g)?.map((h) => Number.parseInt(h, 16)) ?? [];
  if (b.length < 2 || b.length < 2 + b[1]) return data;
  const tag = String.fromCharCode(...b.slice(2, 2 + b[1]));
  const value = new TextDecoder().decode(new Uint8Array(b.slice(2 + b[1])));
  return `${b[0]} ${tag} "${value}"`;
}

/** One answer's data in the form the page shows: names without the root dot. */
export function formatData(type: RecordType, data: string, quotedTxt: boolean): string {
  const d = data.trim();
  switch (type) {
    case "TXT":
      return quotedTxt ? joinCharacterStrings(d) : d;
    case "CNAME":
    case "NS":
    case "PTR":
      return stripDot(d);
    case "MX":
    case "SRV": {
      const parts = d.split(/\s+/);
      parts[parts.length - 1] = stripDot(parts[parts.length - 1]);
      return parts.join(" ");
    }
    case "SOA": {
      const parts = d.split(/\s+/);
      if (parts.length >= 2) {
        parts[0] = stripDot(parts[0]);
        parts[1] = stripDot(parts[1]);
      }
      return parts.join(" ");
    }
    case "CAA":
      return d.startsWith("\\#") ? decodeGenericCaa(d) : d;
    default:
      return d;
  }
}

// ── Asking the resolvers ─────────────────────────────────────────────────────

interface DohAnswer {
  name: string;
  type: number;
  TTL: number;
  data: string;
}

/** What one resolver said about one name and type. */
export interface ResolverReply {
  rcode: number;
  records: { value: string; ttl: number }[];
}

type FetchFn = typeof fetch;

export async function ask(
  resolver: Resolver,
  name: string,
  type: RecordType,
  fetchFn: FetchFn = fetch,
): Promise<ResolverReply | null> {
  try {
    const url = `${resolver.url}?name=${encodeURIComponent(name)}&type=${type}`;
    const res = await fetchFn(url, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { Status?: unknown; Answer?: unknown };
    if (typeof body.Status !== "number") return null;
    const answers = Array.isArray(body.Answer) ? (body.Answer as DohAnswer[]) : [];
    const code = TYPE_CODES[type];
    const records = answers
      .filter((a) => a && a.type === code && typeof a.data === "string")
      .map((a) => ({
        value: formatData(type, a.data, resolver.quotedTxt),
        ttl: Number.isFinite(a.TTL) ? a.TTL : 0,
      }));
    if (type === "MX" || type === "SRV") {
      const num = (v: string) => Number.parseInt(v, 10) || 0;
      records.sort((a, b) => num(a.value) - num(b.value) || a.value.localeCompare(b.value));
    }
    return { rcode: body.Status, records };
  } catch {
    return null;
  }
}

export interface DnsResult {
  type: RecordType;
  records: string[];
  ttls: number[];
  /** The resolver the records come from (the second one when the first did not answer). */
  from: string;
  /** The second resolver's records, when they differ from the first's. */
  other?: string[];
}

export interface DnsResponse {
  domain: string;
  /** NOERROR: the name exists; NXDOMAIN: it does not; SERVFAIL: no usable answer at all. */
  status: "NOERROR" | "NXDOMAIN" | "SERVFAIL";
  resolvers: { id: string; name: string; ip: string }[];
  results: DnsResult[];
  /** Types no resolver could answer (timeout, SERVFAIL, REFUSED). */
  failed: RecordType[];
}

const sameSet = (a: string[], b: string[]) => {
  if (a.length !== b.length) return false;
  const x = [...a].sort();
  const y = [...b].sort();
  return x.every((v, i) => v === y[i]);
};

export async function lookup(
  name: string,
  types: RecordType[],
  fetchFn: FetchFn = fetch,
  resolvers: Resolver[] = RESOLVERS,
): Promise<DnsResponse> {
  const perType = await Promise.all(
    types.map(async (type) => ({
      type,
      replies: await Promise.all(resolvers.map((r) => ask(r, name, type, fetchFn))),
    })),
  );
  const results: DnsResult[] = [];
  const failed: RecordType[] = [];
  let answered = 0;
  let nxdomain = 0;
  for (const { type, replies } of perType) {
    // rcode 0 NOERROR and 3 NXDOMAIN are answers; 2 SERVFAIL, 5 REFUSED are not.
    const usable = replies.map((r) => (r && (r.rcode === 0 || r.rcode === 3) ? r : null));
    const primary = usable.findIndex((r) => r !== null);
    if (primary < 0) {
      failed.push(type);
      continue;
    }
    answered++;
    const main = usable[primary] as ResolverReply;
    if (main.rcode === 3) nxdomain++;
    const values = main.records.map((r) => r.value);
    const second = usable.find((r, i) => i !== primary && r !== null) ?? null;
    const otherValues = second?.records.map((r) => r.value) ?? null;
    const differs = otherValues !== null && !sameSet(values, otherValues);
    if (values.length === 0 && !differs) continue;
    const result: DnsResult = {
      type,
      records: values,
      ttls: main.records.map((r) => r.ttl),
      from: resolvers[primary].id,
    };
    if (differs) result.other = otherValues as string[];
    results.push(result);
  }
  const status = answered === 0 ? "SERVFAIL" : nxdomain === answered ? "NXDOMAIN" : "NOERROR";
  return {
    domain: name,
    status,
    resolvers: resolvers.map(({ id, name: n, ip }) => ({ id, name: n, ip })),
    results,
    failed,
  };
}

// ── Route ────────────────────────────────────────────────────────────────────

const ERRORS: Record<NameError, string> = {
  empty: "domain parameter is required",
  too_long: "Domain name is too long",
  invalid: "Invalid domain name",
};

export const dnsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { domain?: string; type?: string } }>(
    "/dns",
    {
      schema: {
        querystring: {
          type: "object",
          properties: {
            domain: { type: "string", maxLength: 1000 },
            type: { type: "string", maxLength: 10 },
          },
        },
      },
    },
    async (request, reply) => {
      const checked = normalizeName(request.query.domain ?? "");
      if (!checked.ok) {
        return reply.code(400).send({ error: ERRORS[checked.error], code: checked.error });
      }
      const typeParam = request.query.type?.toUpperCase();
      const types: RecordType[] = checked.ptr
        ? ["PTR"]
        : typeParam && VALID_TYPES.has(typeParam)
          ? [typeParam as RecordType]
          : ALL_TYPES;
      return lookup(checked.name, types);
    },
  );
};
