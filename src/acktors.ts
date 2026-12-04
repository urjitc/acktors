import { pushToClients, hello, type HelloOptions } from "./client-sync.ts";
import { migrate, TABLES } from "./database-tables.ts";
import type { Address, AnyRun, RunDefinition } from "./define-run.ts";
import { append, read, type LogEntry, type LogOptions, type ReadOptions } from "./event-log.ts";
import type { Host, Socket } from "./host.ts";
import { receive, type Inbound } from "./incoming-messages.ts";
import { deliverDue } from "./outgoing-messages.ts";
import { cancelRun, retryRun } from "./run-lifecycle.ts";
import { nextDue, runDueStep } from "./run-next-step.ts";
import { load, type RunStatus } from "./saved-run.ts";
import { commit, type NotPromise, type Tx } from "./transaction.ts";

export interface AcktorsOptions<R extends Record<string, AnyRun>> {
  /** The runs this object can execute, by name. */
  readonly runs: R;
  /** This object's own address, so children can reply to it. Needed only for `spawn`. */
  readonly self?: () => Address;
  /** Hand a message to another object's `receive` (for Cloudflare: an RPC call on its stub). */
  readonly deliver?: (to: Address, message: Inbound) => Promise<void>;
  /** How long a step may run before a crash is assumed and it's retried. Default 30 s. */
  readonly leaseMs?: number;
  /** Tries per step (crashes and errors) before the run fails. Default 5. */
  readonly maxAttempts?: number;
  /** How long finished runs, message keys and log entries are kept. Default 7 days. */
  readonly retentionMs?: number;
}

export interface RunInfo {
  readonly id: string;
  readonly run: string;
  readonly status: RunStatus;
  readonly step: string;
  readonly attempts: number;
}

/** A transaction that can also append to the event log. */
export interface AcktorsTx extends Tx {
  log(kind: string, body: unknown, options?: LogOptions): LogEntry;
}

export interface Settings {
  readonly runs: Readonly<Record<string, AnyRun>>;
  readonly self: () => Address;
  readonly deliver: (to: Address, message: Inbound) => Promise<void>;
  readonly leaseMs: number;
  readonly maxAttempts: number;
  readonly retentionMs: number;
}

/** What the internal pieces share: the host, the settings, and a commit that logs and re-arms. */
export interface Core {
  readonly host: Host;
  readonly settings: Settings;
  readonly commit: <T>(fn: (tx: AcktorsTx) => NotPromise<T>) => T;
  /** Runs whose saved position was already checked against the code since this object started. */
  readonly checked: Set<string>;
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
    retentionMs: options.retentionMs ?? 7 * DAY,
  };

  let alarmAt: number | null | undefined;
  let inAlarm = false;
  let lastHousekeeping = 0;

  const core: Core = {
    host,
    settings,
    checked: new Set(),
    commit: (fn) => {
      const entries: LogEntry[] = [];
      return commit(host, (tx) => {
        tx.afterCommit(() => {
          rearm();
          pushToClients(core, entries);
        });
        return fn({
          ...tx,
          log: (kind, body, opts) => {
            const entry = append(tx, host.now(), kind, body, opts);
            entries.push(entry);
            return entry;
          },
        });
      });
    },
  };

  // The alarm handler re-arms once at the end, so commits inside it skip this.
  function rearm(): void {
    if (inAlarm) return;
    const due = nextDue(core);
    if (due === alarmAt) return;
    if (due === null) host.deleteAlarm();
    else host.setAlarm(due);
    alarmAt = due;
  }

  // While steps run, keep an alarm a lease ahead, so a crash mid-batch still resumes.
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
    const cutoff = now - settings.retentionMs;
    host.exec("DELETE FROM _acktors_log WHERE at < ?", cutoff);
    host.exec("DELETE FROM _acktors_inbox WHERE at < ?", cutoff);
    host.exec("DELETE FROM _acktors_runs WHERE ended < ?", cutoff);
  }

  migrate(host, "acktors", TABLES);
  rearm();

  return {
    /** Save your own table writes and log entries together, then push the entries to clients. */
    commit: core.commit,
    /** Accept a message once per key. False means a repeat, already acted on. */
    receive: (message: Inbound): boolean => receive(core, message),
    /** Start a run. `key` names it and dedupes repeats, so a retried request starts it once. */
    submit<K extends keyof R & string>(
      run: K,
      input: InputOf<R[K]>,
      opts: { readonly key: string; readonly lane?: string },
    ): boolean {
      return receive(core, { _tag: "Submit", run, input, ...opts });
    },
    /** Mail for a run (an approval, a user's follow-up). Deduped by key. */
    mail: (runId: string, body: unknown, key: string): boolean =>
      receive(core, { _tag: "Mail", key, runId, body }),
    cancel: (runId: string, reason = "cancelled"): boolean =>
      core.commit((tx) => cancelRun(core, tx, runId, reason)),
    /** Give a failed run new attempts at the step it failed on. */
    retry: (runId: string): boolean => core.commit((tx) => retryRun(core, tx, runId)),

    /** The alarm handler. Delivers outgoing messages and runs due steps. Never throws. */
    async alarm(): Promise<void> {
      alarmAt = null;
      if (inAlarm) return keepLease();
      inAlarm = true;
      try {
        for (let i = 0; i < MAX_STEPS_PER_ALARM; i++) {
          keepLease();
          await deliverDue(core);
          if (!(await runDueStep(core))) break;
        }
        await deliverDue(core);
        housekeeping();
      } catch (error) {
        console.error("acktors: alarm", error);
      } finally {
        inAlarm = false;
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
      const run = load(host, id);
      return (
        run && {
          id: run.id,
          run: run.def,
          status: run.status,
          step: run.step,
          attempts: run.attempts,
        }
      );
    },
  };
}

export type Acktors = ReturnType<typeof acktors>;
