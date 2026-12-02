/**
 * Errors Acktors throws for bugs in the calling code. Expected outcomes (a duplicate message, a run
 * that can't continue) are log entries and statuses, never exceptions. Each error has a stable
 * `_tag` and `code`, and a message that says how to fix it.
 */
abstract class AcktorsError extends Error {
  abstract readonly _tag: string;
  abstract readonly code: string;
}

export class AsyncCommitError extends AcktorsError {
  readonly _tag = "AsyncCommitError";
  readonly code = "ACKTORS_ASYNC_COMMIT";
  constructor() {
    super(
      "The function passed to commit() returned a Promise. Commits are synchronous: do the async work first, then pass its results into commit().",
    );
  }
}

export class NestedCommitError extends AcktorsError {
  readonly _tag = "NestedCommitError";
  readonly code = "ACKTORS_NESTED_COMMIT";
  constructor() {
    super("commit() was called inside another commit(). Make all the writes in the outer commit.");
  }
}

export class SecondOnceError extends AcktorsError {
  readonly _tag = "SecondOnceError";
  readonly code = "ACKTORS_SECOND_ONCE";
  constructor(
    readonly run: string,
    readonly step: string,
  ) {
    super(
      `Step "${step}" of run "${run}" called once() twice. A step may make at most one once() call; split the work into two steps.`,
    );
  }
}

export class UnknownStepError extends AcktorsError {
  readonly _tag = "UnknownStepError";
  readonly code = "ACKTORS_UNKNOWN_STEP";
  constructor(
    readonly run: string,
    readonly step: string,
  ) {
    super(
      `Run "${run}" moved to step "${step}", which it doesn't define. Add the step, or return the name of an existing one.`,
    );
  }
}
