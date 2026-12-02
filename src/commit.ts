import type { Host, Row, SqlValue } from "./host.ts";
import { AsyncCommitError, NestedCommitError } from "./errors.ts";

/** Writes inside a commit, plus work to run only once those writes are saved. */
export interface Tx {
  exec(query: string, ...params: SqlValue[]): Row[];
  /** Run `fn` after the commit succeeds (sends to clients go here). Never runs if it rolls back. */
  afterCommit(fn: () => void): void;
}

/** Rejects a Promise-returning callback at compile time; the runtime check catches the rest. */
export type NotPromise<T> = T extends PromiseLike<unknown> ? never : T;

const open = new WeakSet<Pick<Host, "transaction">>();

/**
 * Save several changes together, then act on them. `fn` runs in one transaction: if it throws,
 * none of its writes are kept and no `afterCommit` callback runs. Callbacks run in order after the
 * transaction returns, which is what lets Cloudflare's output gates hold sends until the writes are
 * on disk. `fn` must be synchronous, and commits don't nest.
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
        r.then(undefined, () => {}); // the caller's bug is reported below; don't leave a rejection unhandled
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
