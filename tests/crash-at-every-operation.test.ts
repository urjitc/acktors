import { expect, test, vi } from "vite-plus/test";
import { defineRun } from "../src/define-run.ts";
import { Crash, TestObject, type Life } from "./test-helpers.ts";

vi.spyOn(console, "error").mockImplementation(() => {});

type Msg =
  | { role: "user"; text: string }
  | { role: "assistant"; tool?: { name: string }; final?: string }
  | { role: "tool"; name: string; result: unknown };

/** The outside world: a scripted model and four tools, counting every effect. */
class World {
  rollbacks = 0;
  slackPosts: string[] = [];
  prs = new Set<string>();

  model(messages: readonly Msg[]): Msg {
    const done = (name: string) =>
      messages.some(
        (m) => m.role === "tool" && m.name === name && !(m.result as { unknown?: boolean }).unknown,
      );
    if (!done("query_logs")) return { role: "assistant", tool: { name: "query_logs" } };
    if (!done("rollback_deploy")) return { role: "assistant", tool: { name: "rollback_deploy" } };
    if (!done("open_pr")) return { role: "assistant", tool: { name: "open_pr" } };
    if (!done("post_slack")) return { role: "assistant", tool: { name: "post_slack" } };
    return { role: "assistant", final: "Rolled back, opened a PR, told the team." };
  }
}

/** An incident agent: think (model), act (one tool), repeat. Outside calls are crash points. */
function incidentAgent(world: World, self: Life) {
  const call = <T>(fn: () => T) => self.crasher.call(async () => fn());
  return defineRun({
    state: {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) => ({ value: value as { messages: Msg[] } }),
      },
    },
    start: (text: string) => ({
      step: "think",
      state: { messages: [{ role: "user", text }] as Msg[] },
    }),
    steps: {
      async think(s, r) {
        const reply = await r.safe("model", () => call(() => world.model(s.messages)));
        const messages = [...s.messages, reply];
        return reply.role === "assistant" && reply.final
          ? r.done({ messages }, reply.final)
          : r.next("act", { messages });
      },
      async act(s, r) {
        const last = s.messages.at(-1);
        const name = last?.role === "assistant" ? (last.tool?.name ?? "") : "";
        let result: unknown;
        if (name === "query_logs")
          result = await r.safe("query_logs", () => call(() => ({ lines: 3 })));
        else if (name === "open_pr")
          result = await r.keyed("open_pr", `${r.id}:pr`, (key) =>
            call(() => (world.prs.add(key), { pr: key })),
          );
        else if (name === "rollback_deploy") {
          const o = await r.once(
            "rollback_deploy",
            () => call(() => (world.rollbacks++, { rolledBack: true })),
            {
              verify: () => call(() => (world.rollbacks > 0 ? { rolledBack: true } : undefined)),
            },
          );
          result = o._tag === "Done" ? o.value : { unknown: true };
        } else if (name === "post_slack") {
          const o = await r.once(
            "post_slack",
            () => call(() => (world.slackPosts.push(r.id), { posted: true })),
            {
              verify: () =>
                call(() => (world.slackPosts.includes(r.id) ? { posted: true } : undefined)),
            },
          );
          result = o._tag === "Done" ? o.value : { unknown: true };
        }
        return r.next("think", { messages: [...s.messages, { role: "tool", name, result }] });
      },
    },
  });
}

/** One trial: the first life dies at op `at`; later lives restart and resend until the turn ends. */
async function trial(at: number) {
  const world = new World();
  const obj = new TestObject((self) => ({
    runs: { incident: incidentAgent(world, self) },
    leaseMs: 5_000,
  }));
  // The client sends, and resends after every reconnect; the inbox drops repeats.
  const life = async () => {
    obj.ak.submit("incident", "checkout p99 spiked", { key: "turn-1" });
    await obj.drive();
  };
  let firstLifeOps = 0;
  try {
    obj.restart(at);
    await life();
  } catch (error) {
    if (!(error instanceof Crash)) throw error;
  }
  firstLifeOps = obj.crasher.ops;
  for (let i = 0; i < 5 && obj.restart().ak.run("turn-1")?.status !== "done"; i++) await life();
  return { world, status: obj.restart().ak.run("turn-1")?.status, ops: firstLifeOps };
}

test("an incident turn survives a crash at every operation with each action done once", async () => {
  const baseline = await trial(Infinity);
  expect(baseline.status).toBe("done");
  const failures: string[] = [];
  for (let at = 1; at <= baseline.ops + 1; at++) {
    const { world, status } = await trial(at);
    const problems = [
      status !== "done" && `ended ${status}`,
      world.rollbacks !== 1 && `rolled back ${world.rollbacks}x`,
      world.slackPosts.length !== 1 && `posted ${world.slackPosts.length}x`,
      world.prs.size !== 1 && `${world.prs.size} PRs`,
    ].filter(Boolean);
    if (problems.length) failures.push(`op ${at}: ${problems.join(", ")}`);
  }
  expect(failures).toEqual([]);
  expect(baseline.ops).toBeGreaterThan(50);
});
