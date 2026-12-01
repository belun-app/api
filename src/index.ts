import { existsSync } from "node:fs";
import { buildApp } from "./app.js";

// Settings that must not be in the public repository (the Telegram bot token for
// feedback, see telegram.ts) live in .env in the working directory on the server.
if (existsSync(".env")) process.loadEnvFile(".env");

const app = await buildApp();

// A crash goes through the same logger, so even then only the error's class, code and
// stack frames are written (Node's own crash report would print the message).
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (err) => {
    app.log.fatal({ err }, event);
    process.exit(1);
  });
}

const PORT = Number(process.env.PORT ?? 3001);
// Only nginx on the same machine may reach the API: binding to loopback keeps
// the port closed to the internet, so nobody can bypass nginx, Cloudflare and
// the X-Real-IP header the rate limiter trusts.
const HOST = process.env.HOST ?? "127.0.0.1";

try {
  await app.listen({ port: PORT, host: HOST });
} catch (err) {
  app.log.fatal({ err }, "could not start");
  process.exit(1);
}
