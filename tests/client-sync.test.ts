import { expect, test } from "vite-plus/test";
import { defineRun } from "../src/define-run.ts";
import { anything, TestObject } from "./test-helpers.ts";

const talker = defineRun({
  state: anything<null>(),
  start: () => ({ step: "a", state: null }),
  steps: {
    a: (s, r) => (r.send("one", { channel: "chat" }), r.next("b", s)),
    b: (s, r) => (r.send("two", { channel: "chat" }), r.done(s)),
  },
});

test("a client that reconnects with its cursor gets every entry once, in order", async () => {
  const obj = new TestObject(() => ({ runs: { talker } }));
  const first = obj.host.connect();
  obj.ak.hello(first, { channels: ["chat"] });
  obj.ak.submit("talker", null, { key: "t" });
  await obj.ak.alarm();
  const seen = first.sent.map((m) => JSON.parse(m) as { seq: number; body: unknown });
  first.close();
  const cursor = seen[0]!.seq;
  const second = obj.host.connect();
  obj.ak.hello(second, { after: cursor, channels: ["chat"] });
  const resumed = second.sent.map((m) => (JSON.parse(m) as { body: unknown }).body);
  expect([seen[0]!.body, ...resumed]).toEqual(["one", "two"]);
});
