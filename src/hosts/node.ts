import { DatabaseSync } from "node:sqlite";
import type { Host, Row, Socket, SqlValue } from "../host.ts";

/** A socket for tests: it records what was sent to it. */
export interface MemorySocket extends Socket {
  readonly sent: string[];
  close(): void;
}

export interface NodeHost extends Host {
  /** When the alarm is due, or null. Saved in the database, so it survives a simulated restart. */
  alarmAt(): number | null;
  /** Open a client connection; it stays in `sockets()` until closed. */
  connect(): MemorySocket;
}

/**
 * A host on `node:sqlite`, for tests. Pass the same database to a new host (and a new Acktors
 * instance) to simulate the object restarting: committed writes stay, everything in memory is gone.
 */
export function nodeHost(
  db: DatabaseSync = new DatabaseSync(":memory:"),
  options: { now?: () => number } = {},
): NodeHost {
  const now = options.now ?? Date.now;
  let depth = 0;
  const sockets = new Set<MemorySocket>();
  db.exec(
    "CREATE TABLE IF NOT EXISTS _acktors_node_alarm (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL)",
  );

  const exec = (query: string, ...params: SqlValue[]): Row[] => {
    const stmt = db.prepare(query);
    // Statements that return rows (SELECT, or anything with RETURNING) go through all(); the rest through run().
    return stmt.columns().length > 0 ? (stmt.all(...params) as Row[]) : (stmt.run(...params), []);
  };

  return {
    exec,
    transaction(fn) {
      // Nested calls become savepoints, as Cloudflare's transactionSync does.
      const name = `sp${depth}`;
      db.exec(depth === 0 ? "BEGIN" : `SAVEPOINT ${name}`);
      depth++;
      try {
        const result = fn();
        depth--;
        db.exec(depth === 0 ? "COMMIT" : `RELEASE ${name}`);
        return result;
      } catch (error) {
        depth--;
        db.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${name}; RELEASE ${name}`);
        throw error;
      }
    },
    setAlarm: (at) =>
      void exec(
        "INSERT INTO _acktors_node_alarm (id, at) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET at = excluded.at",
        at,
      ),
    deleteAlarm: () => void exec("DELETE FROM _acktors_node_alarm"),
    alarmAt: () =>
      (exec("SELECT at FROM _acktors_node_alarm")[0]?.["at"] as number | undefined) ?? null,
    sockets: () => [...sockets],
    now,
    connect() {
      let attachment: unknown;
      const socket: MemorySocket = {
        sent: [],
        send: (data) => void socket.sent.push(data),
        attachment: () => attachment,
        setAttachment: (v) => void (attachment = v),
        close: () => void sockets.delete(socket),
      };
      sockets.add(socket);
      return socket;
    },
  };
}
