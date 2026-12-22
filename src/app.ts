import cors from "@fastify/cors";
import Fastify, { type FastifyInstance } from "fastify";
import { type ApiLogger, createLogger } from "./logger.js";
import { registerRateLimit } from "./plugins/rate-limit.js";
import { dnsRoutes } from "./routes/dns.js";
import { type FeedbackGate, type SendFeedback, feedbackRoutes } from "./routes/feedback.js";
import { type GrammarRouteOptions, grammarRoutes } from "./routes/grammar.js";
import { webhookRoutes } from "./routes/webhook.js";
import { telegramFromEnv } from "./telegram.js";
import { buildInfo } from "./version.js";

export interface AppOptions {
  /** Where log lines go; tests pass a collector. Defaults to stderr. */
  logger?: ApiLogger;
  /** How feedback is delivered; defaults to Telegram from the environment (telegram.ts). */
  sendFeedback?: SendFeedback | null;
  /** Daily feedback counters; tests pass one with a fake clock. */
  feedbackGate?: FeedbackGate;
  /** The grammar route's checker and failure handler; tests pass fakes. Defaults to Harper. */
  grammar?: GrammarRouteOptions;
}

export async function buildApp(options: AppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    // No request log: see logger.ts for the only lines this server ever writes.
    loggerInstance: options.logger ?? createLogger(),
    disableRequestLogging: true,
  });

  // Requests that fail inside the server (status 500 and up) leave one line: the
  // error's class, code and stack frames, the route pattern and the method. The URL,
  // query string, headers, body and client address are not passed to the logger.
  app.addHook("onError", async (request, _reply, error) => {
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    if (status < 500) return;
    request.log.error(
      { err: error, route: request.routeOptions.url, method: request.method, status },
      "request failed",
    );
  });

  // belun.app, and the site served from this machine on any port (astro dev and
  // preview, and the browser QA, which starts a preview on a free port). No route
  // uses cookies or credentials, so a loopback origin gains nothing a script lacks.
  await app.register(cors, {
    origin: ["https://belun.app", /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/],
    methods: ["GET", "POST"],
  });

  await registerRateLimit(app);

  await app.register(dnsRoutes, { prefix: "/api" });
  await app.register(grammarRoutes, { prefix: "/api", ...options.grammar });
  const send = options.sendFeedback === undefined ? telegramFromEnv() : options.sendFeedback;
  await app.register(feedbackRoutes, { prefix: "/api", send, gate: options.feedbackGate });
  await app.register(webhookRoutes);

  // `feedback` says whether delivery is configured, so a deploy can be checked without a POST.
  app.get("/", async () => ({
    service: "belun.app API",
    version: "0.0.1",
    feedback: send !== null,
  }));

  // The commit of the public source this server was built from; see the README for
  // how to compare it with a build of your own.
  app.get("/version", async () => buildInfo());

  return app;
}
