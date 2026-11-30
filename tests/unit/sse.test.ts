import { describe, expect, it } from "vitest";
import { createSseParser, encodeEvent } from "@/lib/sse";

const parse = (chunks: string[]) => {
  const out: unknown[] = [];
  const p = createSseParser((e) => out.push(e));
  for (const c of chunks) p.feed(c);
  return out;
};

describe("UNIT server-sent events: encoder and parser", () => {
  it("one event is 'data: <json>' + a blank line", () => {
    expect(encodeEvent({ type: "delta", text: "hi" })).toBe('data: {"type":"delta","text":"hi"}\n\n');
  });
  it("round trip: what the server encodes, the browser parser reads back, including newlines, quotes, emoji and unicode", () => {
    const events = [{ type: "delta", text: 'line1\nline2 "quoted" \\ back' }, { type: "delta", text: "🔥 हिन्दी 日本語" }, { type: "done", reply: "ok", opportunityIds: [1, 2] }];
    expect(parse([events.map(encodeEvent).join("")])).toEqual(events);
  });
  it("events may arrive split at ANY byte boundary: one character at a time gives the same result", () => {
    const events = [{ a: 1 }, { b: "two" }, { c: [3] }];
    const wire = events.map(encodeEvent).join("");
    expect(parse(wire.split(""))).toEqual(events);
  });
  it("handles CRLF line endings, 'data:' with or without a space, comments and keep-alive lines", () => {
    expect(parse(['data: {"a":1}\r\n\r\n', 'data:{"b":2}\n\n', ": keep-alive\n\n", "event: ping\n\n", 'data: {"c":3}\n\n'])).toEqual([{ a: 1 }, { b: 2 }, { c: 3 }]);
  });
  it("a half-finished event waits for its ending; nothing is lost and nothing is emitted early", () => {
    const out: unknown[] = [];
    const p = createSseParser((e) => out.push(e));
    p.feed('data: {"x":');
    expect(out).toEqual([]);
    p.feed("1}\n");
    expect(out).toEqual([]);
    p.feed("\n");
    expect(out).toEqual([{ x: 1 }]);
  });
  it("a malformed event is skipped and the next good one still arrives", () => {
    expect(parse(["data: {not json\n\n", 'data: {"ok":true}\n\n'])).toEqual([{ ok: true }]);
  });
  it("empty input and blank lines produce nothing", () => {
    expect(parse(["", "\n\n", "\r\n\r\n"])).toEqual([]);
  });
});
