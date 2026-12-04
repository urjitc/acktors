import type { Host, Row, SqlValue } from "./host.ts";

/**
 * How a run moves:
 *   queued  -> active   (its lane frees up)
 *   active  -> active (next step) | waiting | done | failed
 *   waiting -> active   (mail arrives, or a timeout or sleep ends)
 *   any     -> blocked  (its saved position doesn't fit the code; checked again later)
 *   any live status -> cancelled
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

export const load = (db: Pick<Host, "exec">, id: string): RunRow | undefined => {
  const row = db.exec("SELECT * FROM _acktors_runs WHERE id = ?", id)[0];
  return row && toRun(row);
};
