// The judge_agreement MCP tool: what `coding.sh judge agreement --json` prints, read from the
// labels judge label stored (source judge) and the ones people gave (source human). It writes
// nothing and calls no model. The report and its next steps come from
// src/cli/commands/judge-agreement.ts, so the CLI and the tool give the same fields. On a number
// field (judge extract --type number) the report has kind "number": the mean absolute and signed
// differences and the share within the tolerance, in place of kappa.
import type { ToolCtx } from "../mcp/tools.ts";
import { ToolError, type ToolDef } from "../mcp/protocol.ts";

type Obj = Record<string, unknown>;

const S = { type: "string" };
const N = { type: "number" };
const I = { type: "integer" };

export function judgeTools(): ToolDef<ToolCtx>[] {
  return [
    {
      name: "judge_agreement",
      title: "Judge agreement",
      description: "How far a judge's labels agree with people's of the same name: agreement, kappa with a CI, precision and recall per category, confused pairs, a verdict and next steps. Numbers (kind number): mean absolute and signed difference, share within tolerance. As judge agreement --json.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", pattern: "^[\\w.:/-]{1,100}$", description: "The label's score name." },
          where: { type: "string", description: "Only sessions this sessions_list where matches." },
          grain: { type: "string", enum: ["session", "turn"], description: "Default: the judge's." },
          threshold: { type: "number", minimum: -1, maximum: 1, description: "Kappa to trust. Default 0.6." },
          minN: { type: "integer", minimum: 1, description: "Items needed. Default 20." },
          tolerance: { type: "number", minimum: 0, description: "Numbers: largest difference counted as close. Default 10% of the config's range." },
        },
        required: ["name"],
        additionalProperties: false,
      },
      outputSchema: {
        type: "object",
        properties: { kind: S, name: S, judged: I, n: I, agreement: N, kappa: N, verdict: S, next: { type: "array", items: S } },
        required: ["name", "judged", "n"],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async run(a: Obj, c: ToolCtx) {
        const [{ agreementJson, agreementResult }, { CliError }, { fitPage, queryToolError }] = await Promise.all([
          import("../cli/commands/judge-agreement.ts"),
          import("../cli/output.ts"),
          import("../mcp/tools.ts"),
        ]);
        const name = typeof a.name === "string" ? a.name : "";
        if (!/^[\w.:/-]{1,100}$/.test(name)) throw new ToolError(`name must be 1-100 letters, digits, or . _ : / - characters, got ${JSON.stringify(a.name)}`);
        const req: Parameters<typeof agreementResult>[2] = { name, now: c.now() };
        if (a.grain === "session" || a.grain === "turn") req.grain = a.grain;
        if (typeof a.threshold === "number") req.threshold = a.threshold;
        if (typeof a.minN === "number") req.minN = a.minN;
        if (typeof a.tolerance === "number") req.tolerance = a.tolerance;
        const where = typeof a.where === "string" ? a.where.trim() : "";
        if (where) req.where = where;
        const ctx = await c.store();
        let json: Obj;
        try {
          json = agreementJson(await agreementResult(ctx, ctx.env, req)) as unknown as Obj; // slop-allow chained-as: the report as a plain JSON object
        } catch (e) {
          // The CLI's unsupported_store and not_found, with the steps it prints, in the text the model reads.
          if (!(e instanceof CliError)) throw queryToolError(e);
          const data: Obj = { reason: e.reason };
          if (e.next.length) data.next = e.next;
          throw new ToolError(e.next.length ? `${e.message}. ${e.next.join(" ")}` : e.message, data);
        }
        // A label with many categories can be confused in many pairs, each with up to three example
        // ids: an answer over the size limit keeps the most frequent pairs that fit and says how many
        // it left out (moreConfusions), as a page with fewer rows does (limitUsed).
        const confusions = (json.confusions as unknown[] | undefined) ?? [];
        const pairs = confusions.length;
        return pairs > 1 ? fitPage(pairs, (n) => (n >= pairs ? json : { ...json, confusions: confusions.slice(0, n), moreConfusions: pairs - n })) : json;
      },
    },
  ];
}
