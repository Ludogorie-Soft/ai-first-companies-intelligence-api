// Local-first LLM client.
//
// The Mac worker talks to text-worker (Ollama) first so crawl and discovery are
// not capped by Groq's free-tier tokens-per-minute budget. Groq stays as the
// fallback when the local worker is down, times out, or returns unusable text.
//
// TEXT_WORKER_URL unset → Groq-only, which is also how the existing unit tests
// run. GROQ_API_KEY unset → local-only. Neither set → callers skip or degrade.

import { groqFastModel, groqHeavyModel, maxTokensFor, reasoningParams } from './groqModels';

export type LlmTier = 'fast' | 'heavy';

export interface LlmCompleteOptions {
  user: string;
  system?: string;
  /** fast = validation/extraction; heavy = discovery, category matching, campaign email. */
  tier?: LlmTier;
  temperature?: number;
  /** Tokens the ANSWER needs. Groq adds reasoning headroom on top of this. */
  maxTokens?: number;
  json?: boolean;
  /** Label used in log lines, e.g. "discovery" or "email-validation". */
  label?: string;
  groqTimeoutMs?: number;
  localTimeoutMs?: number;
  /** Override the Groq model. Discovery uses GROQ_FILTER_MODEL through this. */
  groqModel?: string;
}

/**
 * Thrown when Groq is the only configured provider and the failure will repeat
 * on every subsequent call: bad key, forbidden, unknown model.
 */
export class LlmConfigError extends Error {
  constructor(public readonly statusCode: number, message: string) {
    super(message);
    this.name = 'LlmConfigError';
  }
}

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_CONFIG_ERROR_CODES = new Set([401, 403, 404]);
const GROQ_RATE_LIMIT_RETRIES = 3;
const DEFAULT_GROQ_TIMEOUT_MS = 60_000;
const DEFAULT_LOCAL_TIMEOUT_MS = 120_000;
const LOCAL_COOLDOWN_MS = 30_000;
const DEFAULT_LOCAL_MODEL = 'qwen3.6:35b-a3b';

let localSkipUntil = 0;

export function localLlmConfigured(): boolean {
  return Boolean(process.env.TEXT_WORKER_URL?.trim() && process.env.TEXT_WORKER_API_KEY?.trim());
}

export function groqConfigured(): boolean {
  return Boolean(process.env.GROQ_API_KEY?.trim());
}

export function llmConfigured(): boolean {
  return localLlmConfigured() || groqConfigured();
}

export function localLlmModel(): string {
  return process.env.TEXT_WORKER_MODEL?.trim() || DEFAULT_LOCAL_MODEL;
}

/** Name to print in worker logs: local model when text-worker is configured. */
export function llmModelLabel(groqFallbackModel = groqHeavyModel()): string {
  if (localLlmConfigured()) {
    return groqConfigured()
      ? `${localLlmModel()} (fallback ${groqFallbackModel})`
      : localLlmModel();
  }
  return groqFallbackModel;
}

/** Discovery chunk fan-out. Local GPU is the bottleneck, so one chunk at a time. */
export function llmChunkConcurrency(groqConcurrency: number): number {
  return localLlmConfigured() ? 1 : groqConcurrency;
}

/** Test helper: forget a previous local outage so the next call tries text-worker again. */
export function resetLocalLlmCooldown(): void {
  localSkipUntil = 0;
}

