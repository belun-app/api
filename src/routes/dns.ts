import * as dns from "node:dns/promises";
import type { FastifyPluginAsync } from "fastify";

type RecordType = "A" | "AAAA" | "MX" | "TXT" | "CNAME" | "NS";

interface DnsResult {
  type: RecordType;
  records: string[];
}

const ALL_TYPES: RecordType[] = ["A", "AAAA", "MX", "TXT", "CNAME", "NS"];
const VALID_TYPES = new Set<RecordType>(ALL_TYPES);
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

function isValidDomain(domain: string): boolean {
  return DOMAIN_RE.test(domain) && domain.length <= 253;
}

async function resolveType(domain: string, type: RecordType): Promise<DnsResult | null> {
  try {
    switch (type) {
      case "A":
        return { type, records: await dns.resolve4(domain) };
      case "AAAA":
        return { type, records: await dns.resolve6(domain) };
      case "MX": {
        const mx = await dns.resolveMx(domain);
        return {
          type,
          records: mx
            .sort((a, b) => a.priority - b.priority)
            .map((r) => `${r.priority} ${r.exchange}`),
        };
      }
      case "TXT": {
        const txt = await dns.resolveTxt(domain);
        return { type, records: txt.map((chunks) => chunks.join("")) };
      }
      case "CNAME":
        return { type, records: await dns.resolveCname(domain) };
      case "NS":
        return { type, records: await dns.resolveNs(domain) };
    }
  } catch {
    return null;
  }
}

export const dnsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { domain?: string; type?: string } }>(
    "/dns",
    {
      schema: {
        querystring: {
          type: "object",
          properties: {
            domain: { type: "string", maxLength: 253 },
            type: { type: "string", maxLength: 10 },
          },
        },
      },
    },
    async (request, reply) => {
      const domain = request.query.domain?.trim().toLowerCase().replace(/\.$/, "");
      const typeParam = request.query.type?.toUpperCase() as RecordType | undefined;

      if (!domain) {
        return reply.code(400).send({ error: "domain parameter is required" });
      }
      if (!isValidDomain(domain)) {
        return reply.code(400).send({ error: "Invalid domain name" });
      }

      const types: RecordType[] = typeParam && VALID_TYPES.has(typeParam) ? [typeParam] : ALL_TYPES;

      const results = (await Promise.all(types.map((t) => resolveType(domain, t)))).filter(
        (r): r is DnsResult => r !== null && r.records.length > 0,
      );

      return { domain, results };
    },
  );
};
