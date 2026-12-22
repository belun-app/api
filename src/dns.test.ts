import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "./app.js";
import { createLogger } from "./logger.js";
import { formatData, joinCharacterStrings, normalizeName, reverseName } from "./routes/dns.js";

test("dns: underscore, IDN and punycode names are accepted", () => {
  assert.deepEqual(normalizeName("_dmarc.google.com"), {
    ok: true,
    name: "_dmarc.google.com",
    ptr: false,
  });
  assert.equal(normalizeName("selector1._domainkey.example.com").ok, true);
  assert.equal(normalizeName("_sip._tcp.example.com").ok, true);
  assert.deepEqual(normalizeName("яндекс.рф"), {
    ok: true,
    name: "xn--d1acpjx3f.xn--p1ai",
    ptr: false,
  });
  assert.equal(normalizeName("xn--d1acpjx3f.xn--p1ai").ok, true);
  assert.deepEqual(normalizeName("Example.COM."), {
    ok: true,
    name: "example.com",
    ptr: false,
  });
});

test("dns: bad names get a code the page can explain", () => {
  assert.deepEqual(normalizeName(""), { ok: false, error: "empty" });
  assert.deepEqual(normalizeName("localhost"), { ok: false, error: "invalid" });
  assert.deepEqual(normalizeName("exa mple.com"), { ok: false, error: "invalid" });
  assert.deepEqual(normalizeName(`${"a".repeat(296)}.com`), { ok: false, error: "too_long" });
  assert.deepEqual(normalizeName(`${"a".repeat(64)}.com`), { ok: false, error: "too_long" });
});

test("dns: IP addresses become their PTR names", () => {
  assert.equal(reverseName("8.8.8.8"), "8.8.8.8.in-addr.arpa");
  assert.equal(
    reverseName("2001:db8::1"),
    "1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.b.d.0.1.0.0.2.ip6.arpa",
  );
  assert.equal(reverseName("example.com"), null);
  assert.deepEqual(normalizeName("8.8.8.8"), { ok: true, name: "8.8.8.8.in-addr.arpa", ptr: true });
  assert.equal(normalizeName("[2001:db8::1]").ok, true);
});

test("dns: TXT character strings are joined and names lose the root dot", () => {
  assert.equal(
    joinCharacterStrings('"v=DKIM1; k=rsa; p=MIIB" "IjANBg"'),
    "v=DKIM1; k=rsa; p=MIIBIjANBg",
  );
  assert.equal(joinCharacterStrings('"a\\"b"'), 'a"b');
  assert.equal(joinCharacterStrings("plain text"), "plain text");
  assert.equal(formatData("MX", "10 smtp.google.com.", false), "10 smtp.google.com");
  assert.equal(formatData("MX", "0 .", false), "0 .");
  assert.equal(formatData("CNAME", "target.example.net.", false), "target.example.net");
  assert.equal(formatData("PTR", "dns.google.", false), "dns.google");
});

test("dns: the route answers a bad name with 400 and a code, without asking a resolver", async () => {
  const app = await buildApp({ logger: createLogger(() => {}), sendFeedback: null });
  for (const [domain, code] of [
    ["", "empty"],
    ["localhost", "invalid"],
    [`${"a".repeat(64)}.com`, "too_long"],
  ] as const) {
    const r = await app.inject({
      method: "GET",
      url: `/api/dns?domain=${encodeURIComponent(domain)}`,
    });
    assert.equal(r.statusCode, 400, domain);
    assert.equal(r.json().code, code, domain);
  }
  await app.close();
});
