import { AiError } from './errors';
import { GeminiProvider, type ChatProvider, type GeminiConfig } from './gemini';

const int = (raw: string | undefined, fallback: number, min: number, max: number) => {
  const n = Number(raw);
  return raw && Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};

// Settings come from the environment only. The API key is server-side and never sent to the browser.
export function readGeminiConfig(env: NodeJS.ProcessEnv = process.env): GeminiConfig {
  const apiKey = (env.GEMINI_API_KEY ?? '').trim();
  if (!apiKey) throw new AiError('not_configured', 'GEMINI_API_KEY is not set');
  return {
    apiKey,
    model: env.GEMINI_MODEL?.trim() || 'gemini-3.1-flash-lite',
    fallbackModel: env.GEMINI_FALLBACK_MODEL?.trim() || 'gemini-3.6-flash',
    // Only honoured outside production (used by the tests to inject provider failures). A production deployment
    // can never be pointed at another server by an environment mistake.
    baseUrl: env.NODE_ENV !== 'production' ? env.GEMINI_BASE_URL?.trim() || undefined : undefined,
    timeoutMs: int(env.GEMINI_TIMEOUT_MS, 15_000, 1_000, 60_000),
    hedgeMs: int(env.GEMINI_HEDGE_MS, 3_500, 200, 30_000),
    maxOutputTokens: int(env.GEMINI_MAX_OUTPUT_TOKENS, 600, 100, 2_000),
    thinkingBudget: int(env.GEMINI_THINKING_BUDGET, 0, 0, 24_000),
  };
}

let cached: { key: string; provider: ChatProvider } | undefined;
export function getProvider(): ChatProvider {
  const cfg = readGeminiConfig();
  const key = JSON.stringify(cfg);
  if (cached?.key !== key) cached = { key, provider: new GeminiProvider(cfg) };
  return cached.provider;
}
