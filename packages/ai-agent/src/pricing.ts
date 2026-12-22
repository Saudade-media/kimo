/**
 * Versioned price tables and the cost estimator (ADR 0014 §7). Costs shown in Kimo are always
 * **estimated**: response token usage × the provider's published per-token price as of the
 * table version. The provider's invoice is the source of truth (board 22 Usage & limits copy).
 *
 * Each adapter family owns one table; a table update bumps its `version`. Unknown models
 * estimate to `null` (the UI shows "—"), never to a guessed price.
 */
import type { ProviderKind } from "./models"
import type { Usage } from "./types"
import { ANTHROPIC_SEARCH_USD } from "./web"

/** USD per 1M tokens. */
export interface ModelPrice {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** The rates of a whole request whose input (cached included) is over `tokens`. */
  long?: { over: number; input: number; output: number; cacheRead: number; cacheWrite: number }
}

export interface PriceTable {
  /** ISO date the prices were taken from the provider's pricing page. */
  version: string
  source: string
  /** Model id → price. Ids without a date suffix also match dated snapshots by prefix. */
  models: Readonly<Record<string, ModelPrice>>
  /** True when every request is free (local runtimes). */
  free?: boolean
  /** USD per server-side web search (board 38; Anthropic: $10 per 1,000). */
  searchUsd?: number
}

const anthropic: PriceTable = {
  version: "2026-12-22",
  source: "https://platform.claude.com/docs/en/about-claude/pricing",
  searchUsd: ANTHROPIC_SEARCH_USD,
  models: {
    // Cache writes (5-minute TTL) are 1.25× input; reads as published.
    "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
    "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    "claude-haiku-5-5": {
      input: 0.1,
      output: 0.5,
      cacheRead: 0.01,
      cacheWrite: 0.125,
      long: { over: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
    },
    "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
    "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
    "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  },
}

/** GPT-6: over 272K input tokens, input and cache cost double and output 1.5 times. */
const gpt6 = (
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
): ModelPrice => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  long: {
    over: 272_000,
    input: input * 2,
    output: output * 1.5,
    cacheRead: cacheRead * 2,
    cacheWrite: cacheWrite * 2,
  },
})

/** OpenAI Standard prices. GPT-4.1 and o3 are unverified since 2025; refresh before release. */
const openai: PriceTable = {
  version: "2026-12-22",
  source: "https://developers.openai.com/api/docs/pricing",
  models: {
    "gpt-6.3-astra": gpt6(8, 40, 0.4, 10),
    "gpt-6.2-sol": gpt6(2, 10, 0.1, 2.5),
    "gpt-6.1-terra": gpt6(1, 5, 0.05, 1.25),
    "gpt-6-luna": gpt6(0.1, 0.5, 0.01, 0.125),
    "gpt-4.1": { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 },
    "gpt-4.1-mini": { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0.4 },
    o3: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 },
  },
}

/** Gemini paid-tier prices for prompts ≤ 200k tokens, unverified since 2025; refresh before release. */
const gemini: PriceTable = {
  version: "2025-08-01",
  source: "https://ai.google.dev/gemini-api/docs/pricing",
  models: {
    "gemini-2.5-pro": { input: 1.25, output: 10, cacheRead: 0.31, cacheWrite: 1.25 },
    "gemini-2.5-flash": { input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0.3 },
  },
}

const none = (source: string): PriceTable => ({ version: "2026-10-04", source, models: {} })

/** Price tables per family. OpenRouter/custom have no static table (`null` estimates). */
export const PRICE_TABLES: Readonly<Record<ProviderKind, PriceTable>> = {
  anthropic,
  openai,
  gemini,
  openrouter: none("https://openrouter.ai/models"),
  custom: none("user endpoint"),
  // Partner pricing differs (Bedrock/Vertex); Foundry bills at Anthropic list prices.
  bedrock: none("https://aws.amazon.com/bedrock/pricing/"),
  vertex: none("https://cloud.google.com/vertex-ai/generative-ai/pricing"),
  foundry: anthropic,
}

export interface CostEstimate {
  /** Estimated USD, or null when the model has no price. */
  usd: number | null
  /** Always true: Kimo never shows costs as billed amounts. */
  estimated: true
  /** Table version used. */
  priceVersion: string
}

export function priceFor(table: PriceTable, model: string): ModelPrice | undefined {
  const exact = table.models[model]
  if (exact) return exact
  // Dated snapshots (`claude-haiku-4-5-20251001`) match their alias.
  const alias = model.replace(/-\d{8}$/, "")
  return table.models[alias]
}

/**
 * Estimated cost of one request's `usage` on `model` (long-prompt rates apply per request, so
 * never pass a sum of requests). `inputTokens` are uncached input tokens (Anthropic
 * semantics); adapters that report cached tokens inside the input total subtract them first.
 */
export function estimateCost(
  kind: ProviderKind,
  model: string,
  usage: Usage,
  options: { free?: boolean } = {},
): CostEstimate {
  const table = PRICE_TABLES[kind]
  if (options.free || table.free) return { usd: 0, estimated: true, priceVersion: table.version }
  const p = priceFor(table, model)
  if (!p) return { usd: null, estimated: true, priceVersion: table.version }
  const prompt = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
  const r = p.long && prompt > p.long.over ? p.long : p
  const usd =
    (usage.inputTokens * r.input +
      usage.outputTokens * r.output +
      usage.cacheReadTokens * r.cacheRead +
      usage.cacheWriteTokens * r.cacheWrite) /
      1_000_000 +
    (usage.webSearches ?? 0) * (table.searchUsd ?? 0)
  return { usd, estimated: true, priceVersion: table.version }
}

/** Sums estimates; null contributions make the total a lower bound (`partial`). */
export function sumCosts(costs: readonly CostEstimate[]): { usd: number; partial: boolean } {
  let usd = 0
  let partial = false
  for (const c of costs) {
    if (c.usd === null) partial = true
    else usd += c.usd
  }
  return { usd, partial }
}

/** "$0.034" / "$1.12" / "$0.00" as on board 22. */
export function formatUsd(usd: number | null): string {
  if (usd === null) return "—"
  if (usd > 0 && usd < 0.1) return `$${usd.toFixed(3).replace(/0$/, "")}`
  return `$${usd.toFixed(2)}`
}

/** "41k tok" / "2.31M tokens" rounding (board 22 thread header). */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 10_000) return `${Math.round(n / 1000)}k`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}
