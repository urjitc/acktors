import { AsyncCommitError, NestedCommitError } from "./errors.ts";
import type { Host, Row, SqlValue } from "./host.ts";

/** Writes inside a commit, plus work to run only once those writes are saved. */
export interface Tx {
  exec(query: string, ...params: SqlValue[]): Row[];
  /** Run `fn` after the commit succeeds. Never runs if it rolls back. */
  afterCommit(fn: () => void): void;
}

/** Rejects a Promise-returning callback at compile time; the runtime check catches the rest. */
export type NotPromise<T> = T extends PromiseLike<unknown> ? never : T;

const open = new WeakSet<Pick<Host, "transaction">>();

/**
 * Save several changes together, then act on them. If `fn` throws, none of its writes are kept
 * and no `afterCommit` callback runs. Callbacks run in order after the transaction, which lets
 * Cloudflare hold outgoing messages until the writes are on disk. `fn` must be synchronous, and
 * commits don't nest.
 */
export function commit<T>(
  host: Pick<Host, "exec" | "transaction">,
  fn: (tx: Tx) => NotPromise<T>,
): T {
  if (open.has(host)) throw new NestedCommitError();
  const after: (() => void)[] = [];
  const tx: Tx = { exec: (q, ...p) => host.exec(q, ...p), afterCommit: (f) => void after.push(f) };
  open.add(host);
  let result: T;
  try {
    result = host.transaction(() => {
      const r = fn(tx);
      if (isThenable(r)) {
        r.then(undefined, () => {}); // the error below reports it; avoid an unhandled rejection
        throw new AsyncCommitError();
      }
      return r;
    });
  } finally {
    open.delete(host);
  }
  for (const f of after) f();
  return result;
}

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof v === "object" && v !== null && typeof (v as { then?: unknown }).then === "function";
