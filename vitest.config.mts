import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: {
    // Lets tests import app code the same way the app does: "@/lib/email"
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    // Starts the real app + creates tables in the TEST database (see the file).
    globalSetup: ["tests/setup/global.ts"],
    // Runs inside every test file: resets the fault-injecting AI proxy so no test can inherit another test's fake answers.
    setupFiles: ["tests/setup/each-test.ts"],
    // All test files share one database, so files must run one after another.
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 240_000,
    reporters: ["default"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts", "src/**/*.tsx"],
      reporter: ["text-summary", "html"],
    },
  },
});
