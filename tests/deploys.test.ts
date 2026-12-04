import { expect, test, vi } from "vite-plus/test";
import { defineRun } from "../src/define-run.ts";
import { SYSTEM_CHANNEL } from "../src/event-log.ts";
import { shaped, TestObject } from "./test-helpers.ts";

vi.spyOn(console, "error").mockImplementation(() => {});

type V1 = { count: number };
type V2 = { count: number; label: string };

const v1 = defineRun({
  state: shaped<V1>((v) => typeof (v as V1).count === "number", "count must be a number"),
  start: () => ({ step: "a", state: { count: 1 } }),
  steps: { a: (s, r) => r.wait("b", s), b: (s, r) => r.done(s, s) },
});

const v2 = (withUpgrade: boolean) =>
  defineRun({
    state: shaped<V2>((v) => typeof (v as V2).label === "string", "label is required"),
    start: () => ({ step: "a", state: { count: 1, label: "new" } }),
    steps: { a: (s, r) => r.wait("b", s), b: (s, r) => r.done(s, s) },
    ...(withUpgrade
      ? {
          upgrade: (saved: { step: string; state: unknown }) => ({
            step: saved.step as "a" | "b",
            state: { ...(saved.state as V1), label: "upgraded" },
          }),
        }
      : {}),
  });

test("a run whose saved state no longer fits pauses, logs why once, and resumes once an upgrade ships", async () => {
  let code: "v1" | "v2" | "v2 with upgrade" = "v1";
  const obj = new TestObject(() => ({
    runs: { job: code === "v1" ? v1 : v2(code === "v2 with upgrade") },
  }));
  obj.ak.submit("job", null, { key: "j" });
  await obj.drive(1_000);

  code = "v2";
  obj.restart();
  obj.ak.mail("j", "go", "m1");
  await obj.drive(2 * 60 * 60_000);
  expect(obj.ak.run("j")?.status).toBe("blocked");
  const blocked = obj.ak
    .read({ channels: [SYSTEM_CHANNEL] })
    .filter((e) => e.run === "j" && e.kind === "blocked");
  expect(blocked).toHaveLength(1);

  code = "v2 with upgrade";
  obj.restart();
  await obj.drive();
  expect(obj.ak.read().find((e) => e.kind === "outcome")?.body).toEqual({
    count: 1,
    label: "upgraded",
  });
});
