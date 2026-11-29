/* eslint-disable @typescript-eslint/no-explicit-any */
// Direct access to the TEST database so tests can check what the API really wrote.
import pg from "pg";

let pool: pg.Pool | undefined;

function getPool() {
  if (!pool) {
    const url = process.env.DATABASE_URL_TEST;
    if (!url) throw new Error("DATABASE_URL_TEST is not set");
    const name = new URL(url).pathname.slice(1);
    if (!name.endsWith("_test")) throw new Error(`Refusing to touch non-test database "${name}"`);
    pool = new pg.Pool({ connectionString: url, max: 3 });
  }
  return pool;
}

export async function q<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await getPool().query(sql, params)).rows as T[];
}

/** Empty every table and restart ids at 1, so each test starts from a known state. */
export async function resetDb() {
  await getPool().query(
    `TRUNCATE users, opportunities, saved_opportunities, applications, notifications, email_otps, password_reset_tokens RESTART IDENTITY CASCADE`,
  );
}

export async function closeDb() {
  await pool?.end();
  pool = undefined;
}
