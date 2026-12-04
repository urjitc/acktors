# Acktors

Multi-step work on Cloudflare Durable Objects that happens exactly once, even when the object restarts halfway through.

## The problem

A lot of work happens as a chain of steps. A shop charges a card, then emails the receipt. A safety app notices a hiker is overdue, then texts their emergency contacts. An AI agent asks a model what to do, runs a tool, and asks again.

On Cloudflare this kind of work often lives in a Durable Object: a small server with its own database, one per user, conversation or job. Cloudflare can restart that server at any moment, for a deploy, a memory limit or routine maintenance, and whatever was in memory is gone. Code written the usual way then does one of two things. It drops the work, so the user's request quietly disappears. Or it starts over, and repeats things that already happened, like charging the card a second time.

None of this shows up in normal testing, because restarts are rare and random. When we crash-tested three open-source apps built on Durable Objects, all three had bugs of this kind that nobody had reported.

## What Acktors does

The idea is simple. Save after every step, and write a note before every risky action.

You describe the work as named steps. After each step finishes, Acktors saves where the work is and what it knows. After a restart it picks up at the saved step, so a finished step never runs again.

Every call to the outside world says how it may be retried. A safe call, like reading logs or asking a model, is fine to repeat. A keyed call sends an ID the other side uses to ignore copies. A once call must happen at most once: Acktors saves "started" before making it, and if a restart cuts it off, it asks your check whether it happened. With no check, it says plainly that the outcome is unknown, instead of guessing.

Around that core sit the pieces real apps kept needing. Incoming messages are accepted once per ID, so a resent request doesn't start the work twice. A run can wait for a human's approval, with a timeout, for days if needed. A run can hand work to a run on another object; the message is saved first and retried until it arrives, and the answer comes back as mail. Clients that reconnect get exactly the updates they missed. And when you deploy new code, half-finished runs are checked against it: if their saved data no longer fits, your upgrade function maps it over, or that run pauses until code that fits ships.

It's a set of helpers you attach to your own Durable Object, not a base class you inherit from.

## What it looks like

```ts
const incident = defineRun({
  state: z.object({ notes: z.array(z.string()) }),
  start: (report: string) => ({ step: "investigate", state: { notes: [report] } }),
  steps: {
    async investigate(s, run) {
      const logs = await run.safe("read_logs", () => readLogs());
      return run.next("rollback", { notes: [...s.notes, logs] });
    },
    async rollback(s, run) {
      await run.once("rollback", () => rollbackDeploy(), {
        verify: () => checkIfRolledBack(),
      });
      return run.done(s, "rolled back");
    },
  },
});

export class Incident extends DurableObject {
  ak = acktors(durableObjectHost(this.ctx), { runs: { incident } });
  report(id: string, text: string) {
    return this.ak.submit("incident", text, { key: id });
  }
  alarm() {
    return this.ak.alarm();
  }
}
```

Step names are checked by TypeScript, so `run.next("rolback")` is a compile error rather than a surprise at 3 a.m.

## How it compares

A careful engineer can write this protection by hand. We watched one do it in about 170 lines for a single agent, and it held up as well as Acktors did. The catch is knowing every way things break. When we gave three AI coding agents an ordinary feature request instead of a list of failure cases, two of the three wrote code that lost 52 of 60 tasks after a single restart. Acktors is that careful version, by default.

The closest thing to Acktors is Cloudflare's own. Their Agents SDK is moving quickly in the same direction: it now has an experimental feature called Tasks, which gives a Durable Object named steps with saved results, sleeps, retries and keys that make repeats harmless, and their chat agents run every turn on it. It even tells your code which step a crash cut off, so you can check before repeating it. We take that as a good sign. When the platform's own team arrives at the same ideas, the problem is real and the shape of the answer is right.

The differences are in how explicit things are. Tasks resumes by running your function again from the top and skipping the steps it already saved, the way Temporal, Inngest and Cloudflare Workflows do. That works well when old tasks can keep running on old code. On Cloudflare they can't, because every paused task meets your newest code at the next deploy. In our tests, renaming one finished step in Tasks ran it again and charged a test card twice, with no error; the advice is to put a version in the step's name. Acktors saves which named step a run is on, so a mismatch is caught and the run pauses until code that fits ships. Acktors also makes each outside call say up front whether it is safe to repeat, keyed, or must happen once, and turns a cut-off once call into a plain "unknown" rather than leaving the check to you. And it covers a few things Tasks doesn't yet: waiting for a message or an approval with a timeout, messages between objects that retry until they arrive, and clients that catch up after reconnecting. It does this in about 1,200 lines, where Tasks sits on several thousand lines of Cloudflare's framework.

The Agents SDK also does much more than Acktors: streaming replies to the browser, model and tool plumbing, scheduling and React hooks. Acktors is only the reliability core, so it fits underneath an agent or a job you write yourself. If you already build on the Agents SDK, Tasks is the natural choice. Acktors is for people who want that core on its own, small enough to read in an afternoon.

## How we got here

This started as a lighter take on Cloudflare's agent toolkit. Sorting 158 of its reliability fixes by cause showed that over half traced back to one thing: no single saved record of where a task was. That became the core idea.

A first prototype survived about 4,000 simulated crashes without a single failure. Then we moved to real Cloudflare: 884 crash tests and six real deploys, with no repeated actions and no lost tasks. Real Cloudflare also corrected a few of our assumptions. Deploys turned out not to cut off busy objects, so the pitch moved from surviving deploys to surviving restarts. Code briefly ran older versions during one rollout, which is why a run that doesn't fit the code pauses instead of failing. And calls between objects failed for about 21 seconds at one point, which the retrying outbox absorbed without anyone noticing.

We then asked whether our own tests were biased toward us, and they were. Fixing them showed that careful hand-written code ties Acktors when the writer already knows what breaks. The case for Acktors is that most code isn't written that way. One more finding shaped the design: when a cut-off action was reported to real AI models as "unknown", they checked before retrying 117 times out of 120, against 50 out of 120 when it was reported as an error.

## Status

Pre-release. The library is about 1,200 lines and has been tested on real Cloudflare, but nobody outside has used it yet and the API will change.
