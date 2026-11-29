import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";

// These run the same checks a deployment would. If they fail, the app cannot ship.
const run = (args: string[]) =>
  spawnSync("npx", args, { cwd: process.cwd(), encoding: "utf8", env: { ...process.env, CI: "1" } });

describe("BUILD QUALITY GATES", () => {
  it("[BUG-1] TypeScript type-check passes (required for `next build`)", () => {
    const r = run(["tsc", "--noEmit"]);
    const errors = (r.stdout.match(/error TS\d+/g) ?? []).length;
    expect(errors, `${errors} type errors:\n${r.stdout.slice(0, 1200)}`).toBe(0);
  }, 180_000);

  it("ESLint reports no errors", () => {
    const r = run(["eslint", ".", "--quiet"]);
    expect(r.status, r.stdout.slice(0, 1500)).toBe(0);
  }, 180_000);
});
