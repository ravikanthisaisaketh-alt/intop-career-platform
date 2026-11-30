/* eslint-disable @typescript-eslint/no-explicit-any */
import http from "node:http";

// FAULT-INJECTING PROXY IN FRONT OF THE REAL GEMINI API.
//  - Default: forwards every request to the real Gemini API unchanged ("passthrough"), so tests that need
//    real model behaviour really call Google.
//  - On request from a test, it answers with a scripted FAKE response instead (errors, overload, hang,
//    empty answer, blocked prompt...). This is the only fake in the AI tests, and it exists because Google cannot be
//    made to fail on demand. Real-API error behaviour is verified separately in tests/integration/gemini-adapter-real.test.ts.
// It records what the app sent (model, body, whether a key header was present) so tests can inspect requests.
// It NEVER stores the key itself.

type Action =
  | { type: "passthrough"; delayMs?: number }
  | { type: "error"; status: number; body?: unknown; delayMs?: number }
  | { type: "ok"; text: string; delayMs?: number; chunkDelayMs?: number } // streaming: the text arrives in 2-word pieces, chunkDelayMs apart
  | { type: "stream_break"; text: string; afterChunks: number; chunkDelayMs?: number } // streaming: send some pieces, then drop the connection
  | { type: "empty" }
  | { type: "blocked" }
  | { type: "safety_finish" }
  | { type: "garbage" }
  | { type: "hang" };
type Rule = { model?: string; times?: number; action: Action };
type Logged = { model: string; path: string; stream: boolean; hasKeyHeader: boolean; body: any };

const UPSTREAM = "https://generativelanguage.googleapis.com";

// REAL calls to Google are spaced out by at least this long. Google's free tier rejects bursts with 429, so a test run that
// fires ten real calls back to back would fail for reasons that have nothing to do with the code. Only affects tests.
const MIN_GAP_MS = Number(process.env.TEST_UPSTREAM_GAP_MS ?? 3000);
let nextSlot = 0;
const waitForSlot = async () => {
  const now = Date.now();
  const mine = Math.max(now, nextSlot);
  nextSlot = mine + MIN_GAP_MS;
  if (mine > now) await new Promise((r) => setTimeout(r, mine - now));
};

export function startFakeGemini(): Promise<{ url: string; stop: () => Promise<void> }> {
  let rules: Rule[] = [];
  let log: Logged[] = [];
  const open = new Set<http.ServerResponse>();

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);

    // ---- control endpoints (used by tests) ----
    if (req.url === "/__reset") { rules = []; log = []; res.end("ok"); return; }
    if (req.url === "/__rules") { rules.push(...JSON.parse(raw.toString())); res.end("ok"); return; }
    if (req.url === "/__log") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(log)); return; }

    // ---- a Gemini call from the app ----
    const model = /models\/([^:/]+)/.exec(req.url ?? "")?.[1] ?? "";
    let body: any = {};
    try { body = JSON.parse(raw.toString() || "{}"); } catch { /* keep {} */ }
    const isStream = (req.url ?? "").includes(":streamGenerateContent");
    log.push({ model, path: req.url ?? "", stream: isStream, hasKeyHeader: Boolean(req.headers["x-goog-api-key"]), body });

    const rule = rules.find((r) => (!r.model || r.model === model) && (r.times === undefined || r.times > 0));
    if (rule && rule.times !== undefined) rule.times--;
    const action: Action = rule?.action ?? { type: "passthrough" };
    const wait = "delayMs" in action && action.delayMs ? new Promise((r) => setTimeout(r, action.delayMs)) : Promise.resolve();
    await wait;

    const json = (status: number, payload: unknown) => { res.statusCode = status; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(payload)); };
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    // For the streaming endpoint Google answers with Server-Sent Events: "data: {json}" + blank line, one per piece.
    const startSse = () => { res.statusCode = 200; res.setHeader("content-type", "text/event-stream"); res.setHeader("cache-control", "no-cache"); };
    const sendSse = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\r\n\r\n`);
    // One whole reply: as JSON for the normal endpoint, as a single event for the streaming one.
    const reply = (payload: unknown) => { if (!isStream) return json(200, payload); startSse(); sendSse(payload); res.end(); };
    const pieces = (text: string) => { const words = text.split(/(?<=\s)/); const out: string[] = []; for (let i = 0; i < words.length; i += 2) out.push(words.slice(i, i + 2).join("")); return out; };
    const textChunk = (t: string, last: boolean) => ({ candidates: [{ content: { role: "model", parts: [{ text: t }] }, ...(last ? { finishReason: "STOP" } : {}) }], ...(last ? { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } } : {}) });
    switch (action.type) {
      case "error": return json(action.status, action.body ?? { error: { code: action.status, message: "scripted failure", status: "UNAVAILABLE" } });
      case "ok": {
        if (!isStream) return reply(textChunk(action.text, true));
        const parts = pieces(action.text);
        startSse();
        for (let i = 0; i < parts.length; i++) { if (res.destroyed) return; sendSse(textChunk(parts[i], i === parts.length - 1)); if (action.chunkDelayMs) await sleep(action.chunkDelayMs); }
        res.end();
        return;
      }
      case "stream_break": {
        const parts = pieces(action.text);
        if (!isStream) return json(500, { error: { code: 500, message: "stream_break needs the streaming endpoint", status: "INTERNAL" } });
        startSse();
        for (let i = 0; i < Math.min(action.afterChunks, parts.length); i++) { sendSse(textChunk(parts[i], false)); if (action.chunkDelayMs) await sleep(action.chunkDelayMs); }
        await sleep(200); // let what was written reach the client first, like a real network that fails AFTER sending some data
        res.destroy(); // the connection drops in the middle of the answer
        return;
      }
      case "empty": return reply({ candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP" }] });
      case "blocked": return reply({ promptFeedback: { blockReason: "SAFETY" } });
      case "safety_finish": return reply({ candidates: [{ finishReason: "SAFETY" }] });
      case "garbage": res.statusCode = 200; res.setHeader("content-type", isStream ? "text/event-stream" : "application/json"); res.end(isStream ? "data: <<< not json >>>\r\n\r\n" : "<<< not json >>>"); return;
      case "hang": open.add(res); return; // never answer; the app's timeout must save it
      case "passthrough": {
        try {
          await waitForSlot();
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string" && !["host", "connection", "content-length", "accept-encoding"].includes(k)) headers[k] = v;
          const up = await fetch(UPSTREAM + req.url, { method: req.method, headers, body: req.method === "GET" ? undefined : raw });
          res.statusCode = up.status;
          res.setHeader("content-type", up.headers.get("content-type") ?? "application/json");
          if (up.body) {
            const reader = up.body.getReader();
            for (;;) { // pipe it through piece by piece, so real streaming stays real
              const { done, value } = await reader.read();
              if (done) break;
              if (res.destroyed) { await reader.cancel(); return; }
              res.write(value);
            }
          }
          res.end();
        } catch { res.statusCode = 502; res.end(JSON.stringify({ error: { code: 502, message: "proxy could not reach Google", status: "UNAVAILABLE" } })); }
        return;
      }
    }
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        url: `http://127.0.0.1:${port}`,
        stop: () => new Promise((done) => { for (const r of open) r.destroy(); server.closeAllConnections(); server.close(() => done()); }),
      });
    });
  });
}
