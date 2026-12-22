import type { FastifyPluginAsync } from "fastify";
import { Dialect, LocalLinter, SuggestionKind } from "harper.js";
import { binary } from "harper.js/binary";

export interface GrammarIssue {
  message: string;
  offset: number;
  length: number;
  suggestion: string;
  category: "grammar" | "style" | "punctuation";
}

/**
 * The longest run of letters, digits and apostrophes the route passes to Harper, in code
 * points. Harper 2.0.0 panics (`unreachable`) on a run of a few thousand ("Token: " + 3,000
 * letters, or 1,800 letters and digits); after a panic its WebAssembly instance, which is one per
 * process, fails on every text with a word it does not know. English words stay under 50.
 * The web page checks the same bound before it sends a text.
 */
export const GRAMMAR_MAX_RUN = 300;

const RUN = /[\p{L}\p{M}\p{N}'’]+/gu;

/** The first run longer than `max`, with its length in code points; null when there is none. */
export function findLongRun(text: string, max = GRAMMAR_MAX_RUN): { length: number } | null {
  for (const m of text.matchAll(RUN)) {
    if (m[0].length <= max) continue;
    let n = 0;
    for (const _ of m[0]) n++;
    if (n > max) return { length: n };
  }
  return null;
}

function toCategory(kindPretty: string): "grammar" | "style" | "punctuation" {
  const k = kindPretty.toLowerCase();
  if (k.includes("punctuation")) return "punctuation";
  if (k.includes("style") || k.includes("readability")) return "style";
  return "grammar";
}

/** Harper's own length remark starts at this many words; the route keeps the same bound. */
export const LONG_SENTENCE_WORDS = 40;

const WORD = /[\p{L}\p{N}][\p{L}\p{M}\p{N}'’-]*/gu;

/**
 * "This sentence is N words long." for each sentence over LONG_SENTENCE_WORDS words.
 * Harper's LongSentences rule is off in the route: its remark covers the whole sentence and
 * Harper's overlap removal then drops every other issue inside it, and Harper ends a sentence
 * only at . ! ? or a blank line, so a list or a message written line by line was one "sentence"
 * and came back as a single length remark. Here a line break also ends a sentence.
 */
export function longSentenceIssues(text: string): GrammarIssue[] {
  const out: GrammarIssue[] = [];
  const re = /[^\n.!?…]+(?:[.!?…]+["'”’)\]]*|(?=\n)|$)/g;
  for (const m of text.matchAll(re)) {
    const raw = m[0];
    const lead = raw.length - raw.trimStart().length;
    const body = raw.trim();
    if (!body) continue;
    const words = body.match(WORD)?.length ?? 0;
    if (words <= LONG_SENTENCE_WORDS) continue;
    out.push({
      message: `This sentence is ${words} words long.`,
      offset: (m.index ?? 0) + lead,
      length: body.length,
      suggestion: "",
      category: "style",
    });
  }
  return out;
}

let linterInstance: LocalLinter | null = null;

/** Harper's issues for a text, with the first suggestion of each. */
async function harperCheck(text: string): Promise<GrammarIssue[]> {
  if (!linterInstance) {
    const linter = new LocalLinter({ binary, dialect: Dialect.American });
    await linter.setLintConfig({ ...(await linter.getLintConfig()), LongSentences: false });
    linterInstance = linter;
  }
  const lints = await linterInstance.lint(text, { language: "plaintext" });
  const issues = lints.map((lint): GrammarIssue => {
    const span = lint.span();
    const first = lint.suggestions()[0];
    // The text that replaces the span: an "insert after" suggestion ("However" + ",")
    // carries only the inserted text, which would delete the word it follows.
    const inserted = first ? (first.get_replacement_text() ?? "") : "";
    const suggestion =
      first?.kind() === SuggestionKind.InsertAfter
        ? text.slice(span.start, span.end) + inserted
        : inserted;
    return {
      message: lint.message(),
      offset: span.start,
      length: span.end - span.start,
      suggestion,
      category: toCategory(lint.lint_kind_pretty()),
    };
  });
  return [...issues, ...longSentenceIssues(text)].sort((a, b) => a.offset - b.offset);
}

/** Ends the process once the answer is out; pm2 (see release-backend.sh) starts a new one. */
function exitForRestart(): void {
  setTimeout(() => process.exit(1), 200);
}

export interface GrammarRouteOptions {
  /** Checks a text; tests pass a fake. Defaults to Harper. */
  check?: (text: string) => Promise<GrammarIssue[]>;
  /**
   * Called once after the check throws. A failed Harper call can not be undone inside the
   * process: a new LocalLinter, or a new BinaryModule, reuses the same broken WebAssembly
   * instance. So the default ends the process and lets pm2 load a fresh one.
   */
  onCheckFailure?: () => void;
}

export const grammarRoutes: FastifyPluginAsync<GrammarRouteOptions> = async (app, opts) => {
  const check = opts.check ?? harperCheck;
  const onCheckFailure = opts.onCheckFailure ?? exitForRestart;
  /** Set after a failure: nothing more is sent to the broken instance until the restart. */
  let broken = false;

  app.post<{ Body: { text?: string } }>(
    "/grammar-check",
    {
      schema: {
        body: {
          type: "object",
          properties: {
            text: { type: "string", maxLength: 20000 },
          },
        },
      },
    },
    async (request, reply) => {
      const text = (request.body as { text?: string })?.text ?? "";

      if (!text.trim()) {
        return { issues: [], issueCount: 0 };
      }

      const run = findLongRun(text);
      if (run) {
        return reply.code(400).send({
          error: `The text has an unbroken run of ${run.length} letters and digits; the limit is ${GRAMMAR_MAX_RUN}.`,
          code: "long-run",
          maxRun: GRAMMAR_MAX_RUN,
        });
      }

      if (broken) {
        return reply.code(503).send({ error: "Grammar check is restarting" });
      }

      try {
        const issues = await check(text);
        return { issues, issueCount: issues.length };
      } catch (err) {
        // The logger keeps the error's class and stack frames, never its message or the text.
        app.log.fatal({ err, route: "/api/grammar-check" }, "harper lint failed, restarting");
        const first = !broken;
        broken = true;
        await reply.code(500).send({ error: "Grammar check failed" });
        if (first) onCheckFailure();
        return reply;
      }
    },
  );
};
