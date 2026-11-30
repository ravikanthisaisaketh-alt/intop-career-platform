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
// A streamed answer: `text` yields the answer piece by piece as the model writes it (the first piece is already in hand when this
// object is returned, so any failure BEFORE the first token is reported as a normal error, not as a broken stream).
export type StreamResult = {
  model: string;
  attempts: number;
  text: AsyncGenerator<string, void, void>;
  usage: () => { inputTokens?: number; outputTokens?: number };
  cancel: () => void; // stop the provider request (user pressed Stop / closed the tab)
};
export interface ChatProvider {
  generate(input: GenerateInput): Promise<GenerateResult>;
  generateStream(input: GenerateInput, signal?: AbortSignal): Promise<StreamResult>;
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

const MAX_BACKOFF_MS = 8_000; // longest "retry in N seconds" we will wait for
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
    if (e.status === 429) {
      // Google says how long to wait: a few seconds for a per-minute limit, many hours for the daily quota.
      const seconds = Number(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(msg)?.[1]);
      return new AiError('rate_limited', 'The provider rate limit was hit', detail, Number.isFinite(seconds) ? Math.round(seconds * 1000) : undefined);
    }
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
  // The first success wins and the OTHER requests are cancelled (the winner keeps running: it may still be streaming).
  // Stop at once for a wrong key or a content decision (another model will not change that). The last "primary again" is
  // skipped when the primary's failure was a quota limit (429), a retired model (404) or a rejected request (400):
  // asking again would only hammer a limit or repeat a mistake.
  // Shared by generate() (an attempt succeeds when the whole answer arrived) and generateStream() (when the FIRST TOKEN arrived).
  private race<T>(attempt: (model: string, cancel: AbortSignal) => Promise<T>, external?: AbortSignal) {
    const fallback = this.cfg.fallbackModel && this.cfg.fallbackModel !== this.cfg.model ? this.cfg.fallbackModel : undefined;
    const plan = [this.cfg.model, ...(fallback ? [fallback] : []), this.cfg.model];
    const controllers = plan.map(() => new AbortController());
    const worthRetrying = (f?: AiError) => !f || f.kind === 'timeout' || f.kind === 'empty' || (f.kind === 'unavailable' && !/^404/.test(f.detail ?? ''));
    return new Promise<{ value: T; model: string; attempts: number; abort: () => void }>((resolve, reject) => {
      const failures: AiError[] = [];
      let started = 0; // position in the plan (a skipped step still moves this on)
      let requests = 0; // requests REALLY sent: this is what we report as 'attempts'
      let running = 0;
      let done = false;
      let primaryFailure: AiError | undefined;
      let hedge: ReturnType<typeof setTimeout> | undefined;
      const finish = (fn: () => void, winner = -1) => { done = true; clearTimeout(hedge); controllers.forEach((c, k) => k !== winner && c.abort()); fn(); };
      if (external) {
        const onAbort = () => { if (!done) finish(() => reject(Object.assign(new Error('cancelled by the caller'), { name: 'AbortError' }))); };
        if (external.aborted) onAbort(); else external.addEventListener('abort', onAbort, { once: true });
      }
      // Start the next planned attempt. Returns false when nothing is left to try.
      const next = (): boolean => {
        const i = started;
        if (done || i >= plan.length) return false;
        if (i === plan.length - 1 && i > 0 && !worthRetrying(primaryFailure)) { started = plan.length; return false; }
        started++;
        requests++;
        running++;
        attempt(plan[i], controllers[i].signal).then(
          (value) => { if (!done) finish(() => resolve({ value, model: plan[i], attempts: requests, abort: () => controllers[i].abort() }), i); },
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

  async generate({ system, turns }: GenerateInput): Promise<GenerateResult> {
    const r = await this.race((model, cancel) => this.callWithShortBackoff(model, system, turns, cancel));
    return { ...r.value, model: r.model, attempts: r.attempts };
  }

  // Streaming: resolves as soon as the FIRST token has arrived from whichever model answers first; then keeps streaming.
  async generateStream({ system, turns }: GenerateInput, signal?: AbortSignal): Promise<StreamResult> {
    const r = await this.race((model, cancel) => this.openStreamWithBackoff(model, system, turns, cancel), signal);
    return { model: r.model, attempts: r.attempts, text: r.value.text, usage: r.value.usage, cancel: r.abort };
  }

  // A per-minute rate limit usually clears in seconds: when Google says "retry in N s" and N is small, wait that long and
  // ask the same model once more (cancellable). A long wait (the daily quota: hours) is never waited for: fail fast instead.
  private async callWithShortBackoff(model: string, system: string, turns: ChatTurn[], cancel: AbortSignal) {
    try {
      return await this.callOnce(model, system, turns, cancel);
    } catch (err) {
      const failure = classifyError(err, this.cfg.apiKey);
      if (failure.kind !== 'rate_limited' || failure.retryAfterMs === undefined || failure.retryAfterMs > MAX_BACKOFF_MS) throw failure;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, failure.retryAfterMs! + 250);
        cancel.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
      });
      return await this.callOnce(model, system, turns, cancel);
    }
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

  private async openStreamWithBackoff(model: string, system: string, turns: ChatTurn[], cancel: AbortSignal) {
    try {
      return await this.openStream(model, system, turns, cancel);
    } catch (err) {
      const failure = classifyError(err, this.cfg.apiKey);
      if (failure.kind !== 'rate_limited' || failure.retryAfterMs === undefined || failure.retryAfterMs > MAX_BACKOFF_MS) throw failure;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, failure.retryAfterMs! + 250);
        cancel.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
      });
      return await this.openStream(model, system, turns, cancel);
    }
  }

