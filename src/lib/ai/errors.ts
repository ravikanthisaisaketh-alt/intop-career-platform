// Every way the assistant can fail has a category, a safe message for the user, and an HTTP status.
// Provider details (status codes, model names, the API key) go to the server log only, never to the browser.
export type AiErrorKind = 'not_configured' | 'bad_key' | 'rate_limited' | 'timeout' | 'unavailable' | 'blocked' | 'empty' | 'bad_request';

export class AiError extends Error {
  // retryAfterMs: how long the provider asked us to wait (only set for rate limits that say so)
  constructor(public kind: AiErrorKind, message: string, public detail?: string, public retryAfterMs?: number) {
    super(message);
    this.name = 'AiError';
  }
}

// Validation and usage-limit problems that are the caller's to fix (not provider failures).
export class ChatError extends Error {
  constructor(message: string, public status = 400, public retryAfter?: number) {
    super(message);
    this.name = 'ChatError';
  }
}

export const AI_HTTP: Record<AiErrorKind, { status: number; message: string; retryAfter?: number }> = {
  not_configured: { status: 503, message: 'The assistant is not available right now.' },
  bad_key: { status: 503, message: 'The assistant is not available right now.' }, // never tell users about our key problems
  rate_limited: { status: 503, message: 'The assistant is very busy. Please try again in a minute.', retryAfter: 30 },
  timeout: { status: 504, message: 'The assistant took too long to answer. Please try again.', retryAfter: 5 },
  unavailable: { status: 503, message: 'The assistant is temporarily unavailable. Please try again shortly.', retryAfter: 10 },
  blocked: { status: 422, message: "I can't help with that request. Try asking about careers, opportunities, skills or resumes." },
  empty: { status: 502, message: 'The assistant could not produce an answer. Please try rephrasing your question.' },
  bad_request: { status: 503, message: 'The assistant is not available right now.' },
};
