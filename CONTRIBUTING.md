# Contributing

Thanks for taking the time to help. Bug reports, privacy findings and small fixes are
the most useful contributions.

## Reporting a bug

Open an issue with the endpoint, the request you sent (method, path, body), the
response you got and what you expected. If the problem is that the live server and this
source differ, include the output of `npm run verify`.

Security problems: please do not open a public issue; see [SECURITY.md](SECURITY.md).

## Pull requests

1. Open an issue first for anything larger than a small fix, so we can agree on the
   approach before you spend time on it.
2. Add or update tests next to the code (`src/**/*.test.ts`, Node's built-in test
   runner).
3. Run the checks locally (Node 22 or later):

   ```sh
   npm ci
   npm run lint
   npm run typecheck
   npm test
   npm run build
   ```

Ground rules:

- The server keeps nothing it does not need, and says so. A change that stores or logs
  anything new, or keeps something longer, must update the README section "What the
  server keeps" in the same pull request.
- Nothing about a request (URL, query string, headers, body, client address) may reach
  the logger. `src/logging.test.ts` checks this for every route; a new route gets a
  case there.
- New runtime dependencies only when there is no reasonable way around it.
- Code, comments and messages are in English.

## How changes reach this repository

The code is developed in the private belun.app source tree and exported here. An
accepted pull request is applied there and comes back with the next export; you are
credited in the commit. Dependabot updates are merged here as usual.

## Code of conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).
