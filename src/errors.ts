/**
 * Errors Acktors throws for bugs in the calling code. Expected outcomes (a repeated message, a run
 * that can't continue) are log entries and statuses, never exceptions.
 */

export class AsyncCommitError extends Error {
  readonly _tag = "AsyncCommitError";
  constructor() {
    super(
      "The function passed to commit() returned a Promise. Commits are synchronous: do the async work first, then pass its results into commit().",
    );
  }
}

export class NestedCommitError extends Error {
  readonly _tag = "NestedCommitError";
  constructor() {
    super("commit() was called inside another commit(). Make all the writes in the outer commit.");
  }
}

export class SecondOnceError extends Error {
  readonly _tag = "SecondOnceError";
  constructor(run: string, step: string) {
    super(
      `Step "${step}" of run "${run}" called once() twice. A step may make at most one once() call; split the work into two steps.`,
    );
  }
}

export class UnknownStepError extends Error {
  readonly _tag = "UnknownStepError";
  constructor(run: string, step: string) {
    super(
      `Run "${run}" moved to step "${step}", which it doesn't define. Add the step, or return the name of an existing one.`,
    );
  }
}
