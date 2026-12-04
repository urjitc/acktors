import type { AcktorsTx, Core } from "./acktors.ts";
import type { Inbound } from "./incoming-messages.ts";
import type { Address } from "./define-run.ts";
import { SYSTEM_CHANNEL } from "./event-log.ts";
import { enqueue } from "./outgoing-messages.ts";
import { isLive, load, type RunRow } from "./saved-run.ts";

/** Start a run from a Submit message, or queue it behind the live run on its lane. */
export function createRun(
  core: Core,
  tx: AcktorsTx,
  message: Extract<Inbound, { _tag: "Submit" }>,
): void {
  const definition = core.settings.runs[message.run];
  if (!definition) {
    tx.log(
      "rejected",
      { key: message.key, reason: `no run named "${message.run}"` },
      { channel: SYSTEM_CHANNEL, run: message.key },
    );
    return;
  }
  const now = core.host.now();
  const lane = message.lane ?? message.key;
  const busy =
    tx.exec(
      "SELECT 1 FROM _acktors_runs WHERE lane = ? AND status IN ('active','waiting','blocked')",
      lane,
    ).length > 0;
  const start = definition.start(message.input);
  tx.exec(
    "INSERT INTO _acktors_runs (id, def, lane, status, step, state, due, parent, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    message.key,
    message.run,
    lane,
    busy ? "queued" : "active",
    start.step,
    JSON.stringify(start.state),
    busy ? null : now,
    message.replyTo ? JSON.stringify(message.replyTo) : null,
    now,
  );
  tx.log(
    "input",
    { run: message.run, input: message.input, queued: busy },
    { channel: SYSTEM_CHANNEL, run: message.key },
  );
}

/** Give mail to a live run. A run parked by `wait` wakes up; a sleeping one doesn't. */
export function deliverMail(
  core: Core,
  tx: AcktorsTx,
  runId: string,
  key: string,
  body: unknown,
): void {
  const run = load(tx, runId);
  if (!run || !isLive(run.status)) {
    tx.log(
      "mail-dropped",
      { key, body, reason: run ? `run is ${run.status}` : "no such run" },
      { channel: SYSTEM_CHANNEL, run: runId },
    );
    return;
  }
  tx.exec(
    "INSERT INTO _acktors_mail (run, key, body) VALUES (?, ?, ?)",
    runId,
    key,
    JSON.stringify(body ?? null),
  );
  if (run.status === "waiting" && run.wake === "wait")
    tx.exec(
      "UPDATE _acktors_runs SET status = 'active', wake = NULL, due = ? WHERE id = ?",
      core.host.now(),
      runId,
    );
  tx.log("mail", { key, body }, { channel: SYSTEM_CHANNEL, run: runId });
}

/** Cancel a live run and, through the outbox, every child it started. */
export function cancelRun(core: Core, tx: AcktorsTx, runId: string, reason: string): boolean {
  const run = load(tx, runId);
  if (!run || !isLive(run.status)) return false;
  const now = core.host.now();
  for (const child of tx.exec(
    "SELECT child, ns, name FROM _acktors_children WHERE run = ?",
    runId,
  )) {
    const childId = String(child["child"]);
    const to = { ns: String(child["ns"]), name: String(child["name"]) };
    enqueue(tx, now, to, { _tag: "Cancel", key: `${childId}:cancel`, runId: childId });
  }
  finish(core, tx, run, "cancelled", { status: "cancelled", reason });
  return true;
}

/** Give a failed run a fresh set of attempts at the step it failed on. */
export function retryRun(core: Core, tx: AcktorsTx, runId: string): boolean {
  const run = load(tx, runId);
  if (run?.status !== "failed") return false;
  tx.exec(
    "UPDATE _acktors_runs SET status = 'active', attempts = 0, due = ?, ended = NULL WHERE id = ?",
    core.host.now(),
    runId,
  );
  tx.log("retry", { step: run.step }, { channel: SYSTEM_CHANNEL, run: runId });
  return true;
}

/** End a run: record the outcome, reply to its parent, and start the next run on its lane. */
export function finish(
  core: Core,
  tx: AcktorsTx,
  run: RunRow,
  status: "done" | "failed" | "cancelled",
  outcome: unknown,
  state = run.state,
): void {
  const now = core.host.now();
  tx.exec(
    "UPDATE _acktors_runs SET status = ?, state = ?, due = NULL, wake = NULL, effect = NULL, ended = ? WHERE id = ?",
    status,
    state,
    now,
    run.id,
  );
  tx.exec("DELETE FROM _acktors_mail WHERE run = ?", run.id);
  tx.log("outcome", outcome, { channel: SYSTEM_CHANNEL, run: run.id });
  if (run.parent) {
    const parent = JSON.parse(run.parent) as Address & { runId: string };
    const body = { from: run.id, status, outcome };
    enqueue(tx, now, parent, { _tag: "Mail", key: `${run.id}:reply`, runId: parent.runId, body });
  }
  const next = tx.exec(
    "SELECT id FROM _acktors_runs WHERE lane = ? AND status = 'queued' ORDER BY created, id LIMIT 1",
    run.lane,
  )[0];
  if (next)
    tx.exec(
      "UPDATE _acktors_runs SET status = 'active', due = ? WHERE id = ?",
      now,
      String(next["id"]),
    );
}
