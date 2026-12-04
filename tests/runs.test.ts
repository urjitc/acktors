import { describe, expect, test, vi } from "vite-plus/test";
import { defineRun } from "../src/define-run.ts";
import type { LogEntry } from "../src/event-log.ts";
import { anything, TestObject } from "./test-helpers.ts";

vi.spyOn(console, "error").mockImplementation(() => {});

const outcome = (obj: { ak: { read(): LogEntry[] } }) =>
  obj.ak.read().find((e) => e.kind === "outcome")?.body;

test("a message key is accepted once", () => {
  const obj = new TestObject(() => ({
    runs: {
      noop: defineRun({
        state: anything<null>(),
        start: () => ({ step: "a", state: null }),
        steps: { a: (s, r) => r.done(s) },
      }),
    },
  }));
  expect(obj.ak.submit("noop", null, { key: "k" })).toBe(true);
  expect(obj.ak.submit("noop", null, { key: "k" })).toBe(false);
  expect(obj.host.exec("SELECT count(*) AS n FROM _acktors_runs")[0]?.["n"]).toBe(1);
});

describe("steps", () => {
  test("a finished step never runs again after a restart", async () => {
    const calls: string[] = [];
    let die = true;
    const obj = new TestObject((self) => ({
      runs: {
        counter: defineRun({
          state: anything<{ n: number }>(),
          start: (n: number) => ({ step: "add", state: { n } }),
          steps: {
            add: (s, r) => (calls.push("add"), r.next("double", { n: s.n + 1 })),
            double: (s, r) => {
              calls.push("double");
              if (die) {
                die = false;
                self.crasher.dead = true;
                throw new Error("reset");
              }
              return r.done(s, s.n * 2);
            },
          },
        }),
      },
    }));
    obj.ak.submit("counter", 3, { key: "r1" });
    await obj.drive();
    obj.restart();
    await obj.drive();
    expect(calls).toEqual(["add", "double", "double"]);
    expect(outcome(obj)).toBe(8);
  });

  test("a step that keeps throwing fails the run, and retry() resumes it", async () => {
    let failures = 3;
    const obj = new TestObject(() => ({
      maxAttempts: 3,
      runs: {
        flaky: defineRun({
          state: anything<null>(),
          start: () => ({ step: "a", state: null }),
          steps: {
            a: (s, r) => {
              if (failures-- > 0) throw new Error("nope");
              return r.done(s, "ok");
            },
          },
        }),
      },
    }));
    obj.ak.submit("flaky", null, { key: "f" });
    await obj.drive();
    expect(obj.ak.run("f")?.status).toBe("failed");
    expect(obj.ak.retry("f")).toBe(true);
    await obj.drive();
    expect(obj.ak.run("f")?.status).toBe("done");
  });

  test("runs on one lane go one at a time, in submit order", async () => {
    const order: string[] = [];
    const obj = new TestObject(() => ({
      runs: {
        job: defineRun({
          state: anything<string>(),
          start: (name: string) => ({ step: "a", state: name }),
          steps: {
            a: (s, r) => (order.push(`${s}:a`), r.next("b", s)),
            b: (s, r) => (order.push(`${s}:b`), r.done(s)),
          },
        }),
      },
    }));
    obj.ak.submit("job", "x", { key: "x", lane: "main" });
    obj.ak.submit("job", "y", { key: "y", lane: "main" });
    expect(obj.ak.run("y")?.status).toBe("queued");
    await obj.drive();
    expect(order).toEqual(["x:a", "x:b", "y:a", "y:b"]);
  });

  test("a step writes at most 3 rows", async () => {
    const obj = new TestObject(() => ({
      runs: {
        steps: defineRun({
          state: anything<number>(),
          start: () => ({ step: "a", state: 0 }),
          steps: { a: (s, r) => (s < 10 ? r.next("a", s + 1) : r.done(s)) },
        }),
      },
    }));
    obj.ak.submit("steps", null, { key: "s" });
    await obj.ak.alarm(); // the first step
    const before = obj.rowsWritten();
    await obj.ak.alarm(); // the other 10
    expect((obj.rowsWritten() - before) / 10).toBeLessThanOrEqual(3.2);
  });
});

describe("waits", () => {
  const approval = defineRun({
    state: anything<null>(),
    start: () => ({ step: "ask", state: null }),
    steps: {
      ask: (s, r) => r.wait("decide", s, { timeoutMs: 60_000 }),
      decide: (s, r) => r.done(s, r.timedOut ? "timed out" : r.mail[0]?.body),
    },
  });

  test("wait() resumes when mail arrives and hands it to the step", async () => {
    const obj = new TestObject(() => ({ runs: { approval } }));
    obj.ak.submit("approval", null, { key: "a" });
    await obj.drive(1_000);
    expect(obj.ak.run("a")?.status).toBe("waiting");
    obj.ak.mail("a", "approved", "approve-1");
    await obj.drive(1_000);
    expect(outcome(obj)).toBe("approved");
  });

  test("wait() resumes with timedOut when no mail arrives in time", async () => {
    const obj = new TestObject(() => ({ runs: { approval } }));
    obj.ak.submit("approval", null, { key: "a" });
    await obj.drive();
    expect(outcome(obj)).toBe("timed out");
  });

  test("sleep() ignores mail and resumes after the time passes", async () => {
    const obj = new TestObject(() => ({
      runs: {
        nap: defineRun({
          state: anything<null>(),
          start: () => ({ step: "a", state: null }),
          steps: {
            a: (s, r) => r.sleep("b", s, 30_000),
            b: (s, r) => r.done(s, { mail: r.mail.length }),
          },
        }),
      },
    }));
    obj.ak.submit("nap", null, { key: "n" });
    await obj.drive(1_000);
    obj.ak.mail("n", "hello", "m1");
    await obj.drive(1_000);
    expect(obj.ak.run("n")?.status).toBe("waiting");
    await obj.drive();
    expect(outcome(obj)).toEqual({ mail: 1 });
  });
});

test("housekeeping forgets log entries, message keys and finished runs older than the retention", async () => {
  const obj = new TestObject(() => ({
    retentionMs: 60_000,
    runs: {
      quick: defineRun({
        state: anything<null>(),
        start: () => ({ step: "a", state: null }),
        steps: { a: (s, r) => r.done(s) },
      }),
    },
  }));
  obj.ak.submit("quick", null, { key: "old" });
  await obj.drive();
  obj.clock.t += 2 * 60_000;
  obj.ak.commit((tx) => void tx.log("note", "recent"));
  await obj.ak.alarm();
  expect(obj.ak.read().map((e) => e.body)).toEqual(["recent"]);
  expect(obj.ak.run("old")).toBeUndefined();
  expect(obj.ak.submit("quick", null, { key: "old" })).toBe(true);
});
