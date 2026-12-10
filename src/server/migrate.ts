// Apply db/schema.sql (idempotent). Used by `npm run migrate` and by the test setup.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

export async function migrate(databaseUrl: string, schemaPath?: string) {
  const file = schemaPath ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../db/schema.sql");
  const sql = await fs.readFile(file, "utf8");
  const c = new pg.Client({ connectionString: databaseUrl });
  await c.connect();
  try { await c.query(sql); } finally { await c.end(); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await migrate(process.env.DATABASE_URL ?? "");
  console.log("migrated");
}
