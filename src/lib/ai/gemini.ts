import { GoogleGenAI } from '@google/genai';
import { AiError, type AiErrorKind } from './errors';

// Gemini adapter. Behaviour here was measured against the real API, not assumed:
//  - the SDK has NO default timeout, so we always set one;
//  - a bad key is HTTP 400 with reason API_KEY_INVALID (not 401);
//  - overloaded models answer 503, slow ones 504 after ~18 s, retired ones 404;
//  - a timeout surfaces as AbortError, an unreachable server as TypeError("fetch failed");
//  - "thinking" tokens count against maxOutputTokens, so we turn thinking off for chat (faster, cheaper, no empty replies).
// This file must not import the database: it is unit-tested against the real API on its own.

export type ChatTurn = { role: 'user' | 'assistant'; text: string };
export type GenerateInput = { system: string; turns: ChatTurn[] };
export type GenerateResult = { text: string; model: string; inputTokens?: number; outputTokens?: number; attempts: number };
export interface ChatProvider {
  generate(input: GenerateInput): Promise<GenerateResult>;
}
export type GeminiConfig = {
  apiKey: string;
  model: string;
  fallbackModel?: string;
  baseUrl?: string;
  timeoutMs: number; // per attempt
  hedgeMs: number; // start the fallback model in parallel if the primary has not answered after this long
  maxOutputTokens: number;
  thinkingBudget: number;
};

const BLOCKED_FINISH = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION', 'IMAGE_SAFETY']);
// When both models fail, report the failure that tells the user/operator the most.
const PRIORITY: AiErrorKind[] = ['bad_key', 'blocked', 'rate_limited', 'timeout', 'unavailable', 'empty', 'bad_request', 'not_configured'];

export function classifyError(err: unknown, secret = ''): AiError {
  if (err instanceof AiError) return err;
  const e = err as { name?: string; status?: unknown; message?: string; cause?: { code?: string } };
  const msg = String(e?.message ?? '');
  const scrub = (s: string) => (secret ? s.split(secret).join('<key>') : s).replace(/\s+/g, ' ').slice(0, 160);

  if (typeof e?.status === 'number') {
    const apiStatus = /"status":\s*"([A-Z_]+)"/.exec(msg)?.[1] ?? '';
    const detail = `${e.status} ${apiStatus}`.trim();
    if (e.status === 401 || e.status === 403 || /API_KEY_INVALID|API key not valid/i.test(msg)) return new AiError('bad_key', 'The provider rejected the API key', detail);
    if (e.status === 429) return new AiError('rate_limited', 'The provider rate limit was hit', detail);
    if (e.status === 408 || e.status === 504) return new AiError('timeout', 'The provider did not answer in time', detail);
    if (e.status === 400) return new AiError('bad_request', 'The provider rejected the request', `${detail} ${scrub(msg)}`);
    return new AiError('unavailable', 'The provider is unavailable', detail); // 404 (retired model), 5xx, anything else
  }
  if (e?.name === 'AbortError' || e?.name === 'TimeoutError' || /\b(abort|timed? ?out)/i.test(msg)) return new AiError('timeout', 'The request timed out', e?.name);
  return new AiError('unavailable', 'The provider could not be reached', scrub(`${e?.name ?? 'Error'}: ${e?.cause?.code ?? msg}`));
}

const worst = (errors: AiError[]) => [...errors].sort((a, b) => PRIORITY.indexOf(a.kind) - PRIORITY.indexOf(b.kind))[0];

export class GeminiProvider implements ChatProvider {
  private client: GoogleGenAI;
  constructor(private cfg: GeminiConfig) {
    this.client = new GoogleGenAI({
      apiKey: cfg.apiKey,
      httpOptions: { timeout: cfg.timeoutMs, ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}) },
    });
  }

  // Hedged attempts, at most 3: primary, then fallback, then the primary once more.
  // The next attempt starts as soon as the previous one FAILS, or when it is merely SLOW (no answer after hedgeMs).
  // The first success wins and every other request is cancelled.
  // Stop at once for a wrong key or a content decision (another model will not change that). The last "primary again" is
  // skipped when the primary's failure was a quota limit (429), a retired model (404) or a rejected request (400):
  // asking again would only hammer a limit or repeat a mistake.
  generate({ system, turns }: GenerateInput): Promise<GenerateResult> {
    const fallback = this.cfg.fallbackModel && this.cfg.fallbackModel !== this.cfg.model ? this.cfg.fallbackModel : undefined;
    const plan = [this.cfg.model, ...(fallback ? [fallback] : []), this.cfg.model];
    const controllers = plan.map(() => new AbortController());
    const worthRetrying = (f?: AiError) => !f || f.kind === 'timeout' || f.kind === 'empty' || (f.kind === 'unavailable' && !/^404/.test(f.detail ?? ''));
    return new Promise<GenerateResult>((resolve, reject) => {
      const failures: AiError[] = [];
      let started = 0;
      let running = 0;
      let done = false;
      let primaryFailure: AiError | undefined;
      let hedge: ReturnType<typeof setTimeout> | undefined;
      const finish = (fn: () => void) => { done = true; clearTimeout(hedge); controllers.forEach((c) => c.abort()); fn(); };
      // Start the next planned attempt. Returns false when nothing is left to try.
      const next = (): boolean => {
        const i = started;
        if (i >= plan.length) return false;
        if (i === plan.length - 1 && i > 0 && !worthRetrying(primaryFailure)) { started = plan.length; return false; }
        started++;
        running++;
        this.callOnce(plan[i], system, turns, controllers[i].signal).then(
          (out) => { if (!done) finish(() => resolve({ ...out, model: plan[i], attempts: started })); },
          (err) => {
            running--;
            if (done) return; // the loser of a race: cancelled on purpose, nothing to report
            const failure = classifyError(err, this.cfg.apiKey);
            failures.push(failure);
            if (plan[i] === this.cfg.model && !primaryFailure) primaryFailure = failure;
            if (failure.kind === 'bad_key' || failure.kind === 'blocked') return finish(() => reject(failure));
            clearTimeout(hedge);
            if (!next() && running === 0) finish(() => reject(worst(failures)));
          },
        );
        if (started < plan.length) hedge = setTimeout(() => { if (!done) next(); }, this.cfg.hedgeMs);
        return true;
      };
      next();
    });
  }

  private async callOnce(model: string, system: string, turns: ChatTurn[], cancel: AbortSignal) {
    const response = await this.client.models.generateContent({
      model,
      contents: turns.map((t) => ({ role: t.role === 'assistant' ? 'model' : 'user', parts: [{ text: t.text }] })),
      config: {
        systemInstruction: system,
        maxOutputTokens: this.cfg.maxOutputTokens,
        temperature: 0.4, // steady, factual answers; same question -> similar answer
        thinkingConfig: { thinkingBudget: this.cfg.thinkingBudget },
        abortSignal: AbortSignal.any([AbortSignal.timeout(this.cfg.timeoutMs), cancel]), // hard stop even if the server never answers, or if the other model already won
      },
    });
    if (response.promptFeedback?.blockReason) throw new AiError('blocked', 'The prompt was blocked', String(response.promptFeedback.blockReason));
    const text = (response.text ?? '').trim();
    if (!text) {
      const finish = String(response.candidates?.[0]?.finishReason ?? '');
      if (BLOCKED_FINISH.has(finish)) throw new AiError('blocked', 'The answer was blocked', finish);
      throw new AiError('empty', 'The provider returned no text', finish || undefined);
    }
    return { text, inputTokens: response.usageMetadata?.promptTokenCount, outputTokens: response.usageMetadata?.candidatesTokenCount };
  }
}
