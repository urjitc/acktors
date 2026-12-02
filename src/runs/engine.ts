import type { Core, CoreTx } from "../core.ts";
import type { Inbound } from "../inbox.ts";
import type { Row } from "../host.ts";
import type { Address, AnyRun, Mail, Once, Position, RunContext, StepResult } from "./define.ts";
import { SecondOnceError, UnknownStepError } from "../errors.ts";
import { DEFAULT_CHANNEL, SYSTEM_CHANNEL } from "../log.ts";
import { describeIssues } from "../schema.ts";
import { enqueue } from "../outbox.ts";

/**
 * Run lifecycle:
 *   queued  -> active   (its lane frees up)
 *   active  -> active   (step done, next one due now) | waiting | done | failed
 *   waiting -> active   (mail arrives, a timeout or sleep ends)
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

const LIVE = "('queued','active','waiting','blocked')";
const BLOCKED_BASE_MS = 30_000;
const BLOCKED_CAP_MS = 10 * 60_000;

interface RunRow {
  readonly id: string;
  readonly def: string;
  readonly lane: string;
  readonly status: RunStatus;
  readonly step: string;
  readonly state: string;
  readonly wake: "wait" | "sleep" | null;
  readonly attempts: number;
  readonly effect: string | null;
  readonly parent: string | null;
}

const toRun = (r: Row): RunRow => ({
  id: String(r["id"]),
  def: String(r["def"]),
  lane: String(r["lane"]),
  status: String(r["status"]) as RunStatus,
  step: String(r["step"]),
  state: String(r["state"]),
  wake: r["wake"] === null ? null : (String(r["wake"]) as "wait" | "sleep"),
  attempts: Number(r["attempts"]),
  effect: r["effect"] === null ? null : String(r["effect"]),
  parent: r["parent"] === null ? null : String(r["parent"]),
});

const load = (tx: Pick<CoreTx, "exec">, id: string): RunRow | undefined => {
  const row = tx.exec("SELECT * FROM _acktors_runs WHERE id = ?", id)[0];
  return row && toRun(row);
};

// ---------------------------------------------------------------- arriving messages

export function createRun(
  core: Core,
  tx: CoreTx,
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
      `SELECT 1 FROM _acktors_runs WHERE lane = ? AND status IN ${LIVE} AND status != 'queued'`,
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

export function deliverMail(
  core: Core,
  tx: CoreTx,
  runId: string,
  key: string,
  body: unknown,
): void {
  const run = load(tx, runId);
  if (!run || !["queued", "active", "waiting", "blocked"].includes(run.status)) {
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
  // A run parked by wait() wakes on mail; a sleeping run doesn't. An active run sees it next step.
  if (run.status === "waiting" && run.wake === "wait")
    tx.exec(
      "UPDATE _acktors_runs SET status = 'active', wake = NULL, due = ? WHERE id = ?",
      core.host.now(),
      runId,
    );
  tx.log("mail", { key, body }, { channel: SYSTEM_CHANNEL, run: runId });
}

/** Cancel a live run and, through the outbox, every child it started. */
export function cancelRun(core: Core, tx: CoreTx, runId: string, reason: string): boolean {
  const run = load(tx, runId);
  if (!run || !["queued", "active", "waiting", "blocked"].includes(run.status)) return false;
  const now = core.host.now();
  for (const child of tx.exec(
    "SELECT child, ns, name FROM _acktors_children WHERE run = ?",
    runId,
  )) {
    const childId = String(child["child"]);
    enqueue(
      tx,
      now,
      { ns: String(child["ns"]), name: String(child["name"]) },
      { _tag: "Cancel", key: `${childId}:cancel`, runId: childId },
    );
  }
  finish(core, tx, run, "cancelled", { status: "cancelled", reason });
  return true;
}

