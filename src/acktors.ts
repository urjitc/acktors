import { commit as rawCommit, type NotPromise } from "./commit.ts";
import type { Core, CoreTx, Settings } from "./core.ts";
import { TABLES } from "./core.ts";
import type { Host, Socket } from "./host.ts";
import { receive, type Inbound } from "./inbox.ts";
import { append, read, trim, type LogEntry, type LogOptions, type ReadOptions } from "./log.ts";
import { migrate, type Migration } from "./migrate.ts";
import { drain } from "./outbox.ts";
import type { Address, AnyRun, RunDefinition } from "./runs/define.ts";
import { cancelRun, nextDue, retryRun, runDueStep, type RunStatus } from "./runs/engine.ts";
import { hello, push, type HelloOptions } from "./sync.ts";

export interface AcktorsOptions<R extends Record<string, AnyRun>> {
  /** The runs this object can execute, by name. */
  readonly runs: R;
  /** This object's own address, so children can reply to it. Needed only for `spawn`. */
  readonly self?: () => Address;
  /** Hand a message to another object's `receive` (for Cloudflare: an RPC call on its stub). */
  readonly deliver?: (to: Address, message: Inbound) => Promise<void>;
  /** How long a claimed step may run before a crash is assumed and it's retried. Default 30 s. */
  readonly leaseMs?: number;
  /** Tries per step (crashes and errors) before the run fails. Default 5. */
  readonly maxAttempts?: number;
  readonly retention?: {
    /** Log entries kept per channel. Default 10 000. */
    readonly logEntries?: number;
    /** How long a message key is remembered for dedupe. Default 7 days. */
    readonly inboxMs?: number;
    /** How long a finished run's row is kept (its outcome stays in the log). Default 7 days. */
    readonly finishedRunsMs?: number;
  };
}

export interface RunInfo {
  readonly id: string;
  readonly run: string;
  readonly status: RunStatus;
  readonly step: string;
  readonly attempts: number;
}

type InputOf<D> = D extends RunDefinition<infer _S, infer I, infer _N> ? I : never;

const DAY = 24 * 60 * 60_000;
const HOUSEKEEPING_EVERY_MS = 60_000;
const MAX_STEPS_PER_ALARM = 50;

/**
 * Attach Acktors to an object. Call once, in the constructor, then route the object's events to
 * it: messages to `receive` or `submit`, the alarm to `alarm`, a new socket's first message to
 * `hello`. Creates its tables on first use.
 */
