// Judge spend for the commands that cap it (monitor --judge, judge label, judge
// discover): which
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

/** A call's cost before it is made (see estimator). */
export interface CallEstimator {
  /** USD for a call that sends `chars` characters of text, with a reply of `replyTokens` (default: the longest seen). */
  cost(chars: number, replyTokens?: number): number;
  /** Learns from a reply to a call of `chars` characters: its reported input tokens and its length. */
  seen(chars: number, res: ChatResponse): void;
}

/**
 * Estimates a call before it is made: its text at four characters a token, scaled by the
 * most the reported input tokens have run over that so far, and `replyTokens` or the
 * longest reply seen. The mock is never charged (metered), so it is estimated at nothing.
 */
export function estimator(provider: { name: string; model: string }, prices: Prices, replyTokens: number): CallEstimator {
  let inputRatio = 1;
  let reply = replyTokens;
  return {
    cost: (chars, out = reply) => (provider.name === "mock" ? 0 : callCost(Math.ceil(textTokens(chars) * inputRatio), out, provider.model, prices)),
    seen(chars, res) {
      if (res.usage?.inputTokens !== undefined) inputRatio = Math.max(inputRatio, res.usage.inputTokens / Math.max(1, textTokens(chars)));
      reply = Math.max(reply, res.usage?.outputTokens ?? textTokens(res.text.length));
    },
  };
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
