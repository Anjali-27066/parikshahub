import pg from "pg";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? "postgres://pariksha:pariksha@localhost:5432/parikshahub"
});

export const databaseEnabled = Boolean(process.env.DATABASE_URL);

export async function migrate() {
  if (!databaseEnabled) return;
  const migrationsDir = join(process.cwd(), "..", "..", "migrations");
  const files = (await readdir(migrationsDir))
    .filter(file => /^\d+.*\.sql$/.test(file))
    .sort((a, b) => a.localeCompare(b));

  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  for (const file of files) {
    const applied = await pool.query("SELECT 1 FROM schema_migrations WHERE filename = $1", [file]);
    if (applied.rowCount) continue;
    const sql = await readFile(join(migrationsDir, file), "utf8");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
      await client.query("COMMIT");
      console.log(JSON.stringify({ event: "migration.applied", filename: file }));
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}
