import { describe, expect, test, vi } from "vite-plus/test";
import { defineRun } from "../src/runs/define.ts";
import { SYSTEM_CHANNEL, type LogEntry, type ReadOptions } from "../src/log.ts";
import { anything, shaped, TestObject } from "./support.ts";

vi.spyOn(console, "error").mockImplementation(() => {});

const kinds = (ak: { read(options: ReadOptions): LogEntry[] }, run: string) =>
  ak
    .read({ channels: [SYSTEM_CHANNEL] })
    .filter((e) => e.run === run)
    .map((e) => e.kind);

describe("inbox", () => {
  test("accepts a message key once", () => {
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

  test("logs a submit for an unknown run instead of throwing", () => {
    const obj = new TestObject(() => ({ runs: {} }));
    expect(obj.ak.receive({ _tag: "Submit", key: "k", run: "missing", input: null })).toBe(true);
    expect(kinds(obj.ak, "k")).toEqual(["rejected"]);
  });
});

describe("steps", () => {
  const counter = (calls: string[]) =>
    defineRun({
      state: anything<{ n: number }>(),
      start: (n: number) => ({ step: "add", state: { n } }),
      steps: {
        add: (s, r) => (calls.push("add"), r.next("double", { n: s.n + 1 })),
        double: (s, r) => (calls.push("double"), r.done({ n: s.n * 2 }, { result: s.n * 2 })),
      },
    });

  test("runs named steps in order and logs the outcome", async () => {
    const calls: string[] = [];
    const obj = new TestObject(() => ({ runs: { counter: counter(calls) } }));
    obj.ak.submit("counter", 3, { key: "r1" });
    await obj.drive();
    expect(calls).toEqual(["add", "double"]);
    expect(obj.ak.run("r1")?.status).toBe("done");
    expect(obj.ak.read().find((e) => e.kind === "outcome")?.body).toEqual({ result: 8 });
  });

  test("never re-runs a finished step after a restart", async () => {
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
                self.crasher.dead = true; // the object resets mid-step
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
    expect(obj.ak.read().find((e) => e.kind === "outcome")?.body).toBe(8);
  });

  test("a step that throws is retried, then the run fails, and retry() resumes it", async () => {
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
});

describe("effects", () => {
  const rollbackRun = (world: { rollbacks: number }, verify: boolean) =>
    defineRun({
      state: anything<{ result: unknown }>(),
      start: () => ({ step: "rollback", state: { result: null } }),
      steps: {
        async rollback(s, r) {
          const res = await r.once(
            "rollback",
            async () => (world.rollbacks++, "rolled back"),
            verify
              ? { verify: async () => (world.rollbacks > 0 ? "already rolled back" : undefined) }
              : {},
          );
          return r.done({ result: res });
        },
      },
    });

  // The object resets after the outside call returned, before the step's progress was saved.
  const crashAfterCall = async (verify: boolean) => {
    const world = { rollbacks: 0 };
    const run = rollbackRun(world, verify);
    let die = true;
    const obj = new TestObject((self) => ({
      runs: {
        rb: defineRun({
          ...run,
          steps: {
            rollback: async (s, r) => {
              const result = await run.steps.rollback(s, r);
              if (die) {
                die = false;
                self.crasher.dead = true;
                throw new Error("reset");
              }
              return result;
            },
          },
        }),
      },
    }));
    obj.ak.submit("rb", null, { key: "r" });
    await obj.drive();
    obj.restart();
    await obj.drive();
    const step = obj.ak
      .read()
      .filter((e) => e.kind === "step")
      .at(-1)?.body as { effects: { result: string }[] };
    return { world, result: step.effects[0]?.result };
  };

  test("a once call cut off by a crash comes back Unknown, and is not repeated", async () => {
    const { world, result } = await crashAfterCall(false);
    expect(world.rollbacks).toBe(1);
    expect(result).toBe("unknown");
  });

  test("verify settles a once call cut off by a crash, without repeating it", async () => {
    const { world, result } = await crashAfterCall(true);
    expect(world.rollbacks).toBe(1);
    expect(result).toBe("verified");
  });

  test("a second once call in one step is an error that names the fix", async () => {
    const obj = new TestObject(() => ({
      maxAttempts: 1,
      runs: {
        twice: defineRun({
          state: anything<null>(),
          start: () => ({ step: "a", state: null }),
          steps: {
            a: async (s, r) => {
              await r.once("x", async () => 1);
              await r.once("y", async () => 2);
              return r.done(s);
            },
          },
        }),
      },
    }));
    obj.ak.submit("twice", null, { key: "t" });
    await obj.drive();
    const error = obj.ak.read().find((e) => e.kind === "step-error")?.body as { error: string };
    expect(error.error).toContain("split the work into two steps");
  });

  test("send() reaches clients only with the step's progress", async () => {
    const obj = new TestObject(() => ({
      runs: {
        talk: defineRun({
          state: anything<null>(),
          start: () => ({ step: "a", state: null }),
          steps: { a: (s, r) => (r.send({ text: "hi" }, { channel: "chat" }), r.done(s)) },
        }),
      },
    }));
    const socket = obj.host.connect();
    obj.ak.hello(socket, { channels: ["chat"] });
    obj.ak.submit("talk", null, { key: "c" });
    await obj.drive();
    expect(socket.sent.map((m) => JSON.parse(m).body)).toEqual([{ text: "hi" }]);
  });
});

describe("waits", () => {
  const approval = defineRun({
    state: anything<{ decision: unknown }>(),
    start: () => ({ step: "ask", state: { decision: null } }),
    steps: {
      ask: (s, r) => r.wait("decide", s, { timeoutMs: 60_000 }),
      decide: (s, r) =>
        r.done(
          { decision: r.timedOut ? "timed out" : r.mail[0]?.body },
          r.timedOut ? "timed out" : r.mail[0]?.body,
        ),
    },
  });

  test("wait() resumes when mail arrives and hands it to the step", async () => {
    const obj = new TestObject(() => ({ runs: { approval } }));
    obj.ak.submit("approval", null, { key: "a" });
    await obj.drive(1_000);
    expect(obj.ak.run("a")?.status).toBe("waiting");
    obj.ak.mail("a", "approved", "approve-1");
    await obj.drive(1_000);
    expect(obj.ak.read().find((e) => e.kind === "outcome")?.body).toBe("approved");
  });

  test("wait() resumes with timedOut when no mail arrives in time", async () => {
    const obj = new TestObject(() => ({ runs: { approval } }));
    obj.ak.submit("approval", null, { key: "a" });
    await obj.drive();
    expect(obj.ak.read().find((e) => e.kind === "outcome")?.body).toBe("timed out");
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
    expect(obj.ak.read().find((e) => e.kind === "outcome")?.body).toEqual({ mail: 1 });
  });
});

describe("state-shape check", () => {
  type V1 = { count: number };
  type V2 = { count: number; label: string };
  const v1 = defineRun({
    state: shaped<V1>((v) => typeof (v as V1).count === "number", "count must be a number"),
    start: () => ({ step: "a", state: { count: 1 } }),
    steps: { a: (s, r) => r.wait("b", s), b: (s, r) => r.done(s, s) },
  });
  const v2Schema = shaped<V2>((v) => typeof (v as V2).label === "string", "label is required");
  const v2 = (upgrade: boolean) =>
    defineRun({
      state: v2Schema,
      start: () => ({ step: "a", state: { count: 1, label: "new" } }),
      steps: { a: (s, r) => r.wait("b", s), b: (s, r) => r.done(s, s) },
      ...(upgrade
        ? {
            upgrade: (saved: { step: string; state: unknown }) => ({
              step: saved.step as "a" | "b",
              state: { ...(saved.state as V1), label: "upgraded" },
            }),
          }
        : {}),
    });

  test("a run whose saved state no longer fits pauses, logs why once, and resumes after an upgrade ships", async () => {
    let code: "v1" | "v2" | "v2+upgrade" = "v1";
    const obj = new TestObject(() => ({
      runs: { job: code === "v1" ? v1 : v2(code === "v2+upgrade") },
    }));
    obj.ak.submit("job", null, { key: "j" });
    await obj.drive(1_000);
    code = "v2";
    obj.restart();
    obj.ak.mail("j", "go", "m1");
    await obj.drive(2 * 60 * 60_000);
    expect(obj.ak.run("j")?.status).toBe("blocked");
    expect(kinds(obj.ak, "j").filter((k) => k === "blocked")).toHaveLength(1);
    code = "v2+upgrade";
    obj.restart();
    await obj.drive();
    expect(obj.ak.read().find((e) => e.kind === "outcome")?.body).toEqual({
      count: 1,
      label: "upgraded",
    });
  });

  test("a renamed step is mapped by upgrade", async () => {
    let renamed = false;
    const before = defineRun({
      state: anything<null>(),
      start: () => ({ step: "old", state: null }),
      steps: { old: (s, r) => r.wait("old2", s), old2: (s, r) => r.done(s, "old code") },
    });
    const after = defineRun({
      state: anything<null>(),
      start: () => ({ step: "begin", state: null }),
      steps: { begin: (s, r) => r.wait("finish", s), finish: (s, r) => r.done(s, "new code") },
      upgrade: (saved) => (saved.step === "old2" ? { step: "finish", state: null } : undefined),
    });
    const obj = new TestObject(() => ({ runs: { job: renamed ? after : before } }));
    obj.ak.submit("job", null, { key: "j" });
    await obj.drive(1_000);
    renamed = true;
    obj.restart();
    obj.ak.mail("j", "go", "m1");
    await obj.drive();
    expect(obj.ak.read().find((e) => e.kind === "outcome")?.body).toBe("new code");
  });
});

describe("cost", () => {
  test("a step without effects or sends writes at most 3 rows", async () => {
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
    await obj.ak.alarm(); // first step, warms up
    const before = obj.rowsWritten();
    await obj.ak.alarm(); // the remaining 10 steps
    expect((obj.rowsWritten() - before) / 10).toBeLessThanOrEqual(3.2);
  });
});