/** Give a failed run a fresh set of attempts at the step it failed on. */
export function retryRun(core: Core, tx: CoreTx, runId: string): boolean {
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

// ---------------------------------------------------------------- ending a run

function finish(
  core: Core,
  tx: CoreTx,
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
    enqueue(tx, now, parent, {
      _tag: "Mail",
      key: `${run.id}:reply`,
      runId: parent.runId,
      body: { from: run.id, status, outcome },
    });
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

// ---------------------------------------------------------------- the saved position vs the code

type Fit =
  | { readonly _tag: "Fits" }
  | { readonly _tag: "Upgraded"; readonly position: Position<unknown, string> }
  | { readonly _tag: "Blocked"; readonly reason: string };

/** Does the saved step and state fit this code? If not, try `upgrade`, then check again. */
async function fit(definition: AnyRun | undefined, run: RunRow): Promise<Fit> {
  if (!definition) return { _tag: "Blocked", reason: `no run named "${run.def}" in this code` };
  const saved = { step: run.step, state: JSON.parse(run.state) as unknown };
  const problem = await mismatch(definition, saved);
  if (problem === null) return { _tag: "Fits" };
  let upgraded: Position<unknown, string> | undefined;
  try {
    upgraded = definition.upgrade?.(saved);
  } catch (error) {
    return { _tag: "Blocked", reason: `upgrade threw: ${String(error)}` };
  }
  if (!upgraded) return { _tag: "Blocked", reason: problem };
  const still = await mismatch(definition, upgraded);
  return still === null
    ? { _tag: "Upgraded", position: upgraded }
    : { _tag: "Blocked", reason: `after upgrade, ${still}` };
}

async function mismatch(
  definition: AnyRun,
  position: { readonly step: string; readonly state: unknown },
): Promise<string | null> {
  if (!Object.hasOwn(definition.steps, position.step))
    return `step "${position.step}" doesn't exist in this code`;
  const result = await definition.state["~standard"].validate(position.state);
  return result.issues ? `saved state doesn't fit: ${describeIssues(result.issues)}` : null;
}

// ---------------------------------------------------------------- running one step

interface EffectRecord {
  readonly name: string;
  readonly kind: "safe" | "keyed" | "once";
  readonly result?: "done" | "verified" | "unknown";
  readonly key?: string;
}

interface Outgoing {
  readonly sends: { readonly body: unknown; readonly channel: string }[];
  readonly messages: { readonly to: Address; readonly message: Inbound }[];
}

/** Claim the next due run and run one step of it. Returns false when nothing is due. */
export async function runDueStep(core: Core): Promise<boolean> {
  const { host, settings } = core;
  const now = host.now();
  const picked = host.exec(
    `SELECT * FROM _acktors_runs WHERE status IN ('active','waiting','blocked') AND due <= ? ORDER BY due, id LIMIT 1`,
    now,
  )[0];
  if (!picked) return false;
  const run = toRun(picked);
  const definition = settings.runs[run.def];
  const timedOut = run.status === "waiting" && run.wake === "wait";
  const check =
    core.checked.has(run.id) && run.status !== "blocked"
      ? ({ _tag: "Fits" } as const)
      : await fit(definition, run);

  // Claim: record the check, count the attempt, take a lease. One write to the run row.
  const claimed = core.commit((tx): RunRow | null => {
    if (check._tag === "Blocked") {
      const waitMs = Math.min(BLOCKED_BASE_MS * 2 ** run.attempts, BLOCKED_CAP_MS);
      tx.exec(
        "UPDATE _acktors_runs SET status = 'blocked', attempts = attempts + 1, due = ? WHERE id = ?",
        now + waitMs,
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
      finish(core, tx, run, "failed", {
        status: "failed",
        reason: `step "${run.step}" failed ${run.attempts} times`,
        step: run.step,
      });
      return null;
    }
    const position =
      check._tag === "Upgraded"
        ? check.position
        : { step: run.step, state: JSON.parse(run.state) as unknown };
    const attempts = run.status === "blocked" ? 1 : run.attempts + 1;
    tx.exec(
      "UPDATE _acktors_runs SET status = 'active', wake = NULL, step = ?, state = ?, attempts = ?, due = ? WHERE id = ?",
      position.step,
      JSON.stringify(position.state),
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
    return {
      ...run,
      status: "active",
      step: position.step,
      state: JSON.stringify(position.state),
      attempts,
    };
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
  const effects: EffectRecord[] = [];
  const out: Outgoing = { sends: [], messages: [] };
  const context = makeContext(core, claimed, { mail, timedOut, effects, out });

  let result: StepResult<unknown, string>;
  try {
    const step = definition.steps[claimed.step];
    if (!step) throw new UnknownStepError(claimed.def, claimed.step);
    result = await step(JSON.parse(claimed.state) as unknown, context);
    if (result._tag !== "Done" && !Object.hasOwn(definition.steps, result.step))
      throw new UnknownStepError(claimed.def, result.step);
  } catch (error) {
    // Retry this step after a backoff; the attempt counter turns repeated failures into "failed".
    core.commit((tx) => {
      tx.exec(
        "UPDATE _acktors_runs SET due = ? WHERE id = ? AND status = 'active'",
        host.now() + Math.min(100 * 2 ** claimed.attempts, 30_000),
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
      tx.log(
        "step-discarded",
        { step: claimed.step, status: current?.status ?? "missing" },
        { channel: SYSTEM_CHANNEL, run: run.id },
      );
      return;
    }
    const at = host.now();
    if (lastMail) tx.exec("DELETE FROM _acktors_mail WHERE run = ? AND seq <= ?", run.id, lastMail);
    for (const { to, message } of out.messages) {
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
    for (const send of out.sends) tx.log("send", send.body, { channel: send.channel, run: run.id });
    const state = JSON.stringify(result.state);
    tx.log(
      "step",
      { step: claimed.step, next: result._tag === "Done" ? null : result.step, effects },
      { channel: SYSTEM_CHANNEL, run: run.id },
    );
    switch (result._tag) {
      case "Done":
        finish(core, tx, current, "done", result.outcome, state);
        return;
      case "Next":
        tx.exec(
          "UPDATE _acktors_runs SET step = ?, state = ?, attempts = 0, effect = NULL, due = ? WHERE id = ?",
          result.step,
          state,
          at,
          run.id,
        );
        return;
      case "Wait": {
        // Mail that arrived during the step wakes the run straight away.
        const pending =
          tx.exec("SELECT 1 FROM _acktors_mail WHERE run = ? LIMIT 1", run.id).length > 0;
        const due = pending ? at : result.timeoutMs === null ? null : at + result.timeoutMs;
        tx.exec(
          "UPDATE _acktors_runs SET step = ?, state = ?, attempts = 0, effect = NULL, status = ?, wake = ?, due = ? WHERE id = ?",
          result.step,
          state,
          pending ? "active" : "waiting",
          pending ? null : "wait",
          due,
          run.id,
        );
        return;
      }
      case "Sleep":
        tx.exec(
          "UPDATE _acktors_runs SET step = ?, state = ?, attempts = 0, effect = NULL, status = 'waiting', wake = 'sleep', due = ? WHERE id = ?",
          result.step,
          state,
          at + result.ms,
          run.id,
        );
        return;
    }
  });
  return true;
}

function makeContext(
  core: Core,
  run: RunRow,
  io: {
    readonly mail: Mail[];
    readonly timedOut: boolean;
    readonly effects: EffectRecord[];
    readonly out: Outgoing;
  },
): RunContext<unknown, string> {
  let onceUsed = false;
  return {
    id: run.id,
    step: run.step,
    attempt: run.attempts,
    mail: io.mail,
    timedOut: io.timedOut,

    async safe(name, fn) {
      const value = await fn();
      io.effects.push({ name, kind: "safe" });
      return value;
    },
    async keyed(name, key, fn) {
      const value = await fn(key);
      io.effects.push({ name, kind: "keyed", key });
      return value;
    },
    async once<T>(
      name: string,
      fn: () => Promise<T>,
      options?: { readonly verify?: () => Promise<T | undefined> },
    ): Promise<Once<T>> {
      if (onceUsed) throw new SecondOnceError(run.def, run.step);
      onceUsed = true;
      if (run.effect !== null) {
        // Started in an earlier life and never recorded: it may or may not have happened.
        if (!options?.verify) {
          io.effects.push({ name, kind: "once", result: "unknown" });
          return { _tag: "Unknown" };
        }
        const found = await options.verify();
        if (found !== undefined) {
          io.effects.push({ name, kind: "once", result: "verified" });
          return { _tag: "Done", value: found };
        }
        // Verified as not done: make the call. "Started" is already saved.
      } else {
        // Saved before the call. It also fences off a stale copy of this object: Cloudflare refuses
        // its storage writes, so it throws here instead of making the call a second time.
        core.commit(
          (tx) => void tx.exec("UPDATE _acktors_runs SET effect = ? WHERE id = ?", name, run.id),
        );
      }
      const value = await fn();
      io.effects.push({ name, kind: "once", result: "done" });
      return { _tag: "Done", value };
    },
    send(body, options) {
      io.out.sends.push({ body, channel: options?.channel ?? DEFAULT_CHANNEL });
    },
    tell(to, runId, body, key) {
      io.out.messages.push({ to, message: { _tag: "Mail", key, runId, body } });
    },
    spawn(to, runName, input, key) {
      io.out.messages.push({
        to,
        message: {
          _tag: "Submit",
          key,
          run: runName,
          input,
          replyTo: { ...core.settings.self(), runId: run.id },
        },
      });
    },

    next: (step, state) => ({ _tag: "Next", step, state }),
    wait: (step, state, options) => ({
      _tag: "Wait",
      step,
      state,
      timeoutMs: options?.timeoutMs ?? null,
    }),
    sleep: (step, state, ms) => ({ _tag: "Sleep", step, state, ms }),
    done: (state, outcome) => ({ _tag: "Done", state, outcome }),
  };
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
