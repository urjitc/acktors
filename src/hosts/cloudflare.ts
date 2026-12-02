import type { Host, Row, SqlValue } from "../host.ts";

/**
 * The parts of a Durable Object's `ctx` that Acktors uses. A real `DurableObjectState` fits this
 * shape, so there is no dependency on Cloudflare's type package.
 */
export interface DurableObjectContext {
  readonly storage: {
    readonly sql: { exec(query: string, ...params: SqlValue[]): { toArray(): Row[] } };
    transactionSync<T>(fn: () => T): T;
    setAlarm(at: number): unknown;
    deleteAlarm(): unknown;
  };
  getWebSockets(): readonly {
    send(data: string): void;
    serializeAttachment(value: unknown): void;
    deserializeAttachment(): unknown;
  }[];
}

/**
 * A host on a Cloudflare Durable Object with SQLite storage. Create it once, in the constructor.
 * Sockets are the object's hibernatable WebSockets (accept them with `ctx.acceptWebSocket`).
 */
export function durableObjectHost(ctx: DurableObjectContext): Host {
  const { storage } = ctx;
  return {
    exec: (query, ...params) => storage.sql.exec(query, ...params).toArray(),
    transaction: (fn) => storage.transactionSync(fn),
    // The returned promises need no await: output gates hold replies until the alarm is saved.
    setAlarm: (at) => void storage.setAlarm(at),
    deleteAlarm: () => void storage.deleteAlarm(),
    sockets: () =>
      ctx.getWebSockets().map((ws) => ({
        send: (data) => ws.send(data),
        attachment: () => ws.deserializeAttachment(),
        setAttachment: (value) => ws.serializeAttachment(value),
      })),
    now: Date.now,
  };
}
