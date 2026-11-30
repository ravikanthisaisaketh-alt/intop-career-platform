// Server-Sent Events: the simplest way to push an answer to the browser piece by piece over a normal HTTP response.
// One event is "data: <json>" followed by a blank line. Pure functions, no dependencies, used by both sides.

export const encodeEvent = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;

// Feed it text as it arrives (in any size of chunk, even half an event); it calls onEvent once per complete event.
export function createSseParser(onEvent: (event: unknown) => void) {
  let buffer = '';
  return {
    feed(chunk: string) {
      buffer += chunk;
      for (;;) {
        const match = /\r?\n\r?\n/.exec(buffer);
        if (!match) return;
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
        if (!data) continue; // comments / keep-alive lines
        try { onEvent(JSON.parse(data)); } catch { /* a malformed event is skipped, not fatal */ }
      }
    },
  };
}
