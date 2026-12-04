# Acktors

Durable work on Durable Objects: every step happens exactly once, even when the object restarts halfway through.

## The problem

A lot of work happens in steps: charge a card, then email the receipt; or for an AI agent, ask the model, run a tool, ask again.

On Cloudflare this work often lives in a Durable Object, a small server with its own database. Cloudflare can restart it at any moment, and whatever was in memory is gone. Code written the usual way then either:

- **drops the work**, so the user's request quietly disappears, or
- **starts over**, and repeats what already happened, like charging the card twice.

Restarts are rare and random, so normal testing misses this. When I crash-tested three open-source apps built on Durable Objects, all three had bugs like this that nobody had reported.

## What Acktors does

You describe the work as named steps. Acktors saves progress after each one, so after a restart it picks up where it left off and a finished step never runs again.

Every call to the outside world says how it may be retried:

| Kind    | Meaning                                                                                                                                   | Example                       |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `safe`  | Fine to repeat                                                                                                                            | Reading logs, asking a model  |
| `keyed` | Sends an ID the other side uses to ignore copies                                                                                          | Opening a PR named by its ID  |
| `once`  | At most once. "Started" is saved first; after a crash your check says whether it happened. With no check, the result is a plain "unknown" | Rolling back a deploy, paying |

Around that core:

- **Messages count once.** A resent request doesn't start the work twice.
- **Waiting.** A run can wait days for an approval, with a timeout.
- **Work on other objects.** Messages to other objects are saved and retried until they arrive; the answer comes back as mail.
- **Clients catch up.** A screen that reconnects gets exactly the updates it missed.
- **Safe deploys.** Half-finished runs are checked against new code, and upgraded or paused if their saved data no longer fits.

## What it looks like

Here's the shop checkout from above, as two steps: charge the card, then email the receipt.

```ts
// A run is a list of named steps. Progress is saved after each one.
const checkout = defineRun({
  // What gets saved between steps.
  state: z.object({ orderId: z.string(), email: z.string(), total: z.number() }),

  // Where a new order starts.
  start: (order: Order) => ({ step: "charge", state: order }),

  steps: {
    async charge(order, run) {
      // `once`: must never happen twice.
      // If the object restarts mid-charge, `verify` asks the provider whether it went through.
      await run.once("charge card", () => payments.charge(order.orderId, order.total), {
        verify: () => payments.findCharge(order.orderId),
      });
      return run.next("sendReceipt", order);
    },

    async sendReceipt(order, run) {
      // `keyed`: the mail service ignores a second send with the same key.
      await run.keyed("email receipt", `receipt-${order.orderId}`, (key) =>
        mailer.send({ to: order.email, idempotencyKey: key }),
      );
      return run.done(order);
    },
  },
});

// Attach it to your own Durable Object.
export class Shop extends DurableObject {
  ak = acktors(durableObjectHost(this.ctx), { runs: { checkout } });

  placeOrder(order: Order) {
    // The order ID is the key, so a resent order still starts only once.
    return this.ak.submit("checkout", order, { key: order.orderId });
  }

  alarm() {
    // Acktors runs the steps from the object's alarm.
    return this.ak.alarm();
  }
}
```

If the object restarts after the charge, it picks up at `sendReceipt` and never charges again.

## Why Acktors

- **No base class.** Attach it to your own Durable Object and keep your own code and libraries.
- **Small.** About 1,200 lines, no runtime dependencies.
- **Typed.** Step names and inputs are checked by TypeScript, so `run.next("sendReciept")` is a compile error.
- **Not tied to Durable Objects.** Anything with synchronous SQLite and a timer can host it; the tests run it on Node.
- **Crash-testable.** Tests can restart an object at any point and check nothing ran twice.
- **A full history.** Every step, outside call and outcome is logged in order, in plain SQL rows.
- **Errors that say how to fix them**, for people and AI coding agents alike.

## How it compares

**By hand, it's easy to get wrong.** Given an ordinary feature request, two of three AI coding agents wrote code that lost 52 of 60 tasks after one restart. Acktors makes the careful version the default.

**The closest alternative is Cloudflare Tasks**, an experimental part of the Agents SDK since September 2026. Acktors is more explicit and lighter:

|                                   | Cloudflare Tasks                                                                | Acktors                                    |
| --------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------ |
| How it resumes                    | Runs the function again from the top, skipping saved steps                      | Jumps to the saved named step              |
| A renamed step after a deploy     | Ran again in my test (a test card was charged twice); put a version in the name | Caught; the run pauses until code fits     |
| A call cut off by a crash         | Tells you which step; checking is up to you                                     | `once` + your check, or a plain "unknown"  |
| Waiting for a message or approval | Sleeps only                                                                     | `wait`, with a timeout                     |
| Messages between objects          | Not included                                                                    | Saved and retried until they arrive        |
| Clients catching up               | Not included                                                                    | From their last cursor, no gaps or repeats |
| Size                              | Several thousand lines, on Cloudflare's framework                               | About 1,200 lines                          |

Temporal, Inngest and Cloudflare Workflows also replay from the top, which works when old tasks can keep running on old code. On Cloudflare they can't: every paused task meets your newest code at the next deploy.

## How I got here

- **The idea.** Over half of 158 reliability fixes in Cloudflare's agent toolkit traced back to one thing: no saved record of where a task was.
- **Real Cloudflare.** 884 crash tests and 6 real deploys: no repeated actions, no lost tasks. When calls between objects failed for 21 seconds, the outbox absorbed it. A rollout briefly ran older code, which is why a run that doesn't fit the code pauses instead of failing.
- **Why "unknown".** Told a cut-off action was "unknown", AI models checked before retrying 117 times out of 120, against 50 of 120 when told it was an error.

## Status

Early release. The API may still change.
