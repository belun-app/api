# belun.app API

The server side of [belun.app](https://belun.app). Almost every tool on belun.app runs in
the browser; three of them need a server, as does the "Report a problem" form under every
tool, and this repository is all of its code:

| Endpoint | Tool | What it does |
| --- | --- | --- |
| `GET /api/dns?domain=…&type=…` | [DNS Lookup](https://belun.app/dev/dns-lookup/) | Asks Cloudflare and Google Public DNS (DNS-over-HTTPS) for A, AAAA, CNAME, MX, NS, TXT, SOA, CAA, SRV or PTR records, with TTL and NXDOMAIN |
| `POST /api/grammar-check` | [Grammar Checker](https://belun.app/text/grammar-checker/) | Runs [Harper](https://github.com/Automattic/harper) on up to 20,000 characters |
| `GET /api/webhook/new`, `GET /api/webhook/:id`, `POST /api/webhook/:id/clear`, `POST /api/webhook/:id/response`, `* /hook/:id`, `* /hook/:id/*` | [Webhook Tester](https://belun.app/dev/webhook-tester/) | Temporary request bins held in memory |
| `POST /api/feedback` | "Report a problem" under every tool | Sends the message to the owner's Telegram; not stored |
| `GET /version` | | The commit and build this server runs |

The page [What is sent to the server](https://belun.app/privacy/server/) lists every
belun.app tool that sends anything off the device, including the ones that do not use
this server.

## What the server keeps

- **No request log.** The process writes nothing for normal traffic. Its logger
  (`src/logger.ts`) drops every `info` and `warn` line, which is where Fastify logs
  requests, and turns `error` lines into a fixed set of fields: the error's class,
  code and stack frames, the route pattern (`/api/webhook/:id`, never the URL), the
  method and the status. URLs, query strings, headers, bodies and client addresses are
  never written. `src/logging.test.ts` sends requests with marked values to every
  route and fails if any of them appears in the output.
- **DNS lookup:** nothing. The server asks Cloudflare (1.1.1.1) and Google Public DNS
  (8.8.8.8) over DNS-over-HTTPS and sends the answer back in the response. Both see the
  domain, with the server's address, not yours.
- **Grammar check:** nothing. The text is checked in memory and dropped when the
  response is sent.
- **Webhook bins:** in memory only, never on disk, and gone when the process restarts.
  For each request sent to a bin's `/hook/:id` URL (or a path below it) the bin keeps
  the method, the path with its query string, up to 64 headers (each cut to 1,024
  characters), the first 256 KB of the body, the body size, the sender's IP address,
  the time and the status code it answered with. A bin keeps the last 30 requests and
  the status code it is set to answer with. A bin expires 2 hours after its last use
  (created, read, cleared or sent to) and 24 hours after it was created at the latest,
  and an expired bin is deleted within 5 minutes. At most 400 bins and about 48 MB of
  captured data exist at once; the oldest bins are deleted first when either limit is
  reached. Bodies over 1 MB are refused. Anyone who knows a bin's id can read it.
- **Feedback form** (`POST /api/feedback`, the "Report a problem" button on belun.app):
  the message goes to the owner's Telegram chat through the Bot API, as plain text, and
  is not stored; the visitor's IP address is not passed on. Against spam the server
  keeps, in memory, a count of messages per IP address and a fingerprint of each message,
  both as SHA-256 with a random salt; every 24 hours the salt is replaced and all counts
  are dropped (`src/routes/feedback.ts`). The bot token and chat id come from `.env` on
  the server (`src/telegram.ts`), never from this repository.
- **Rate limits:** a counter per IP address and route, in memory, deleted when its
  one-minute window is over (checked every minute), so an address is held for at most
  two minutes after its last request (`src/plugins/rate-limit.ts`).

In front of the process are nginx (`deploy/nginx`, with its own README on what it
logs: no access log, errors at `crit` only) and Cloudflare, which terminates TLS and
sees every request; see the page linked above for what that means.

## Checking the running server against this source

`GET https://api.belun.app/version` returns:

```json
{
  "commit": "<commit of this repository>",
  "buildDate": "<time of the build>",
  "bundleSha256": "<SHA-256 of the dist/index.js the server runs>",
  "repository": "https://github.com/belun-app/api"
}
```

`commit` and `buildDate` are written into the bundle at build time; `bundleSha256` is
computed by the server from its own file when it starts. To compare with a build of
your own:

```sh
git clone https://github.com/belun-app/api && cd api
npm run verify            # Node 22 or later
```

`scripts/verify.mjs` fetches `/version`, checks out that commit in a temporary
worktree, runs `npm ci` and builds with the same `BUILD_COMMIT` and `BUILD_DATE`, and
compares the SHA-256 of the result with `bundleSha256`. The same steps by hand:

```sh
git checkout <commit>
npm ci
BUILD_COMMIT=<commit> BUILD_DATE=<buildDate> npm run build
sha256sum dist/index.js
```

The bundle contains only the code of this repository; the runtime dependencies are
installed on the server from `package-lock.json` with `npm ci --omit=dev`.

What this does and does not show: a matching hash means the server reports running a
file identical to your build. The report comes from the server itself, so it is a
consistency check, not a proof; the nginx and Cloudflare settings cannot be checked
from the outside at all. If a hash does not match, please open an issue.

## Running it

```sh
npm ci
npm run dev        # http://127.0.0.1:3001
npm test
npm run build && npm start
```

`PORT` and `HOST` set the address (default `127.0.0.1:3001`). The server is meant to
sit behind nginx on the same machine: the rate limiter trusts the `X-Real-IP` header,
which is only safe when nothing but nginx can reach the port.

## Layout

- `src/app.ts` routes and hooks; `src/index.ts` starts the server
- `src/routes/` the three services
- `src/plugins/rate-limit.ts` per-IP, per-route limits
- `src/logger.ts` the only output of the process
- `src/version.ts` `GET /version`
- `deploy/nginx/`, `deploy/logrotate.d/` copies of the live server configuration

## How changes reach this repository

The code is developed in the private belun.app source tree and exported here; a
release of the server is built from a commit of this repository. Issues and pull
requests are welcome; an accepted pull request is applied in the source tree and comes
back with the next export. See [CONTRIBUTING.md](CONTRIBUTING.md) and, for security
problems, [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
