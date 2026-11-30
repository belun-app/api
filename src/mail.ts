import nodemailer from "nodemailer";
import type { SendMail } from "./routes/feedback.js";

/**
 * The feedback mailer, configured from the environment (the server reads `.env` in its
 * working directory at start, see index.ts):
 *
 *   SMTP_HOST, SMTP_PORT (465 = TLS, 587 = STARTTLS), SMTP_USER, SMTP_PASS
 *   FEEDBACK_TO    where messages go (default hello@belun.app)
 *   FEEDBACK_FROM  the From address (default SMTP_USER)
 *
 * Without SMTP_HOST, SMTP_USER and SMTP_PASS it returns null and the feedback route
 * answers 503, so a missing setting never loses a message silently.
 */
export function mailerFromEnv(env: NodeJS.ProcessEnv = process.env): SendMail | null {
  const host = env.SMTP_HOST;
  const user = env.SMTP_USER;
  const pass = env.SMTP_PASS;
  if (!host || !user || !pass) return null;
  const port = Number(env.SMTP_PORT ?? 465);
  const to = env.FEEDBACK_TO || "hello@belun.app";
  const from = env.FEEDBACK_FROM || user;
  const transport = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    // On 587 the login must not go out unencrypted if STARTTLS is stripped.
    requireTLS: port !== 465,
    auth: { user, pass },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  return async (mail) => {
    await transport.sendMail({
      from: { name: "belun.app feedback", address: from },
      to,
      subject: mail.subject,
      text: mail.text,
      ...(mail.replyTo ? { replyTo: mail.replyTo } : {}),
    });
  };
}
