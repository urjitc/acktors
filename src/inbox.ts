import type { Core } from "./core.ts";
import type { Address } from "./runs/define.ts";
import { cancelRun, createRun, deliverMail } from "./runs/lifecycle.ts";

/** A message arriving at an object: from a client, another object's outbox, or your own code. */
export type Inbound =
  | {
      readonly _tag: "Submit";
      readonly key: string;
      readonly run: string;
      readonly input: unknown;
      /** Runs on the same lane go one at a time, in order. Defaults to the key (no queueing). */
      readonly lane?: string;
      readonly replyTo?: Address & { readonly runId: string };
    }
  | { readonly _tag: "Mail"; readonly key: string; readonly runId: string; readonly body: unknown }
  | { readonly _tag: "Cancel"; readonly key: string; readonly runId: string };

/**
 * Accept a message once per key, ever. Returns false for a repeat, which is safe to ignore: the
 * first copy was already acted on. Synchronous, so call it from fetch, RPC or a socket handler.
 */
export function receive(core: Core, message: Inbound): boolean {
  return core.commit((tx) => {
    if (tx.exec("SELECT 1 FROM _acktors_inbox WHERE key = ?", message.key).length > 0) return false;
    const now = core.host.now();
    tx.exec("INSERT INTO _acktors_inbox (key, at) VALUES (?, ?)", message.key, now);
    switch (message._tag) {
      case "Submit":
        createRun(core, tx, message);
        break;
      case "Mail":
        deliverMail(core, tx, message.runId, message.key, message.body);
        break;
      case "Cancel":
        cancelRun(core, tx, message.runId, "cancel received");
        break;
    }
    return true;
  });
}
