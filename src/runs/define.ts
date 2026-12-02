import type { StandardSchemaV1 } from "../schema.ts";

/** Where a run is: the step to run next, and the data it carries. */
export interface Position<S, N extends string> {
  readonly step: N;
  readonly state: S;
}

/** What a step returns. Build it with `run.next`, `run.wait`, `run.sleep` or `run.done`. */
export type StepResult<S, N extends string> =
  | { readonly _tag: "Next"; readonly step: N; readonly state: S }
  | {
      readonly _tag: "Wait";
      readonly step: N;
      readonly state: S;
      readonly timeoutMs: number | null;
    }
  | { readonly _tag: "Sleep"; readonly step: N; readonly state: S; readonly ms: number }
  | { readonly _tag: "Done"; readonly state: S; readonly outcome: unknown };

/** The result of a `once` call: it happened, or a crash left it unknown and no `verify` settled it. */
export type Once<T> = { readonly _tag: "Done"; readonly value: T } | { readonly _tag: "Unknown" };

/** Another object, as your `deliver` function understands it (for Cloudflare: binding and name). */
export interface Address {
  readonly ns: string;
  readonly name: string;
}

/** A message for a run: a reply from a child, an approval, or anything sent with `tell`. */
export interface Mail {
  readonly key: string;
  readonly body: unknown;
}

/** What a step gets besides its state. */
export interface RunContext<S, N extends string> {
  readonly id: string;
  readonly step: N;
  /** 1 on the first try of this step, higher after a crash or an error. */
  readonly attempt: number;
  /** Mail that arrived since the run last moved on. It's consumed when this step succeeds. */
  readonly mail: readonly Mail[];
  /** True when this step was reached because a `wait` timed out. */
  readonly timedOut: boolean;

  /** An outside call that is fine to repeat (a read, a model call). */
  safe<T>(name: string, fn: () => Promise<T>): Promise<T>;
  /** An outside call the other side dedupes by `key`; repeats with the same key are harmless. */
  keyed<T>(name: string, key: string, fn: (key: string) => Promise<T>): Promise<T>;
  /**
   * An outside call that must happen at most once. "Started" is saved before `fn` runs. If a crash
   * hits mid-call, the retried step calls `verify` to ask whether it happened (return the result if
   * it did, undefined if not); without `verify` the result is `Unknown`. At most one per step.
   */
  once<T>(
    name: string,
    fn: () => Promise<T>,
    options?: { readonly verify?: () => Promise<T | undefined> },
  ): Promise<Once<T>>;
  /** A message for clients, written with the step's progress and pushed after it's saved. */
  send(body: unknown, options?: { readonly channel?: string }): void;
  /** Mail for a run on another object, delivered after this step is saved, retried until accepted. */
  tell(to: Address, runId: string, body: unknown, key: string): void;
  /** Start a child run on another object. Its outcome comes back as mail with key `${key}:reply`. */
  spawn(to: Address, run: string, input: unknown, key: string): void;

  next(step: N, state: S): StepResult<S, N>;
  /** Park until mail arrives (or `timeoutMs` passes), then run `step`. */
  wait(step: N, state: S, options?: { readonly timeoutMs?: number }): StepResult<S, N>;
  /** Park for `ms`, ignoring mail, then run `step`. */
  sleep(step: N, state: S, ms: number): StepResult<S, N>;
  done(state: S, outcome?: unknown): StepResult<S, N>;
}

// Method syntax keeps the state parameter bivariant, so a typed definition fits `AnyRun`.
interface StepMethod<S, N extends string> {
  call(state: S, run: RunContext<S, N>): StepResult<S, N> | Promise<StepResult<S, N>>;
}
export type Step<S, N extends string> = StepMethod<S, N>["call"];

export interface RunDefinition<S, I, N extends string> {
  /** What the saved state must look like. Checked when a run first steps in each object life. */
  readonly state: StandardSchemaV1<unknown, S>;
  start(input: I): Position<S, N>;
  readonly steps: { readonly [K in N]: Step<S, N> };
  /**
   * Map a saved position that no longer fits this code (a renamed step, changed data) onto one that
   * does. Return undefined when you can't; the run then pauses until code that fits is deployed.
   */
  upgrade?(saved: { readonly step: string; readonly state: unknown }): Position<S, N> | undefined;
}

/** Any run definition, as the engine sees it. */
export type AnyRun = RunDefinition<unknown, unknown, string>;

/**
 * Define a run: named steps that each do some work and say what comes next. Progress is saved
 * after every step, so a finished step never runs again. Step names are checked at compile time.
 */
export function defineRun<S, I, const N extends string>(definition: {
  readonly state: StandardSchemaV1<unknown, S>;
  start(input: I): Position<NoInfer<S>, NoInfer<N>>;
  readonly steps: { readonly [K in N]: Step<NoInfer<S>, NoInfer<N>> };
  upgrade?(saved: {
    readonly step: string;
    readonly state: unknown;
  }): Position<NoInfer<S>, NoInfer<N>> | undefined;
}): RunDefinition<S, I, N> {
  return definition;
}
