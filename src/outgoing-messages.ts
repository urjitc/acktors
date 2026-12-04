import type { AcktorsTx, Core } from "./acktors.ts";
import type { Address } from "./define-run.ts";
import { SYSTEM_CHANNEL } from "./event-log.ts";
import type { Inbound } from "./incoming-messages.ts";

const RETRY_CAP_MS = 3_000;

/**
 * Save a message to another object, in the same commit as the step that sends it. The alarm then
 * delivers it until the receiver accepts it, and the receiver drops repeats by key.
 */
export function enqueue(tx: AcktorsTx, now: number, to: Address, message: Inbound): void {
  tx.exec(
    "INSERT INTO _acktors_outbox (ns, name, message, due) VALUES (?, ?, ?, ?)",
    to.ns,
    to.name,
    JSON.stringify(message),
    now,
  );
}

/** Deliver every due message. A failed delivery is retried with a growing delay, capped at 3 s. */
export async function deliverDue(core: Core, limit = 50): Promise<void> {
  const rows = core.host.exec(
    "SELECT * FROM _acktors_outbox WHERE due <= ? ORDER BY id LIMIT ?",
    core.host.now(),
    limit,
  );
  for (const row of rows) {
    const id = Number(row["id"]);
    const attempts = Number(row["attempts"]);
    const to = { ns: String(row["ns"]), name: String(row["name"]) };
    const message = JSON.parse(String(row["message"])) as Inbound;
    try {
      await core.settings.deliver(to, message);
      core.commit((tx) => void tx.exec("DELETE FROM _acktors_outbox WHERE id = ?", id));
    } catch (error) {
      core.commit((tx) => {
        const due = core.host.now() + Math.min(200 * 2 ** attempts, RETRY_CAP_MS);
        tx.exec(
          "UPDATE _acktors_outbox SET attempts = attempts + 1, due = ? WHERE id = ?",
          due,
          id,
        );
        if (attempts === 0)
          tx.log(
            "delivery-retry",
            { to: `${to.ns}/${to.name}`, key: message.key, error: String(error) },
            { channel: SYSTEM_CHANNEL },
          );
      });
    }
  }
}
