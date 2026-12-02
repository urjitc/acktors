import type { Core } from "../core.ts";
import type { Mail, StepResult } from "./define.ts";
import { UnknownStepError } from "../errors.ts";
import { SYSTEM_CHANNEL } from "../log.ts";
import { enqueue } from "../outbox.ts";
import { makeContext, type StepRecord } from "./context.ts";
import { fit } from "./fit.ts";
import { finish } from "./lifecycle.ts";
import { load, toRun, type RunRow } from "./row.ts";

const BLOCKED_BASE_MS = 30_000;
const BLOCKED_CAP_MS = 10 * 60_000;
const ERROR_CAP_MS = 30_000;

/**
 * Claim the next due run and run one step of it. Returns false when nothing is due.
 * Writes: one to claim (the run row), then one commit for progress (the run row and a log row).
 */
export async function runDueStep(core: Core): Promise<boolean> {
  const { host, settings } = core;
  const now = host.now();
  const picked = host.exec(
    "SELECT * FROM _acktors_runs WHERE status IN ('active','waiting','blocked') AND due <= ? ORDER BY due, id LIMIT 1",
    now,
  )[0];
  if (!picked) return false;
  const run = toRun(picked);
  const definition = settings.runs[run.def];
  const timedOut = run.status === "waiting" && run.wake === "wait";
  // The saved position is checked once per object life (deploys start new lives), and on every blocked retry.
  const check =
    core.checked.has(run.id) && run.status !== "blocked"
      ? ({ _tag: "Fits" } as const)
      : await fit(definition, run);

  // Claim: record the check, count the attempt, take a lease.
  const claimed = core.commit((tx): RunRow | null => {
    if (check._tag === "Blocked") {
      const retryAt = now + Math.min(BLOCKED_BASE_MS * 2 ** run.attempts, BLOCKED_CAP_MS);
      tx.exec(
        "UPDATE _acktors_runs SET status = 'blocked', attempts = attempts + 1, due = ? WHERE id = ?",
        retryAt,
        run.id,
      );
      if (run.status !== "blocked")
        tx.log(
          "blocked",
          { step: run.step, reason: check.reason },
          { channel: SYSTEM_CHANNEL, run: run.id },
        );
      return null;
    }
    if (run.status !== "blocked" && run.attempts >= settings.maxAttempts) {
      const reason = `step "${run.step}" failed ${run.attempts} times`;
      finish(core, tx, run, "failed", { status: "failed", reason, step: run.step });
      return null;
    }
    const position =
      check._tag === "Upgraded"
        ? check.position
        : { step: run.step, state: JSON.parse(run.state) as unknown };
    const attempts = run.status === "blocked" ? 1 : run.attempts + 1;
    const state = JSON.stringify(position.state);
    tx.exec(
      "UPDATE _acktors_runs SET status = 'active', wake = NULL, step = ?, state = ?, attempts = ?, due = ? WHERE id = ?",
      position.step,
      state,
      attempts,
      now + settings.leaseMs,
      run.id,
    );
    if (check._tag === "Upgraded")
      tx.log(
        "upgraded",
        { from: run.step, to: position.step },
        { channel: SYSTEM_CHANNEL, run: run.id },
      );
    return { ...run, status: "active", step: position.step, state, attempts };
  });
  if (!claimed || !definition) return true;
  core.checked.add(run.id);

  const mailRows = host.exec(
    "SELECT seq, key, body FROM _acktors_mail WHERE run = ? ORDER BY seq",
    run.id,
  );
  const mail: Mail[] = mailRows.map((m) => ({
    key: String(m["key"]),
    body: JSON.parse(String(m["body"])) as unknown,
  }));
  const lastMail = Number(mailRows.at(-1)?.["seq"] ?? 0);
  const record: StepRecord = { effects: [], sends: [], messages: [] };

  let result: StepResult<unknown, string>;
  try {
    const step = definition.steps[claimed.step];
    if (!step) throw new UnknownStepError(claimed.def, claimed.step);
    result = await step(
      JSON.parse(claimed.state) as unknown,
      makeContext(core, claimed, mail, timedOut, record),
    );
    if (result._tag !== "Done" && !Object.hasOwn(definition.steps, result.step))
      throw new UnknownStepError(claimed.def, result.step);
  } catch (error) {
    // Retry after a backoff; the attempt counter turns repeated failures into "failed".
    core.commit((tx) => {
      const retryAt = host.now() + Math.min(100 * 2 ** claimed.attempts, ERROR_CAP_MS);
      tx.exec(
        "UPDATE _acktors_runs SET due = ? WHERE id = ? AND status = 'active'",
        retryAt,
        run.id,
      );
      tx.log(
        "step-error",
        { step: claimed.step, attempt: claimed.attempts, error: String(error) },
        { channel: SYSTEM_CHANNEL, run: run.id },
      );
    });
    return true;
  }

  // Progress: state, consumed mail, outgoing messages, sends and the step's log row. One commit.
  core.commit((tx) => {
    const current = load(tx, run.id);
    if (current?.status !== "active") {
      // Cancelled while the step ran: its results are dropped.
      tx.log(
        "step-discarded",
        { step: claimed.step, status: current?.status ?? "missing" },
        { channel: SYSTEM_CHANNEL, run: run.id },
      );
      return;
    }
    const at = host.now();
    if (lastMail) tx.exec("DELETE FROM _acktors_mail WHERE run = ? AND seq <= ?", run.id, lastMail);
    for (const { to, message } of record.messages) {
      if (message._tag === "Submit")
        tx.exec(
          "INSERT OR IGNORE INTO _acktors_children (run, child, ns, name) VALUES (?, ?, ?, ?)",
          run.id,
          message.key,
          to.ns,
          to.name,
        );
      enqueue(tx, at, to, message);
    }
    for (const send of record.sends)
      tx.log("send", send.body, { channel: send.channel, run: run.id });
    const next = result._tag === "Done" ? null : result.step;
    tx.log(
      "step",
      { step: claimed.step, next, effects: record.effects },
      { channel: SYSTEM_CHANNEL, run: run.id },
    );
    const state = JSON.stringify(result.state);
    if (result._tag === "Done") return finish(core, tx, current, "done", result.outcome, state);
    if (result._tag === "Next") {
      tx.exec(
        "UPDATE _acktors_runs SET step = ?, state = ?, attempts = 0, effect = NULL, due = ? WHERE id = ?",
        result.step,
        state,
        at,
        run.id,
      );
      return;
    }
    // Wait. Mail that arrived during the step wakes it straight away, unless it's a sleep.
    const pending =
      !result.ignoreMail &&
      tx.exec("SELECT 1 FROM _acktors_mail WHERE run = ? LIMIT 1", run.id).length > 0;
    tx.exec(
      "UPDATE _acktors_runs SET step = ?, state = ?, attempts = 0, effect = NULL, status = ?, wake = ?, due = ? WHERE id = ?",
      result.step,
      state,
      pending ? "active" : "waiting",
      pending ? null : result.ignoreMail ? "sleep" : "wait",
      pending ? at : result.timeoutMs === null ? null : at + result.timeoutMs,
      run.id,
    );
  });
  return true;
}

/** The earliest time any run or outbox message is due, for the alarm. */
export function nextDue(core: Core): number | null {
  const row = core.host.exec(
    `SELECT min(m) AS m FROM (
       SELECT min(due) AS m FROM _acktors_runs WHERE status IN ('active','waiting','blocked') AND due IS NOT NULL
       UNION ALL SELECT min(due) FROM _acktors_outbox)`,
  )[0];
  return row?.["m"] == null ? null : Number(row["m"]);
}
