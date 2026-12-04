import { expect, test, vi } from "vite-plus/test";
import { defineRun } from "../src/define-run.ts";
import { anything, TestObject } from "./test-helpers.ts";

vi.spyOn(console, "error").mockImplementation(() => {});

test("a once call cut off by a crash comes back Unknown and is not repeated", async () => {
  let rollbacks = 0;
  let die = true;
  const obj = new TestObject((self) => ({
    runs: {
      rollback: defineRun({
        state: anything<{ result: unknown }>(),
        start: () => ({ step: "a", state: { result: null } }),
        steps: {
          async a(_, r) {
            const result = await r.once("rollback", async () => rollbacks++);
            if (die) {
              die = false;
              self.crasher.dead = true; // the object resets before the step is saved
              throw new Error("reset");
            }
            return r.done({ result }, result);
          },
        },
      }),
    },
  }));
  obj.ak.submit("rollback", null, { key: "r" });
  await obj.drive();
  obj.restart();
  await obj.drive();
  expect(rollbacks).toBe(1);
  expect(obj.ak.read().find((e) => e.kind === "outcome")?.body).toEqual({ _tag: "Unknown" });
});

test("send() reaches clients only once the step is saved", async () => {
  let fail = true;
  const obj = new TestObject(() => ({
    runs: {
      talk: defineRun({
        state: anything<null>(),
        start: () => ({ step: "a", state: null }),
        steps: {
          a: (s, r) => {
            r.send({ text: "hi" }, { channel: "chat" });
            if (fail) {
              fail = false;
              throw new Error("the step fails after sending");
            }
            return r.done(s);
          },
        },
      }),
    },
  }));
  const socket = obj.host.connect();
  obj.ak.hello(socket, { channels: ["chat"] });
  obj.ak.submit("talk", null, { key: "c" });
  await obj.drive();
  expect(socket.sent.map((m) => (JSON.parse(m) as { body: unknown }).body)).toEqual([
    { text: "hi" },
  ]);
});
