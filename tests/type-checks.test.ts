import { expectTypeOf, test } from "vite-plus/test";
import { acktors } from "../src/acktors.ts";
import { defineRun, type AnyRun } from "../src/define-run.ts";
import { nodeHost } from "../src/node-host.ts";
import type { StandardSchemaV1 } from "../src/state-shape-check.ts";

const counter: StandardSchemaV1<unknown, { n: number }> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => ({ value: value as { n: number } }),
  },
};

test("step names and state infer from the definition, and any run fits AnyRun", () => {
  const run = defineRun({
    state: counter,
    start: (input: string) => ({ step: "first", state: { n: input.length } }),
    steps: {
      first: async (s, run) => run.next("second", { n: s.n + 1 }),
      second: (s, run) => run.done(s, "ok"),
    },
  });
  expectTypeOf<Parameters<typeof run.start>[0]>().toEqualTypeOf<string>();
  expectTypeOf(run).toExtend<AnyRun>();

  defineRun({
    state: counter,
    start: () => ({ step: "a", state: { n: 1 } }),
    // @ts-expect-error "zzz" is not a step
    steps: { a: (s, r) => r.next("zzz", s) },
  });
  defineRun({
    state: counter,
    // @ts-expect-error start names a missing step
    start: () => ({ step: "nope", state: { n: 1 } }),
    steps: { a: (s, r) => r.done(s) },
  });
});

test("inside acktors(), step names stay literal and a run without input accepts any input", () => {
  const ak = acktors(nodeHost(), {
    runs: {
      bare: defineRun({
        state: counter,
        start: () => ({ step: "only", state: { n: 0 } }),
        steps: { only: (s, r) => r.done(s) },
      }),
      typed: defineRun({
        state: counter,
        start: (n: number) => ({ step: "only", state: { n } }),
        steps: { only: (s, r) => r.done(s) },
      }),
    },
  });
  ak.submit("bare", null, { key: "a" });
  ak.submit("typed", 1, { key: "b" });
  // @ts-expect-error typed takes a number
  ak.submit("typed", "one", { key: "c" });
  // @ts-expect-error no run with that name
  ak.submit("missing", null, { key: "d" });
});
