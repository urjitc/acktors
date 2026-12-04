import type { Host } from "./host.ts";

/** Acktors' own tables. Forward-only: add new statements at the end, never edit one that shipped. */
export const TABLES = [
  "CREATE TABLE _acktors_log (seq INTEGER PRIMARY KEY, channel TEXT NOT NULL, kind TEXT NOT NULL, run TEXT, body TEXT NOT NULL, at INTEGER NOT NULL)",
  "CREATE TABLE _acktors_inbox (key TEXT PRIMARY KEY, at INTEGER NOT NULL)",
  `CREATE TABLE _acktors_runs (id TEXT PRIMARY KEY, def TEXT NOT NULL, lane TEXT NOT NULL, status TEXT NOT NULL,
     step TEXT NOT NULL, state TEXT NOT NULL, due INTEGER, wake TEXT, attempts INTEGER NOT NULL DEFAULT 0,
     effect TEXT, parent TEXT, created INTEGER NOT NULL, ended INTEGER)`,
  "CREATE TABLE _acktors_mail (seq INTEGER PRIMARY KEY, run TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL)",
  `CREATE TABLE _acktors_outbox (id INTEGER PRIMARY KEY, ns TEXT NOT NULL, name TEXT NOT NULL, message TEXT NOT NULL,
     due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE _acktors_children (run TEXT NOT NULL, child TEXT NOT NULL, ns TEXT NOT NULL, name TEXT NOT NULL,
     PRIMARY KEY (run, child))`,
] as const;

/**
 * Bring `owner`'s tables up to date. Each statement runs once, in order, and all pending ones run
 * in one transaction. If the database is newer than `statements` (older code after a rollback),
 * nothing runs.
 */
export function migrate(
  host: Pick<Host, "exec" | "transaction">,
  owner: string,
  statements: readonly string[],
): void {
  host.exec(
    "CREATE TABLE IF NOT EXISTS _acktors_migrations (owner TEXT PRIMARY KEY, version INTEGER NOT NULL)",
  );
  const current = Number(
    host.exec("SELECT version FROM _acktors_migrations WHERE owner = ?", owner)[0]?.["version"] ??
      0,
  );
  if (current >= statements.length) return;
  host.transaction(() => {
    for (const statement of statements.slice(current)) host.exec(statement);
    host.exec(
      "INSERT INTO _acktors_migrations (owner, version) VALUES (?, ?) ON CONFLICT (owner) DO UPDATE SET version = excluded.version",
      owner,
      statements.length,
    );
  });
}
