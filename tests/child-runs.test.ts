import { expect, test, vi } from "vite-plus/test";
import { defineRun, type Address } from "../src/define-run.ts";
import type { Inbound } from "../src/incoming-messages.ts";
import { anything, Clock, TestObject } from "./test-helpers.ts";

vi.spyOn(console, "error").mockImplementation(() => {});

/** Two objects on one clock; `deliver` hands messages straight to the other one's inbox. */
function pair(options: { failDeliveries?: number } = {}) {
  const clock = new Clock();
  let failures = options.failDeliveries ?? 0;
  const objects: Record<string, TestObject<never>> = {};
  const deliver = async (to: Address, message: Inbound) => {
    if (failures-- > 0) throw new Error("internal error");
    objects[to.name]?.ak.receive(message);
  };
  const child = defineRun({
    state: anything<string>(),
    start: (question: string) => ({ step: "think", state: question }),
    steps: {
      think: (s, r) => r.wait("answer", s, { timeoutMs: 10 * 60_000 }),
      answer: (s, r) => r.done(s, `answer to ${s}`),
    },
  });
  const parent = defineRun({
    state: anything<{ replies: unknown[] }>(),
    start: () => ({ step: "ask", state: { replies: [] } }),
    steps: {
      ask: (s, r) => (
        r.spawn({ ns: "obj", name: "child" }, "child", "why", "q1"),
        r.wait("collect", s)
      ),
      collect: (s, r) =>
        r.done(
          { replies: r.mail.map((m) => m.body) },
          r.mail.map((m) => m.body),
        ),
    },
  });
  const make = (name: string) =>
    new TestObject(
      () => ({ runs: { parent, child }, deliver, self: () => ({ ns: "obj", name }) }),
      clock,
    ) as unknown as TestObject<never>;
  objects["parent"] = make("parent");
  objects["child"] = make("child");
  /** Run both objects until nothing is due within `horizonMs`. */
  const both = async (horizonMs = 60 * 60_000) => {
    const end = clock.t + horizonMs;
    for (let i = 0; i < 20; i++) {
      await objects["parent"]!.drive(0);
      await objects["child"]!.drive(0);
      const next = [objects["parent"]!.alarmAt(), objects["child"]!.alarmAt()].filter(
        (t): t is number => t !== null,
      );
      if (next.length === 0 || Math.min(...next) > end) return;
      clock.t = Math.max(clock.t, Math.min(...next));
    }
  };
  return { parent: objects["parent"]!, child: objects["child"]!, both };
}

const submitParent = (obj: TestObject<never>) =>
  obj.ak.receive({ _tag: "Submit", key: "p", run: "parent", input: null });

test("a child's outcome comes back to the parent as mail", async () => {
  const { parent, child, both } = pair();
  submitParent(parent);
  await both(1_000);
  child.ak.mail("q1", "go", "go-1");
  await both();
  expect(parent.ak.read().find((e) => e.kind === "outcome")?.body).toEqual([
    { from: "q1", status: "done", outcome: "answer to why" },
  ]);
});

test("a failing delivery is retried until accepted, and the child starts once", async () => {
  const { parent, child, both } = pair({ failDeliveries: 3 });
  submitParent(parent);
  await both();
  expect(child.host.exec("SELECT count(*) AS n FROM _acktors_runs")[0]?.["n"]).toBe(1);
  expect(parent.ak.read().filter((e) => e.kind === "delivery-retry")).toHaveLength(1);
});

test("cancelling the parent cancels the child", async () => {
  const { parent, child, both } = pair();
  submitParent(parent);
  await both(1_000);
  expect(child.ak.run("q1")?.status).toBe("waiting");
  parent.ak.cancel("p", "user stopped it");
  await both(1_000);
  expect(child.ak.run("q1")?.status).toBe("cancelled");
});
