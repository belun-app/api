# Security policy

## Supported versions

Only the code that runs on api.belun.app, the latest commit on `main`, gets fixes.
`GET https://api.belun.app/version` names the commit that is live.

## Scope

In scope and welcome:

- anything that makes the server keep or write data it should not: a request detail
  in its output, a bin that outlives its limits, a rate-limit counter that is not
  deleted;
- reading or changing another user's webhook bin without its id;
- crashes, hangs or unbounded memory use caused by a request (the DNS, grammar and
  webhook endpoints all take input from anyone);
- a mismatch between `GET /version` and a build of the reported commit (see the
  README).

Out of scope: volumetric denial of service (Cloudflare and nginx limits handle that),
and the fact that a webhook bin can be read by anyone who has its id, which is how the
tool works.

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's private vulnerability
reporting: open the **Security** tab of this repository and choose **Report a
vulnerability** (direct link:
<https://github.com/belun-app/api/security/advisories/new>).

Do not open a public issue for a security problem.

You should get a first reply within 7 days. Once a fix is live, the advisory is
published with credit to the reporter unless you ask otherwise.