export function acktors<const R extends Record<string, AnyRun>>(
  host: Host,
  options: AcktorsOptions<R>,
) {
  const settings: Settings = {
    runs: options.runs,
    self:
      options.self ??
      (() => {
        throw new Error("spawn() needs the `self` option, so children know where to reply.");
      }),
    deliver:
      options.deliver ??
      (() => Promise.reject(new Error("Sending to another object needs the `deliver` option."))),
    leaseMs: options.leaseMs ?? 30_000,
    maxAttempts: options.maxAttempts ?? 5,
    retention: {
      logEntries: options.retention?.logEntries ?? 10_000,
      inboxMs: options.retention?.inboxMs ?? 7 * DAY,
      finishedRunsMs: options.retention?.finishedRunsMs ?? 7 * DAY,
    },
  };

  let alarmAt: number | null | undefined;
  let pumping = false;
  let lastHousekeeping = 0;

  const core: Core = {
    host,
    settings,
    checked: new Set(),
    commit<T>(fn: (tx: CoreTx) => NotPromise<T>): T {
      const entries: LogEntry[] = [];
      return rawCommit(host, (tx) => {
        const ctx: CoreTx = {
          ...tx,
          log: (kind, body, opts) => {
            const e = append(tx, host.now(), kind, body, opts);
            entries.push(e);
            return e;
          },
        };
        tx.afterCommit(() => {
          rearm();
          push(core, entries);
        });
        return fn(ctx);
      });
    },
  };

  /** Point the alarm at the earliest due work. Skipped while the alarm handler runs; it re-arms at the end. */
  function rearm(): void {
    if (pumping) return;
    const due = nextDue(core);
    if (due === alarmAt) return;
    if (due === null) host.deleteAlarm();
    else host.setAlarm(due);
    alarmAt = due;
  }

  /** During a batch, keep an alarm a lease ahead so a crash mid-batch still resumes. Refreshed at half the lease. */
  function keepLease(): void {
    const now = host.now();
    if (alarmAt != null && alarmAt - now > settings.leaseMs / 2) return;
    host.setAlarm(now + settings.leaseMs);
    alarmAt = now + settings.leaseMs;
  }

  function housekeeping(): void {
    const now = host.now();
    if (now - lastHousekeeping < HOUSEKEEPING_EVERY_MS) return;
    lastHousekeeping = now;
    trim(host, settings.retention.logEntries);
    host.exec("DELETE FROM _acktors_inbox WHERE at < ?", now - settings.retention.inboxMs);
    host.exec(
      "DELETE FROM _acktors_runs WHERE ended IS NOT NULL AND ended < ?",
      now - settings.retention.finishedRunsMs,
    );
  }

  migrate(host, "acktors", TABLES);
  rearm();

  return {
    /** Save your own table writes and log entries together, then push the entries to clients. */
    commit<T>(fn: (tx: CoreTx) => NotPromise<T>): T {
      return core.commit(fn);
    },
    /** Accept a message once per key. False means a repeat, already acted on. */
    receive: (message: Inbound): boolean => receive(core, message),
    /** Start a run. `key` names it and dedupes repeats, so a retried request starts it once. */
    submit<K extends keyof R & string>(
      run: K,
      input: InputOf<R[K]>,
      opts: { readonly key: string; readonly lane?: string },
    ): boolean {
      return receive(core, {
        _tag: "Submit",
        key: opts.key,
        run,
        input,
        ...(opts.lane === undefined ? {} : { lane: opts.lane }),
      });
    },
    /** Mail for a run (an approval, a user's follow-up). Deduped by key. */
    mail: (runId: string, body: unknown, key: string): boolean =>
      receive(core, { _tag: "Mail", key, runId, body }),
    cancel: (runId: string, reason = "cancelled"): boolean =>
      core.commit((tx) => cancelRun(core, tx, runId, reason)),
    /** Give a failed run new attempts at the step it failed on. */
    retry: (runId: string): boolean => core.commit((tx) => retryRun(core, tx, runId)),

    /** The alarm handler. Delivers the outbox and runs due steps. Never throws. */
    async alarm(): Promise<void> {
      alarmAt = null;
      if (pumping) return keepLease(); // fired during a long step: keep a lease alarm armed
      pumping = true;
      try {
        for (let i = 0; i < MAX_STEPS_PER_ALARM; i++) {
          keepLease();
          await drain(core);
          if (!(await runDueStep(core))) break;
        }
        await drain(core);
        housekeeping();
      } catch (error) {
        console.error("acktors: alarm", error);
      } finally {
        pumping = false;
        try {
          rearm();
        } catch (error) {
          console.error("acktors: re-arming the alarm", error);
        }
      }
    },

    hello: (socket: Socket, opts?: HelloOptions): void => hello(core, socket, opts),
    read: (opts?: ReadOptions): LogEntry[] => read(host, opts),
    run(id: string): RunInfo | undefined {
      const r = host.exec(
        "SELECT id, def, status, step, attempts FROM _acktors_runs WHERE id = ?",
        id,
      )[0];
      return (
        r && {
          id: String(r["id"]),
          run: String(r["def"]),
          status: String(r["status"]) as RunStatus,
          step: String(r["step"]),
          attempts: Number(r["attempts"]),
        }
      );
    },
    /** Migrations for your own tables, with the same once-and-in-order rules. */
    migrate: (owner: string, steps: readonly Migration[]): void => migrate(host, owner, steps),
  };
}

export type Acktors = ReturnType<typeof acktors>;
export type { LogOptions };
