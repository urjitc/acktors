# Acktors

Durable work on Durable Objects: every step happens exactly once, even when the object restarts halfway through.

## The problem

A lot of work happens as a chain of steps. A shop charges a card, then emails the receipt. A safety app notices a hiker is overdue, then texts their emergency contacts. An AI agent asks a model what to do, runs a tool, and asks again.

On Cloudflare this work often lives in a Durable Object: a small server with its own database, one per user, conversation or job. Cloudflare can restart it at any moment (a deploy, a memory limit, maintenance), and whatever was in memory is gone. Code written the usual way then either:

- **drops the work**, so the user's request quietly disappears, or
- **starts over**, and repeats what already happened, like charging the card twice.

Restarts are rare and random, so none of this shows up in normal testing. When I crash-tested three open-source apps built on Durable Objects, all three had bugs like this that nobody had reported.

## What Acktors does

Save after every step, and write a note before every risky action.

You describe the work as named steps. After each one, Acktors saves where the work is and what it knows. After a restart it picks up at the saved step, so a finished step never runs again.

Every call to the outside world says how it may be retried:

| Kind    | Meaning                                                                                                                                   | Example                       |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `safe`  | Fine to repeat                                                                                                                            | Reading logs, asking a model  |
| `keyed` | Sends an ID the other side uses to ignore copies                                                                                          | Opening a PR named by its ID  |
| `once`  | At most once. "Started" is saved first; after a crash your check says whether it happened. With no check, the result is a plain "unknown" | Rolling back a deploy, paying |

Around that core are the pieces real apps kept needing:

- **Messages count once.** A resent request doesn't start the work twice.
- **Waiting.** A run can wait for an approval, with a timeout, for days if needed.
- **Work on other objects.** A run can hand work to another object. The message is saved first and retried until it arrives, and the answer comes back as mail.
- **Clients catch up.** A screen that reconnects gets exactly the updates it missed.
- **Deploys.** Half-finished runs are checked against new code. If their saved data no longer fits, your upgrade function maps it over, or that run pauses until code that fits ships.

It's a set of helpers you attach to your own Durable Object, not a base class you inherit from.

## What it looks like

The shop from above: charge the card, then email the receipt.

```ts
const checkout = defineRun({
  state: z.object({ orderId: z.string(), email: z.string(), total: z.number() }),
  start: (order: Order) => ({ step: "charge", state: order }),
  steps: {
    async charge(order, run) {
      await run.once("charge card", () => payments.charge(order.orderId, order.total), {
        verify: () => payments.findCharge(order.orderId), // after a crash: did it go through?
      });
      return run.next("sendReceipt", order);
    },
    async sendReceipt(order, run) {
      await run.keyed("email receipt", `receipt-${order.orderId}`, (key) =>
        mailer.send({ to: order.email, idempotencyKey: key }),
      );
      return run.done(order);
    },
  },
});

export class Shop extends DurableObject {
  ak = acktors(durableObjectHost(this.ctx), { runs: { checkout } });

  placeOrder(order: Order) {
    return this.ak.submit("checkout", order, { key: order.orderId }); // a resent order starts once
  }
  alarm() {
    return this.ak.alarm(); // the steps run from the object's alarm
  }
}
```

If the object restarts after the charge, it skips straight to the receipt. If it restarts during the charge, `verify` asks the payment provider whether it went through instead of charging again.

Step names are checked by TypeScript, so `run.next("sendReciept")` is a compile error rather than a surprise at 3 a.m.

## How it compares

**Writing it by hand works, if you know what breaks.** In my tests, a careful hand-written version took about 170 lines and held up as well as Acktors. But when three AI coding agents got an ordinary feature request instead of a list of failure cases, two of the three wrote code that lost 52 of 60 tasks after one restart. Acktors is that careful version, by default.

**Cloudflare is building the same thing, which is a good sign.** Their Agents SDK is moving fast in this direction. It has an experimental feature called Tasks: named steps with saved results, sleeps, retries, and keys that make repeats harmless. Their chat agents now run every turn on it, and it tells your code which step a crash cut off. When the platform's own team reaches the same ideas, the problem is real and the shape of the answer is right.

The difference is that Acktors is more explicit and lighter:

|                                   | Cloudflare Tasks                                                                | Acktors                                    |
| --------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------ |
| How it resumes                    | Runs the function again from the top, skipping saved steps                      | Jumps to the saved named step              |
| A renamed step after a deploy     | Ran again in my test (a test card was charged twice); put a version in the name | Caught; the run pauses until code fits     |
| A call cut off by a crash         | Tells you which step; checking is up to you                                     | `once` + your check, or a plain "unknown"  |
| Outside calls                     | Every step may repeat; pass its key along                                       | Each call says `safe`, `keyed` or `once`   |
| Waiting for a message or approval | Sleeps only                                                                     | `wait`, with a timeout                     |
| Messages between objects          | Not included                                                                    | Saved and retried until they arrive        |
| Clients catching up               | Not included                                                                    | From their last cursor, no gaps or repeats |
| Size                              | Several thousand lines, on Cloudflare's framework                               | About 1,200 lines                          |

The Agents SDK also does much more: streaming replies to the browser, model and tool plumbing, scheduling, React hooks. If you already build on it, Tasks is the natural choice. Acktors is for people who want the reliability core on its own, small enough to read in an afternoon.

Temporal, Inngest and Cloudflare Workflows resume the same way Tasks does, by replaying from the top. That works when old tasks can keep running on old code. On Cloudflare they can't: every paused task meets your newest code at the next deploy.

## How I got here

- **The idea.** It began as a lighter take on Cloudflare's agent toolkit. Sorting 158 of its reliability fixes by cause showed over half came from one thing: no single saved record of where a task was.
- **Prototype.** It survived about 4,000 simulated crashes with no failures.
- **Real Cloudflare.** 884 crash tests and 6 real deploys: no repeated actions, no lost tasks. It also corrected me:
  - deploys didn't cut off busy objects, so the pitch moved from surviving deploys to surviving restarts;
  - code briefly ran an older version during one rollout, so a run that doesn't fit the code pauses instead of failing;
  - calls between objects failed for about 21 seconds once, and the retrying outbox absorbed it.
- **Checking my own bias.** My first tests favoured Acktors. Fixed, they showed careful hand-written code ties Acktors when the writer knows what breaks. Most code isn't written that way.
- **Why "unknown".** Told a cut-off action was "unknown", real AI models checked before retrying 117 times out of 120, against 50 out of 120 when it was reported as an error.

## Status

Pre-release. About 1,200 lines, tested on real Cloudflare, but nobody outside has used it yet and the API will change.
