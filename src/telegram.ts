import type { SendFeedback } from "./routes/feedback.js";

/**
 * Feedback goes to the owner's Telegram through the Bot API (no extra package: Node's
 * fetch). Configured from the environment (the server reads `.env` in its working
 * directory at start, see index.ts):
 *
 *   TG_TOKEN    the bot's token
 *   TG_CHAT_ID  the chat the bot writes to
 *
 * Without both it returns null and the feedback route answers 503, so a missing
 * setting never loses a message silently. The text goes as plain text (no parse_mode),
 * so nothing a visitor writes can turn into formatting or links of the bot's own.
 */
export function telegramFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): SendFeedback | null {
  const botToken = env.TG_TOKEN;
  const chatId = env.TG_CHAT_ID;
  if (!botToken || !chatId) return null;
  return async (message) => {
    const text = [message.subject, "", message.text].join("\n").slice(0, 4096);
    const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15_000),
    });
    // The error carries only the status: the URL holds the token and must not be logged.
    if (!res.ok) throw new TelegramError(res.status);
  };
}

export class TelegramError extends Error {
  readonly code: string;
  constructor(status: number) {
    super(`Telegram answered ${status}`);
    this.name = "TelegramError";
    this.code = `HTTP_${status}`;
  }
}
