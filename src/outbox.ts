import type { Core, CoreTx } from "./core.ts";
import type { Inbound } from "./inbox.ts";
import type { Address } from "./runs/define.ts";
import { SYSTEM_CHANNEL } from "./log.ts";

/**
 * Messages to other objects are saved in the same commit as the step that sends them, then
 * delivered by the alarm until the receiver accepts them. The receiver's inbox drops repeats by
 * key, so at-least-once delivery becomes exactly-once processing.
 */
export function enqueue(tx: CoreTx, now: number, to: Address, message: Inbound): void {
  tx.exec(
    "INSERT INTO _acktors_outbox (ns, name, message, due) VALUES (?, ?, ?, ?)",
    to.ns,
    to.name,
    JSON.stringify(message),
    now,
  );
}

const RETRY_CAP_MS = 3_000;

/** Deliver every due message. A failed delivery is retried with backoff, capped at 3 s. */
export async function drain(core: Core, limit = 50): Promise<void> {
  const rows = core.host.exec(
    "SELECT * FROM _acktors_outbox WHERE due <= ? ORDER BY id LIMIT ?",
    core.host.now(),
    limit,
  );
  for (const row of rows) {
    const id = Number(row["id"]);
    const attempts = Number(row["attempts"]);
    const message = JSON.parse(String(row["message"])) as Inbound;
    try {
      await core.settings.deliver({ ns: String(row["ns"]), name: String(row["name"]) }, message);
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
            {
              to: `${String(row["ns"])}/${String(row["name"])}`,
              key: message.key,
              error: String(error),
            },
            { channel: SYSTEM_CHANNEL },
          );
      });
    }
  }
}
