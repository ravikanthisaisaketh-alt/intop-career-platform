import "dotenv/config";
import "./src/db/network"; // same IPv4 preference as the app, so `drizzle-kit push` can reach Neon too
import { defineConfig } from "drizzle-kit";

// The database URL comes from the environment (.env locally, secrets in CI).
// It must never be written in this file.
const url = process.env.DATABASE_URL;
if (!url) {
  throw new Error("DATABASE_URL is not set. Copy .env.example to .env and fill it in.");
}

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: { url },
});
