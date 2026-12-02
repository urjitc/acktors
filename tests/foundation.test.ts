import { describe, expect, test } from "vite-plus/test";
import { commit } from "../src/commit.ts";
import { migrate } from "../src/migrate.ts";
import { AsyncCommitError, NestedCommitError } from "../src/errors.ts";
import { nodeHost } from "../src/hosts/node.ts";

const setup = () => {
  const host = nodeHost();
  host.exec("CREATE TABLE t (x INTEGER)");
  const rows = () => host.exec("SELECT x FROM t ORDER BY x").map((r) => r["x"]);
  return { host, rows };
};

describe("commit", () => {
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

  test("rejects a function that returns a Promise and keeps none of its writes", () => {
    const { host, rows } = setup();
    // @ts-expect-error commit() refuses async callbacks at compile time too
    expect(() => commit(host, async (tx) => tx.exec("INSERT INTO t VALUES (1)"))).toThrow(
      AsyncCommitError,
    );
    expect(rows()).toEqual([]);
  });

  test("rejects a commit inside a commit and keeps the outer writes out", () => {
    const { host, rows } = setup();
    expect(() =>
      commit(host, (tx) => {
        tx.exec("INSERT INTO t VALUES (1)");
        commit(host, () => {});
      }),
    ).toThrow(NestedCommitError);
    expect(rows()).toEqual([]);
    expect(commit(host, () => "usable again")).toBe("usable again");
  });
});

describe("migrate", () => {
  const steps = ["CREATE TABLE a (x INTEGER)", "ALTER TABLE a ADD COLUMN y INTEGER"];
  const version = (host: ReturnType<typeof nodeHost>) =>
    host.exec("SELECT version FROM _acktors_migrations WHERE owner = 'app'")[0]?.["version"];

  test("applies each step once, in order", () => {
    const host = nodeHost();
    migrate(host, "app", steps.slice(0, 1));
    migrate(host, "app", steps);
    migrate(host, "app", steps);
    expect(
      host.exec("SELECT name FROM pragma_table_info('a') ORDER BY cid").map((r) => r["name"]),
    ).toEqual(["x", "y"]);
    expect(version(host)).toBe(2);
  });

  test("keeps the version where it was when a pending step fails", () => {
    const host = nodeHost();
    migrate(host, "app", steps.slice(0, 1));
    expect(() => migrate(host, "app", [...steps, "NOT SQL"])).toThrow();
    expect(version(host)).toBe(1);
    expect(host.exec("SELECT name FROM pragma_table_info('a')").map((r) => r["name"])).toEqual([
      "x",
    ]);
  });

  test("does nothing when the database is newer than the code", () => {
    const host = nodeHost();
    migrate(host, "app", steps);
    migrate(host, "app", steps.slice(0, 1));
    expect(version(host)).toBe(2);
  });

  test("runs function steps with the same exec", () => {
    const host = nodeHost();
    migrate(host, "app", [
      "CREATE TABLE b (x INTEGER)",
      (exec) => void exec("INSERT INTO b VALUES (?)", 7),
    ]);
    expect(host.exec("SELECT x FROM b")).toEqual([{ x: 7 }]);
  });
});
