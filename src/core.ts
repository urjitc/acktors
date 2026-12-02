import type { NotPromise, Tx } from "./commit.ts";
import type { Host } from "./host.ts";
import type { LogEntry, LogOptions } from "./log.ts";
import type { Address, AnyRun } from "./runs/define.ts";
import type { Inbound } from "./inbox.ts";

/** A commit that can also append to the log. */
export interface CoreTx extends Tx {
  log(kind: string, body: unknown, options?: LogOptions): LogEntry;
}

export interface Settings {
  readonly runs: Readonly<Record<string, AnyRun>>;
  readonly self: () => Address;
  readonly deliver: (to: Address, message: Inbound) => Promise<void>;
  readonly leaseMs: number;
  readonly maxAttempts: number;
  readonly retention: {
    readonly logEntries: number;
    readonly inboxMs: number;
    readonly finishedRunsMs: number;
  };
}

/** What the pieces share: the host, the settings, and a commit that logs, pushes and re-arms. */
export interface Core {
  readonly host: Host;
  readonly settings: Settings;
  commit<T>(fn: (tx: CoreTx) => NotPromise<T>): T;
  /** Run ids whose saved position was checked against the code in this object life. */
  readonly checked: Set<string>;
}

/** Acktors' tables, owner "acktors". Forward-only: append steps, never edit one that shipped. */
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
