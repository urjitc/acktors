import type { CoreTx } from "../core.ts";
import type { Row, SqlValue } from "../host.ts";

/**
 * Run lifecycle:
 *   queued  -> active   (its lane frees up)
 *   active  -> active   (step done, next one due now) | waiting | done | failed
 *   waiting -> active   (mail arrives, or a timeout or sleep ends)
 *   any     -> blocked  (the saved position doesn't fit the code; re-checked on a backoff)
 *   any live status -> cancelled
 * A run is due when `due <= now`. Claiming a step pushes `due` a lease ahead, so a crash mid-step
 * retries it after the lease.
 */
export type RunStatus =
  | "queued"
  | "active"
  | "waiting"
  | "blocked"
  | "done"
  | "failed"
  | "cancelled";

export const isLive = (status: RunStatus): boolean =>
  status !== "done" && status !== "failed" && status !== "cancelled";

/** A row of `_acktors_runs`, with `state` and `parent` still as JSON text. */
export interface RunRow {
  readonly id: string;
  readonly def: string;
  readonly lane: string;
  readonly status: RunStatus;
  readonly step: string;
  readonly state: string;
  /** For a waiting run: "wait" wakes on mail, "sleep" doesn't. */
  readonly wake: "wait" | "sleep" | null;
  readonly attempts: number;
  /** The `once` call this step started, if any. */
  readonly effect: string | null;
  readonly parent: string | null;
}

const text = (v: SqlValue | undefined): string | null =>
  v === null || v === undefined ? null : String(v);

export const toRun = (r: Row): RunRow => ({
  id: String(r["id"]),
  def: String(r["def"]),
  lane: String(r["lane"]),
  status: String(r["status"]) as RunStatus,
  step: String(r["step"]),
  state: String(r["state"]),
  wake: text(r["wake"]) as RunRow["wake"],
  attempts: Number(r["attempts"]),
  effect: text(r["effect"]),
  parent: text(r["parent"]),
});

export const load = (tx: Pick<CoreTx, "exec">, id: string): RunRow | undefined => {
  const row = tx.exec("SELECT * FROM _acktors_runs WHERE id = ?", id)[0];
  return row && toRun(row);
};
