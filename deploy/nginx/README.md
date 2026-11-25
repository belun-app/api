# nginx for api.belun.app

Copies of the live nginx config of the API server. The paths mirror `/etc/nginx/`;
`../logrotate.d/` mirrors `/etc/logrotate.d/`. Edit here, copy to the server, run
`nginx -t`, then `systemctl reload nginx`.

## What nginx records

Nothing about normal traffic.

- **No access log.** Both `server` blocks of `sites-available/api.belun.app` set
  `access_log off`, so no line is written for any request: no address, URL, query
  string, user agent or time.
- **Error log at `crit`.** `error_log /var/log/nginx/api.belun.app.error crit` takes
  only messages of level `crit`, `alert` and `emerg`. What happens in normal operation
  is logged at lower levels and therefore not written:
  - a request rejected by the rate limit (429): `limit_req` logs it at `error`, a
    delayed one at `warn`;
  - the API being down or slow (502, 504): `error`;
  - clients that close the connection, time out or send a malformed request, and most
    TLS handshake failures: `info`.

  A `crit` line means nginx itself failed: no space left on disk, too many open files,
  a TLS library error it does not recognise. Such a line names the client address of
  the connection and, when the failure happened while a request was being handled, the
  request line (method, path with query string, protocol), the `Host` header and the
  `Referer` header if there was one. For a
  request that came through Cloudflare the client address is the visitor's address
  (taken from `CF-Connecting-IP`); before nginx has read a request it is the address
  of the Cloudflare edge or of whoever connected directly.
- **Retention.** `../logrotate.d/api.belun.app` rotates that file daily and keeps six
  old files, so a line is deleted about seven days after it was written.
- **What stays in the main log.** Events that happen before nginx knows which site a
  connection is for (for example a broken TLS handshake on a connection that never
  says which host it wants) go to the server's main error log,
  `/var/log/nginx/error.log`, at its own level. At that point nginx knows only the
  address of the TCP peer, which for belun.app traffic is a Cloudflare edge address.

The API process behind nginx writes no request log either; see `src/logger.ts` of the
API for the only lines it writes.

## How the API is protected

From the outside in:

1. **Cloudflare proxy.** `api.belun.app` is a proxied DNS record, so DDoS
   protection and TLS happen at Cloudflare. A rate limiting rule
   ("api.belun.app per-IP flood limit") blocks an IP for 10 s after 50 requests
   in 10 s.
2. **Cloudflare only.** `snippets/cloudflare-only.conf` returns 403 to any
   connection that does not come from a Cloudflare range. The check uses
   `$realip_remote_addr` (the TCP peer). `allow`/`deny` cannot be used here:
   they would see the visitor address that real_ip has already substituted.
3. **Visitor IP.** `snippets/cloudflare-realip.conf` takes the visitor address
   from `CF-Connecting-IP`, trusted only on Cloudflare connections. nginx passes
   it to the API as `X-Real-IP`.
4. **nginx limit.** `conf.d/belun-api-limits.conf` allows 10 r/s per visitor IP
   with a burst of 40, and returns 429 above that. The counters live in a 10 MB
   shared memory zone; nothing is written to disk.
5. **API limits.** The API's `src/plugins/rate-limit.ts` sets a per-route budget
   per IP. The API listens on 127.0.0.1 only, so the `X-Real-IP` header can be
   trusted.

Cloudflare ranges change rarely. Refresh them from https://www.cloudflare.com/ips/
in both snippets and in the `geo` block.

## TLS

Renewal uses certbot's webroot authenticator, with `/var/www/letsencrypt` served at
`/.well-known/acme-challenge/`, so it keeps working behind the proxy. Test it with
`certbot renew --cert-name api.belun.app --dry-run`. Without a TTY, certbot first
waits a random delay of up to about 8 minutes.

## Applying a change

```sh
sudo cp sites-available/api.belun.app /etc/nginx/sites-available/
sudo cp ../logrotate.d/api.belun.app /etc/logrotate.d/
sudo nginx -t && sudo systemctl reload nginx
sudo logrotate --debug /etc/logrotate.d/api.belun.app   # dry run of the new rule
```
