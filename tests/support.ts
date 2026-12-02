import { DatabaseSync } from "node:sqlite";
import { acktors, type AcktorsOptions } from "../src/acktors.ts";
import type { Host } from "../src/host.ts";
import { nodeHost, type NodeHost } from "../src/hosts/node.ts";
import type { AnyRun } from "../src/runs/define.ts";
import type { StandardSchemaV1 } from "../src/schema.ts";

/** A schema that accepts anything, for tests that don't care about shape. */
export const anything = <T>(): StandardSchemaV1<unknown, T> => ({
  "~standard": { version: 1, vendor: "test", validate: (value) => ({ value: value as T }) },
});

/** A schema built from a predicate, with a fixed issue message. */
export const shaped = <T>(
  ok: (v: unknown) => boolean,
  message: string,
): StandardSchemaV1<unknown, T> => ({
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => (ok(value) ? { value: value as T } : { issues: [{ message }] }),
  },
});

export class Crash extends Error {
  constructor(readonly at: number) {
    super(`crash at op ${at}`);
  }
}

/**
 * Dies at operation `at`: that op throws, and so does every later one, like an object that was
 * reset mid-flight. Ops are host calls and outside calls made through `op`. A transaction that
 * crashes rolls back, as on Cloudflare.
 */
export class Crasher {
  ops = 0;
  dead = false;
  constructor(readonly at = Infinity) {}

  op<T>(run: () => T): T {
    if (this.dead) throw new Crash(this.at);
    if (++this.ops === this.at) {
      this.dead = true;
      throw new Crash(this.at);
    }
    return run();
  }

  /** An outside call with crash points before it and after it returns (the effect happened). */
  async call<T>(fn: () => Promise<T>): Promise<T> {
    this.op(() => undefined);
    const value = await fn();
    return this.op(() => value);
  }

  wrap(host: NodeHost): NodeHost {
    return {
      ...host,
      exec: (query, ...params) => this.op(() => host.exec(query, ...params)),
      transaction: (fn) => this.op(() => host.transaction(fn)),
      setAlarm: (at) => this.op(() => host.setAlarm(at)),
      deleteAlarm: () => this.op(() => host.deleteAlarm()),
    };
  }
}

/** A clock tests move by hand. */
export class Clock {
  constructor(public t = 1_000_000) {}
  now = (): number => this.t;
}

/** What a run definition in a test may use from its object: the current life's crasher. */
export interface Life {
  readonly crasher: Crasher;
}

/**
 * One object: a database that outlives restarts, and the Acktors instance of its current life.
 * `restart()` drops the instance (and anything in memory) and builds a new one, as a reset does.
 */
export class TestObject<R extends Record<string, AnyRun>> {
  readonly db = new DatabaseSync(":memory:");
  readonly clock: Clock;
  crasher = new Crasher();
  host!: NodeHost;
  ak!: ReturnType<typeof acktors<R>>;

  constructor(
    private readonly options: (life: Life) => AcktorsOptions<R>,
    clock = new Clock(),
  ) {
    this.clock = clock;
    this.restart();
  }

  restart(crashAt = Infinity): this {
    this.crasher = new Crasher(crashAt);
    this.host = this.crasher.wrap(nodeHost(this.db, { now: this.clock.now }));
    this.ak = acktors(this.host as Host, this.options(this));
    return this;
  }

  /** Writes made so far on this database connection, as SQLite counts them. */
  rowsWritten(): number {
    return Number(this.db.prepare("SELECT total_changes() AS n").get()?.["n"]);
  }

  alarmAt(): number | null {
    return (
      Number(this.db.prepare("SELECT at FROM _acktors_node_alarm").get()?.["at"] ?? NaN) || null
    );
  }

  /**
   * Fire the alarm whenever it's due, moving the clock forward to it, until nothing is scheduled
   * within `horizonMs` or this life dies. Returns true if the life died.
   */
  async drive(horizonMs = 60 * 60_000): Promise<boolean> {
    const end = this.clock.t + horizonMs;
    for (let i = 0; i < 10_000; i++) {
      if (this.crasher.dead) return true;
      const at = this.alarmAt();
      if (at === null || at > end) return false;
      this.clock.t = Math.max(this.clock.t, at);
      await this.ak.alarm();
      if (this.crasher.dead) return true;
    }
    throw new Error("drive: too many alarms");
  }
}