  // Open a streamed answer and read until the FIRST piece of text, so that "no answer at all" is an ordinary error.
  private async openStream(model: string, system: string, turns: ChatTurn[], cancel: AbortSignal) {
    const stream = await this.client.models.generateContentStream({
      model,
      contents: turns.map((t) => ({ role: t.role === 'assistant' ? 'model' : 'user', parts: [{ text: t.text }] })),
      config: {
        systemInstruction: system,
        maxOutputTokens: this.cfg.maxOutputTokens,
        temperature: 0.4,
        thinkingConfig: { thinkingBudget: this.cfg.thinkingBudget },
        abortSignal: AbortSignal.any([AbortSignal.timeout(this.cfg.timeoutMs), cancel]),
      },
    });
    const it = stream[Symbol.asyncIterator]();
    let usage: { inputTokens?: number; outputTokens?: number } = {};
    // Next piece of text, or null at the end. Blocked prompts/answers become 'blocked' errors, exactly as in generate().
    const read = async (): Promise<string | null> => {
      for (;;) {
        const { done, value } = await it.next();
        if (done) return null;
        if (value.promptFeedback?.blockReason) throw new AiError('blocked', 'The prompt was blocked', String(value.promptFeedback.blockReason));
        usage = { inputTokens: value.usageMetadata?.promptTokenCount ?? usage.inputTokens, outputTokens: value.usageMetadata?.candidatesTokenCount ?? usage.outputTokens };
        const piece = value.text ?? '';
        if (piece) return piece;
        const finish = String(value.candidates?.[0]?.finishReason ?? '');
        if (BLOCKED_FINISH.has(finish)) throw new AiError('blocked', 'The answer was blocked', finish);
      }
    };
    const first = await read();
    if (first === null) throw new AiError('empty', 'The provider returned no text');
    async function* text(): AsyncGenerator<string, void, void> {
      yield first as string;
      for (;;) {
        const piece = await read();
        if (piece === null) return;
        yield piece;
      }
    }
    return { text: text(), usage: () => usage };
  }
}
