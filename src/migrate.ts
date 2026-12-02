import type { Host, SqlValue, Row } from "./host.ts";

/** One schema change: a SQL statement, or a synchronous function for backfills. */
export type Migration = string | ((exec: (query: string, ...params: SqlValue[]) => Row[]) => void);

/**
 * Bring `owner`'s tables up to date. Each migration runs once, in order; all pending ones run in
 * one transaction, so the version moves only if every one succeeds. If the saved version is newer
 * than `steps` (older code after a rollback), nothing runs. Migrations are forward-only: change a
 * table by adding the new shape first and removing the old one in a later release.
 */
export function migrate(
  host: Pick<Host, "exec" | "transaction">,
  owner: string,
  steps: readonly Migration[],
): void {
  host.exec(
    "CREATE TABLE IF NOT EXISTS _acktors_migrations (owner TEXT PRIMARY KEY, version INTEGER NOT NULL)",
  );
  const current = Number(
    host.exec("SELECT version FROM _acktors_migrations WHERE owner = ?", owner)[0]?.["version"] ??
      0,
  );
  if (current >= steps.length) return;
  host.transaction(() => {
    for (const step of steps.slice(current)) {
      if (typeof step === "string") host.exec(step);
      else step((q, ...p) => host.exec(q, ...p));
    }
    host.exec(
      "INSERT INTO _acktors_migrations (owner, version) VALUES (?, ?) ON CONFLICT (owner) DO UPDATE SET version = excluded.version",
      owner,
      steps.length,
    );
  });
}
