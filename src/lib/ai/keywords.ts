// Pure text helper (no database), so it can be unit-tested on its own.
const STOP = new Set(['the', 'and', 'for', 'with', 'what', 'which', 'about', 'show', 'find', 'help', 'some', 'any', 'can', 'you', 'please', 'tell', 'give', 'are', 'how', 'should', 'would', 'could', 'need', 'want', 'get', 'looking', 'that', 'this', 'have', 'has', 'from', 'into', 'your', 'mine', 'there', 'more', 'than', 'where', 'when', 'who', 'does', 'did', 'was', 'were', 'will', 'best', 'good', 'great', 'new', 'one', 'out', 'not', 'but', 'its', 'also', 'like', 'make', 'know', 'think']);

// Words worth searching for in a question (lowercase, at most 8, no filler).
export function extractKeywords(message: string): string[] {
  const words = message.toLowerCase().normalize('NFC').split(/[^\p{L}\p{N}+#./]+/u).map((w) => w.replace(/^[./]+|[./]+$/g, '')).filter((w) => w.length >= 3 && w.length <= 30 && !STOP.has(w));
  return [...new Set(words)].slice(0, 8);
}
