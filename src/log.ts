import type { Tx } from "./commit.ts";
import type { Host } from "./host.ts";

/**
 * One row of the object's log: what happened, in order. Clients read it by cursor (`seq`) and
 * filter by `channel`. Acktors writes `input`, `step`, `outcome`, `mail`, `blocked` and similar
 * kinds on the `acktors` channel; `send()` and your own entries go on the channels you choose.
 */
export interface LogEntry {
  readonly seq: number;
  readonly channel: string;
  readonly kind: string;
  readonly run: string | null;
  readonly body: unknown;
  readonly at: number;
}

export const SYSTEM_CHANNEL = "acktors";
export const DEFAULT_CHANNEL = "main";

export interface LogOptions {
  readonly channel?: string;
  readonly run?: string | null;
}

export function append(
  tx: Tx,
  at: number,
  kind: string,
  body: unknown,
  options: LogOptions = {},
): LogEntry {
  const channel = options.channel ?? DEFAULT_CHANNEL;
  const run = options.run ?? null;
  const json = JSON.stringify(body ?? null);
  const [row] = tx.exec(
    "INSERT INTO _acktors_log (channel, kind, run, body, at) VALUES (?, ?, ?, ?, ?) RETURNING seq",
    channel,
    kind,
    run,
    json,
    at,
  );
  return { seq: Number(row?.["seq"]), channel, kind, run, body: JSON.parse(json) as unknown, at };
}

export interface ReadOptions {
  /** Return entries after this `seq`. */
  readonly after?: number;
  readonly channels?: readonly string[];
  readonly limit?: number;
}

export function read(host: Pick<Host, "exec">, options: ReadOptions = {}): LogEntry[] {
  const { after = 0, channels, limit = 1000 } = options;
  const filter = channels ? ` AND channel IN (${channels.map(() => "?").join(", ")})` : "";
  return host
    .exec(
      `SELECT * FROM _acktors_log WHERE seq > ?${filter} ORDER BY seq LIMIT ?`,
      after,
      ...(channels ?? []),
      limit,
    )
    .map((r) => ({
      seq: Number(r["seq"]),
      channel: String(r["channel"]),
      kind: String(r["kind"]),
      run: r["run"] === null ? null : String(r["run"]),
      body: JSON.parse(String(r["body"])) as unknown,
      at: Number(r["at"]),
    }));
}

/** Keep the newest `keep` entries of each channel. */
export function trim(host: Pick<Host, "exec">, keep: number): void {
  host.exec(
    `DELETE FROM _acktors_log WHERE seq IN (
       SELECT seq FROM (SELECT seq, ROW_NUMBER() OVER (PARTITION BY channel ORDER BY seq DESC) AS n FROM _acktors_log)
       WHERE n > ?)`,
    keep,
  );
}
