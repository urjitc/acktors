/** A value SQLite can store. Acktors itself only stores text and numbers. */
export type SqlValue = string | number | null;

export type Row = Record<string, SqlValue>;

/** A live client connection, as the host exposes it. */
export interface Socket {
  send(data: string): void;
  /** Small per-socket state that survives the object sleeping (Cloudflare hibernation). */
  attachment(): unknown;
  setAttachment(value: unknown): void;
}

/**
 * What Acktors needs from the place it runs: synchronous SQLite, one alarm, client sockets and a
 * clock. `durableObjectHost` adapts a Cloudflare Durable Object; `nodeHost` adapts `node:sqlite`
 * for tests.
 */
export interface Host {
  /** Run one statement and return its rows. */
  exec(query: string, ...params: SqlValue[]): Row[];
  /** Run `fn` atomically: every write it makes is kept, or none is. */
  transaction<T>(fn: () => T): T;
  /** Schedule the object's single alarm. A later call replaces an earlier one. */
  setAlarm(at: number): void;
  deleteAlarm(): void;
  sockets(): Socket[];
  now(): number;
}
