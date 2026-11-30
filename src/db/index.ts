import "./network"; // must run before the pool is created (IPv4 preference, see file)
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error("DATABASE_URL is required");
}

const globalForDb = globalThis as typeof globalThis & {
  __arenaNextJsPostgresqlPool?: Pool;
};

// DATABASE_SSL controls TLS (encryption) to the database:
//   "off"    -> no TLS (local development / CI service container)
//   "require"-> TLS, certificate not verified (previous behaviour)
//   "verify" -> TLS, certificate verified (recommended for production)
// When unset: off for localhost, "require" for any other host.
function resolveSsl(url: string) {
  const mode = (process.env.DATABASE_SSL ?? "").toLowerCase();
  const host = new URL(url).hostname;
  const isLocal = host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (mode === "off" || (!mode && isLocal)) return false;
  if (mode === "verify") return { rejectUnauthorized: true };
  return { rejectUnauthorized: false };
}

export const pool =
  globalForDb.__arenaNextJsPostgresqlPool ??
  new Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 30000,
    max: 10,
    ssl: resolveSsl(databaseUrl),
  });

pool.on('error', (err) => {
  console.error('[pg-pool error]:', err.message);
});

if (process.env.NODE_ENV !== "production") {
  globalForDb.__arenaNextJsPostgresqlPool = pool;
}

export const db = drizzle(pool);
