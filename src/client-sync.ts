import type { Core } from "./acktors.ts";
import { read, type LogEntry } from "./event-log.ts";
import type { Socket } from "./host.ts";

export interface HelloOptions {
  /** The last `seq` this client has; it gets everything after. 0 for a new client. */
  readonly after?: number;
  /** Only these channels. All channels when omitted. */
  readonly channels?: readonly string[];
}

/** What a socket subscribed to, kept in its attachment so it survives the object sleeping. */
interface Subscription {
  readonly channels: readonly string[] | null;
}

/**
 * Bring a client up to date, then keep it live. Sends the log after its cursor, then marks the
 * socket so later commits push new entries to it. A client that reconnects with its last `seq`
 * sees no gap and no repeat.
 */
export function hello(core: Core, socket: Socket, options: HelloOptions = {}): void {
  const channels = options.channels ?? null;
  let after = options.after ?? 0;
  for (;;) {
    const page = read(core.host, { after, limit: 500, ...(channels ? { channels } : {}) });
    for (const entry of page) socket.send(JSON.stringify(entry));
    if (page.length < 500) break;
    after = page.at(-1)?.seq ?? after;
  }
  const previous = socket.attachment();
  const base = typeof previous === "object" && previous !== null ? previous : {};
  socket.setAttachment({ ...base, acktors: { channels } satisfies Subscription });
}

/** Push freshly saved entries to every live socket that wants them. */
export function pushToClients(core: Core, entries: readonly LogEntry[]): void {
  if (entries.length === 0) return;
  for (const socket of core.host.sockets()) {
    const subscription = subscriptionOf(socket);
    if (!subscription) continue;
    for (const entry of entries)
      if (!subscription.channels || subscription.channels.includes(entry.channel))
        socket.send(JSON.stringify(entry));
  }
}

function subscriptionOf(socket: Socket): Subscription | undefined {
  const attachment = socket.attachment();
  if (typeof attachment !== "object" || attachment === null || !("acktors" in attachment))
    return undefined;
  return attachment.acktors as Subscription;
}
