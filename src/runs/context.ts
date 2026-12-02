import type { Core } from "../core.ts";
import type { Inbound } from "../inbox.ts";
import type { Address, Mail, Once, RunContext } from "./define.ts";
import type { RunRow } from "./row.ts";
import { SecondOnceError } from "../errors.ts";
import { DEFAULT_CHANNEL } from "../log.ts";

/** What a step did besides returning, written with its progress. */
export interface StepRecord {
  readonly effects: {
    readonly name: string;
    readonly kind: "safe" | "keyed" | "once";
    readonly result?: "done" | "verified" | "unknown";
    readonly key?: string;
  }[];
  readonly sends: { readonly body: unknown; readonly channel: string }[];
  readonly messages: { readonly to: Address; readonly message: Inbound }[];
}

/** The `run` argument a step receives. Effects run immediately; sends and messages wait for progress. */
export function makeContext(
  core: Core,
  run: RunRow,
  mail: readonly Mail[],
  timedOut: boolean,
  record: StepRecord,
): RunContext<unknown, string> {
  let onceUsed = false;
  return {
    id: run.id,
    step: run.step,
    attempt: run.attempts,
    mail,
    timedOut,

    async safe(name, fn) {
      const value = await fn();
      record.effects.push({ name, kind: "safe" });
      return value;
    },
    async keyed(name, key, fn) {
      const value = await fn(key);
      record.effects.push({ name, kind: "keyed", key });
      return value;
    },
    async once<T>(
      name: string,
      fn: () => Promise<T>,
      options?: { readonly verify?: () => Promise<T | undefined> },
    ): Promise<Once<T>> {
      if (onceUsed) throw new SecondOnceError(run.def, run.step);
      onceUsed = true;
      if (run.effect !== null) {
        // Started in an earlier life and never recorded: it may or may not have happened.
        if (!options?.verify) {
          record.effects.push({ name, kind: "once", result: "unknown" });
          return { _tag: "Unknown" };
        }
        const found = await options.verify();
        if (found !== undefined) {
          record.effects.push({ name, kind: "once", result: "verified" });
          return { _tag: "Done", value: found };
        }
        // Verified as not done: make the call. "Started" is already saved.
      } else {
        // Saved before the call. It also fences off a stale copy of this object: Cloudflare refuses
        // its storage writes, so it throws here instead of making the call a second time.
        core.commit(
          (tx) => void tx.exec("UPDATE _acktors_runs SET effect = ? WHERE id = ?", name, run.id),
        );
      }
      const value = await fn();
      record.effects.push({ name, kind: "once", result: "done" });
      return { _tag: "Done", value };
    },
    send(body, options) {
      record.sends.push({ body, channel: options?.channel ?? DEFAULT_CHANNEL });
    },
    spawn(to, runName, input, key) {
      const replyTo = { ...core.settings.self(), runId: run.id };
      record.messages.push({ to, message: { _tag: "Submit", key, run: runName, input, replyTo } });
    },

    next: (step, state) => ({ _tag: "Next", step, state }),
    wait: (step, state, options) => ({
      _tag: "Wait",
      step,
      state,
      timeoutMs: options?.timeoutMs ?? null,
      ignoreMail: false,
    }),
    sleep: (step, state, ms) => ({ _tag: "Wait", step, state, timeoutMs: ms, ignoreMail: true }),
    done: (state, outcome) => ({ _tag: "Done", state, outcome }),
  };
}
