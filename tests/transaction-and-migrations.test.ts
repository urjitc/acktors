import { describe, expect, test } from "vite-plus/test";
import { migrate } from "../src/database-tables.ts";
import { nodeHost } from "../src/node-host.ts";
import { commit } from "../src/transaction.ts";

describe("commit", () => {
  const setup = () => {
    const host = nodeHost();
    host.exec("CREATE TABLE t (x INTEGER)");
    const rows = () => host.exec("SELECT x FROM t ORDER BY x").map((r) => r["x"]);
    return { host, rows };
  };

  test("keeps none of the writes and runs no callback when the function throws", () => {
    const { host, rows } = setup();
    const ran: string[] = [];
    expect(() =>
      commit(host, (tx) => {
        tx.exec("INSERT INTO t VALUES (1)");
        tx.afterCommit(() => ran.push("send"));
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(rows()).toEqual([]);
    expect(ran).toEqual([]);
  });

  test("runs callbacks in order, after the writes are saved", () => {
    const { host, rows } = setup();
    const seen: unknown[] = [];
    commit(host, (tx) => {
      tx.exec("INSERT INTO t VALUES (1)");
      tx.afterCommit(() => seen.push(["first", rows()]));
      tx.afterCommit(() => seen.push("second"));
    });
    expect(seen).toEqual([["first", [1]], "second"]);
  });
});

describe("migrate", () => {
  const statements = ["CREATE TABLE a (x INTEGER)", "ALTER TABLE a ADD COLUMN y INTEGER"];
  const columns = (host: ReturnType<typeof nodeHost>) =>
    host.exec("SELECT name FROM pragma_table_info('a') ORDER BY cid").map((r) => r["name"]);

  test("applies each statement once, in order", () => {
    const host = nodeHost();
    migrate(host, "app", statements.slice(0, 1));
    migrate(host, "app", statements);
    migrate(host, "app", statements);
    expect(columns(host)).toEqual(["x", "y"]);
  });

  test("does nothing when the database is newer than the code", () => {
    const host = nodeHost();
    migrate(host, "app", statements);
    migrate(host, "app", statements.slice(0, 1));
    expect(
      host.exec("SELECT version FROM _acktors_migrations WHERE owner = 'app'")[0]?.["version"],
    ).toBe(2);
  });
});
