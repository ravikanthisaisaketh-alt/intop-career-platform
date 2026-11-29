import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { post, put } from "../helpers/http";
import { closeDb, resetDb } from "../helpers/db";
import { createUser } from "../helpers/factories";

beforeEach(resetDb);
afterAll(closeDb);

const b64 = (f: string) => readFileSync(`tests/fixtures/${f}`).toString("base64");

describe("FEATURE: Resume Studio (PDF/DOCX analysis)", () => {
  it("analyses a real PDF: score within range, 3 suggestions, finds the user's skills", async () => {
    const u = await createUser();
    await put("profile", { body: { skills: ["Python", "React", "Rust"] }, cookie: u.cookie });
    const r = await post("resume", { body: { filename: "resume.pdf", content: b64("resume.pdf") }, cookie: u.cookie });
    expect(r.status, r.text).toBe(200);
    expect(r.json.score).toBeGreaterThanOrEqual(42);
    expect(r.json.score).toBeLessThanOrEqual(96);
    expect(r.json.suggestions).toHaveLength(3);
    expect(r.json.found).toEqual(expect.arrayContaining(["Python", "React"]));
    expect(r.json.found).not.toContain("Rust"); // not in the document
  });

  it("analyses a real DOCX the same way", async () => {
    const u = await createUser();
    await put("profile", { body: { skills: ["Python", "SQL"] }, cookie: u.cookie });
    const r = await post("resume", { body: { filename: "My Resume.DOCX", content: b64("resume.docx") }, cookie: u.cookie });
    expect(r.status, r.text).toBe(200);
    expect(r.json.found).toEqual(expect.arrayContaining(["Python", "SQL"]));
  });

  it("rejects: no login (401), wrong extension, content that doesn't match extension, bad base64, tiny file", async () => {
    const u = await createUser();
    const pdf = b64("resume.pdf");
    expect((await post("resume", { body: { filename: "resume.pdf", content: pdf } })).status).toBe(401);
    expect((await post("resume", { body: { filename: "resume.exe", content: pdf }, cookie: u.cookie })).status).toBe(400);
    expect((await post("resume", { body: { filename: "resume.docx", content: pdf }, cookie: u.cookie })).status).toBe(400); // PDF bytes named .docx
    expect((await post("resume", { body: { filename: "resume.pdf", content: b64("resume.docx") }, cookie: u.cookie })).status).toBe(400); // DOCX bytes named .pdf
    expect((await post("resume", { body: { filename: "resume.pdf", content: "***not base64***" + "A".repeat(200) }, cookie: u.cookie })).status).toBe(400);
    expect((await post("resume", { body: { filename: "resume.pdf", content: "JVBERi0=" }, cookie: u.cookie })).status).toBe(400);
  });

  it("a corrupt PDF (right header, garbage inside) gives a clean 400, not a 500", async () => {
    const u = await createUser();
    const junk = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(400, 7)]).toString("base64");
    const r = await post("resume", { body: { filename: "bad.pdf", content: junk }, cookie: u.cookie });
    expect(r.status).toBe(400);
  });

  it("an oversized upload (>5 MB) is refused", async () => {
    const u = await createUser();
    const big = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(6 * 1024 * 1024, 65)]).toString("base64");
    const r = await post("resume", { body: { filename: "big.pdf", content: big }, cookie: u.cookie });
    expect(r.status).toBe(400);
  });
});