function localTimeoutMs(override?: number): number {
  if (override && override > 0) return override;
  const fromEnv = Number(process.env.TEXT_WORKER_TIMEOUT_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_LOCAL_TIMEOUT_MS;
}

function groqTimeoutMs(override?: number): number {
  if (override && override > 0) return override;
  const fromEnv = Number(process.env.GROQ_TIMEOUT_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_GROQ_TIMEOUT_MS;
}

function buildPrompt(system: string | undefined, user: string): string {
  return system?.trim() ? `${system.trim()}\n\n${user}` : user;
}

function extractJsonObject(raw: string): string | null {
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    JSON.parse(match[0]);
    return match[0];
  } catch {
    return null;
  }
}

function usableText(raw: string, json: boolean): string | null {
  const text = raw.trim();
  if (!text) return null;
  if (!json) return text;
  return extractJsonObject(text) ? text : null;
}

function markLocalDown(label: string, reason: string): void {
  localSkipUntil = Date.now() + LOCAL_COOLDOWN_MS;
  console.warn(`[${label}] local LLM unavailable (${reason}) — cooling down ${LOCAL_COOLDOWN_MS / 1000}s`);
}

function localInCooldown(): boolean {
  return Date.now() < localSkipUntil;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryAfterMs(res: Response, attempt: number): number {
  const header = Number(res.headers.get('retry-after'));
  if (Number.isFinite(header) && header > 0) return Math.min(header * 1000, 20_000);
  return Math.min(1_000 * 2 ** attempt, 8_000);
}

async function completeLocal(options: LlmCompleteOptions): Promise<string> {
  const baseUrl = process.env.TEXT_WORKER_URL!.replace(/\/+$/, '');
  const timeoutMs = localTimeoutMs(options.localTimeoutMs);
  const maxTokens = options.maxTokens ?? 1_024;
  const body: Record<string, unknown> = {
    prompt: buildPrompt(options.system, options.user),
    model: localLlmModel(),
    options: {
      temperature: options.temperature ?? 0,
      num_predict: maxTokens,
    },
  };
  if (options.json) body.format = 'json';

  const res = await fetch(`${baseUrl}/generate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-worker-api-key': process.env.TEXT_WORKER_API_KEY!,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`text-worker HTTP ${res.status}: ${errBody.slice(0, 200)}`);
  }

  const data = await res.json() as { text?: unknown };
  const raw = typeof data.text === 'string' ? data.text : '';
  const usable = usableText(raw, Boolean(options.json));
  if (!usable) {
    throw new Error(options.json ? 'text-worker returned unparseable JSON' : 'text-worker returned an empty completion');
  }
  return usable;
}

async function completeGroq(options: LlmCompleteOptions, attempt = 0): Promise<string> {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new Error('GROQ_API_KEY not set');

  const model = options.groqModel
    || (options.tier === 'heavy' ? groqHeavyModel() : groqFastModel());
  const messages = options.system?.trim()
    ? [
        { role: 'system', content: options.system },
        { role: 'user', content: options.user },
      ]
    : [{ role: 'user', content: options.user }];

  const payload: Record<string, unknown> = {
    model,
    messages,
    temperature: options.temperature ?? 0,
    max_tokens: maxTokensFor(model, options.maxTokens ?? 1_024),
    ...reasoningParams(model),
  };
  if (options.json) payload.response_format = { type: 'json_object' };

  const res = await fetch(GROQ_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(groqTimeoutMs(options.groqTimeoutMs)),
  });

  if (!res.ok) {
    if (res.status === 429 && attempt < GROQ_RATE_LIMIT_RETRIES) {
      const waitMs = retryAfterMs(res, attempt);
      console.warn(`[${options.label ?? 'llm'}] Groq rate limited — retrying in ${Math.round(waitMs / 100) / 10}s`);
      await sleep(waitMs);
      return completeGroq(options, attempt + 1);
    }

    const body = await res.text().catch(() => '');
    if (GROQ_CONFIG_ERROR_CODES.has(res.status) && !localLlmConfigured()) {
      throw new LlmConfigError(
        res.status,
        `Groq HTTP ${res.status} for model "${model}": ${body.slice(0, 200)}`,
      );
    }
    throw new Error(`Groq HTTP ${res.status}: ${body.slice(0, 200)}`);
  }

  const data = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
  const raw = data.choices?.[0]?.message?.content ?? '';
  const usable = usableText(raw, Boolean(options.json));
  if (!usable) {
    throw new Error(options.json ? 'Groq returned unparseable JSON' : 'Groq returned an empty completion');
  }
  return usable;
}

/**
 * Complete a prompt. Tries text-worker first when it is configured, then Groq.
 * JSON callers still receive the raw model text; they keep their own parsers.
 */
export async function completeLlm(options: LlmCompleteOptions): Promise<string> {
  const label = options.label ?? 'llm';

  if (localLlmConfigured() && !localInCooldown()) {
    try {
      const text = await completeLocal(options);
      localSkipUntil = 0;
      return text;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      const unreachable = /fetch failed|ECONNREFUSED|ENOTFOUND|network/i.test(reason) || timedOut;
      if (unreachable || /text-worker HTTP 5\d\d/.test(reason) || /text-worker HTTP 401/.test(reason)) {
        markLocalDown(label, reason);
      } else {
        console.warn(`[${label}] local LLM failed: ${reason}`);
      }

      if (!groqConfigured()) throw err instanceof Error ? err : new Error(reason);
      console.warn(`[${label}] falling back to Groq`);
    }
  } else if (localLlmConfigured() && localInCooldown() && groqConfigured()) {
    console.warn(`[${label}] local LLM cooling down — using Groq`);
  }

  if (!groqConfigured()) {
    throw new Error('No LLM provider configured (set TEXT_WORKER_URL + TEXT_WORKER_API_KEY, or GROQ_API_KEY)');
  }

  return completeGroq(options);
}
