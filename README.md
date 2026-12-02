# Acktors

Multi-step work on Cloudflare Durable Objects that happens exactly once, through crashes and
deploys: charging a card and emailing the receipt, sending an alert, syncing to another service, or
an AI agent running its tools.

A Durable Object can reset at any moment: a deploy, an out-of-memory kill, a platform restart. Code
that does several things in a row then either loses the work or does some of it twice. Acktors runs that work as **named steps with saved progress**: a finished step
never runs again, an outside call says how it may be retried, and a call cut off by a crash comes
back as `Unknown` instead of happening twice.

It's a set of helpers you attach to your own Durable Object. There's no base class.

```ts
import { DurableObject } from "cloudflare:workers";
import { acktors, defineRun, durableObjectHost } from "acktors";
import { z } from "zod";

const incident = defineRun({
  state: z.object({ notes: z.array(z.string()) }),
  start: (report: string) => ({ step: "investigate", state: { notes: [report] } }),
  steps: {
    async investigate(s, run) {
      const logs = await run.safe("query_logs", () => queryLogs()); // fine to repeat
      return run.next("rollback", { notes: [...s.notes, logs] });
    },
    async rollback(s, run) {
      const result = await run.once("rollback", () => rollbackDeploy(), {
        verify: () => deployStatus().then((d) => (d.rolledBack ? d : undefined)), // after a crash: did it happen?
      });
      run.send(
        { text: result._tag === "Done" ? "Rolled back" : "Rollback status unknown" },
        { channel: "chat" },
      );
      return run.wait("announce", s, { timeoutMs: 10 * 60_000 }); // until a human approves
    },
    async announce(s, run) {
      if (run.timedOut) return run.done(s, "no approval");
      await run.keyed("post_slack", `${run.id}:slack`, (key) => postSlack(key)); // deduped by the key
      return run.done(s, "resolved");
    },
  },
});

export class Thread extends DurableObject {
  ak = acktors(durableObjectHost(this.ctx), { runs: { incident } });

  report(id: string, text: string) {
    return this.ak.submit("incident", text, { key: id }); // a resent request starts it once
  }
  approve(runId: string) {
    return this.ak.mail(runId, "approved", `${runId}:approve`);
  }
  alarm() {
    return this.ak.alarm();
  }
}
```

## What you get

- **Inbox:** every message carries a key, accepted once.
- **Effects:** `safe`, `keyed(key)`, `once` (with an optional `verify`), and `send` to clients.
- **Runs:** named steps, saved after each one; `wait` for mail with a timeout, `sleep`; lanes run
  one at a time; step names are checked at compile time.
- **Deploy safety:** on resume, the saved step and state are checked against the code (any
  Standard Schema: zod, valibot, arktype). A misfit runs `upgrade`, or pauses the run until code
  that fits is deployed. It never fails it.
- **Child runs:** `spawn` a run on another object; messages go through an outbox that retries until
  delivered, and the outcome comes back as mail. Cancelling a parent cancels its children.
- **Client sync:** clients resume the log from their last cursor, with no gaps and no repeats.

## Testing

`acktors/node` runs the same core on `node:sqlite`, so tests can crash an object at any operation
and restart it from the same database.

## Status

Pre-release. The API will change.
