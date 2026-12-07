// Judge spend for the commands that cap it (monitor --judge, judge label): which
// API-key provider to call, and what each call costs. A reply's reported token
// usage is priced from the price table; text with no usage counts four characters
// a token; a model with no price row uses FALLBACK_RATES. The mock provider is free.
import { estimateCost, type Prices } from "../core/pricing.ts";
import type { ChatProvider, ChatRequest, ChatResponse } from "./providers.ts";

/** The API key each provider reads, in the order a command without --provider tries them. */
export const KEY_ENV: Readonly<Record<string, string>> = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", gateway: "AI_GATEWAY_API_KEY", gemini: "GEMINI_API_KEY" };

/** Rates for a judge reply whose model has no price entry, USD per token (input, output). */
export const FALLBACK_RATES = { input: 3 / 1e6, output: 15 / 1e6 };

/** The provider kind to call: the one named, if its key is set ("mock" needs none), else the first whose key is set. */
export function providerKind(provider: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (provider === "mock") return "mock";
  if (provider) return env[KEY_ENV[provider]!] ? provider : undefined;
  return Object.keys(KEY_ENV).find((k) => env[KEY_ENV[k]!]);
}

/** Tokens in text with no reported usage: about four characters each. */
export function textTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

/** USD for one call to `model`: its list price, else the fallback rates. */
export function callCost(inputTokens: number, outputTokens: number, model: string, prices: Prices): number {
  return estimateCost({ inputTokens, outputTokens }, model, prices) ?? inputTokens * FALLBACK_RATES.input + outputTokens * FALLBACK_RATES.output;
}

/** USD for one reply: the usage it reports, else the request and reply text lengths. */
export function replyCost(req: ChatRequest, res: ChatResponse, model: string, prices: Prices): number {
  const inTok = res.usage?.inputTokens ?? textTokens(req.system.length + req.user.length);
  const outTok = res.usage?.outputTokens ?? textTokens(res.text.length);
  return callCost(inTok, outTok, res.model || model, prices);
}

/** Wraps a provider so each reply's cost goes to `charge`. Replies from the mock provider are not charged. */
export function metered(p: ChatProvider, prices: Prices, charge: (usd: number) => void): ChatProvider {
  return {
    name: p.name,
    model: p.model,
    params: p.params,
    async complete(req) {
      const res = await p.complete(req);
      if (p.name !== "mock") charge(replyCost(req, res, p.model, prices));
      return res;
    },
  };
}
