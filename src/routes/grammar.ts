import type { FastifyPluginAsync } from "fastify";
import { Dialect, LocalLinter } from "harper.js";
import { binary } from "harper.js/binary";

interface GrammarIssue {
  message: string;
  offset: number;
  length: number;
  suggestion: string;
  category: "grammar" | "style" | "punctuation";
}

function toCategory(kindPretty: string): "grammar" | "style" | "punctuation" {
  const k = kindPretty.toLowerCase();
  if (k.includes("punctuation")) return "punctuation";
  if (k.includes("style") || k.includes("readability")) return "style";
  return "grammar";
}

let linterInstance: LocalLinter | null = null;

function getLinter(): LocalLinter {
  if (!linterInstance) {
    linterInstance = new LocalLinter({ binary, dialect: Dialect.American });
  }
  return linterInstance;
}

export const grammarRoutes: FastifyPluginAsync = async (app) => {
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

      try {
        const linter = getLinter();
        const lints = await linter.lint(text, { language: "plaintext" });

        const issues: GrammarIssue[] = lints.map((lint) => {
          const span = lint.span();
          const suggestions = lint.suggestions();
          const first = suggestions[0];
          const suggestion = first ? (first.get_replacement_text() ?? "") : "";

          return {
            message: lint.message(),
            offset: span.start,
            length: span.end - span.start,
            suggestion,
            category: toCategory(lint.lint_kind_pretty()),
          };
        });

        return { issues, issueCount: issues.length };
      } catch (err) {
        // The logger keeps the error's class and stack frames, never its message or the text.
        app.log.error({ err, route: "/api/grammar-check" }, "harper lint failed");
        return reply.code(500).send({ error: "Grammar check failed" });
      }
    },
  );
};
