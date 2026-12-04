import type { AnyRun, Position } from "./define-run.ts";
import type { RunRow } from "./saved-run.ts";

/**
 * The Standard Schema interface (standardschema.dev), copied as the spec recommends so there is no
 * dependency. zod, valibot and arktype schemas all fit it.
 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => StandardResult<Output> | Promise<StandardResult<Output>>;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
  };
}

type StandardResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: readonly StandardIssue[] };

interface StandardIssue {
  readonly message: string;
  readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[] | undefined;
}

export type Fit =
  | { readonly _tag: "Fits" }
  | { readonly _tag: "Upgraded"; readonly position: Position<unknown, string> }
  | { readonly _tag: "Blocked"; readonly reason: string };

/** Does a saved run's step and state fit the current code? If not, try `upgrade`, then check again. */
export async function fit(definition: AnyRun | undefined, run: RunRow): Promise<Fit> {
  if (!definition) return { _tag: "Blocked", reason: `no run named "${run.def}" in this code` };
  const saved = { step: run.step, state: JSON.parse(run.state) as unknown };
  const problem = await mismatch(definition, saved);
  if (problem === null) return { _tag: "Fits" };
  let upgraded: Position<unknown, string> | undefined;
  try {
    upgraded = definition.upgrade?.(saved);
  } catch (error) {
    return { _tag: "Blocked", reason: `upgrade threw: ${String(error)}` };
  }
  if (!upgraded) return { _tag: "Blocked", reason: problem };
  const still = await mismatch(definition, upgraded);
  return still === null
    ? { _tag: "Upgraded", position: upgraded }
    : { _tag: "Blocked", reason: `after upgrade, ${still}` };
}

async function mismatch(
  definition: AnyRun,
  position: { readonly step: string; readonly state: unknown },
): Promise<string | null> {
  if (!Object.hasOwn(definition.steps, position.step))
    return `step "${position.step}" doesn't exist in this code`;
  const result = await definition.state["~standard"].validate(position.state);
  return result.issues ? `saved state doesn't fit: ${describe(result.issues)}` : null;
}

/** "messages.3.role: expected string; …", for log entries people read. */
function describe(issues: readonly StandardIssue[]): string {
  return issues
    .slice(0, 3)
    .map((i) => {
      const path = (i.path ?? []).map((p) => String(typeof p === "object" ? p.key : p)).join(".");
      return `${path || "(root)"}: ${i.message}`;
    })
    .join("; ");
}
