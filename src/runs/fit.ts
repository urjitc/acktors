import type { AnyRun, Position } from "./define.ts";
import type { RunRow } from "./row.ts";
import { describeIssues } from "../schema.ts";

export type Fit =
  | { readonly _tag: "Fits" }
  | { readonly _tag: "Upgraded"; readonly position: Position<unknown, string> }
  | { readonly _tag: "Blocked"; readonly reason: string };

/** Does the saved step and state fit this code? If not, try `upgrade`, then check again. */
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
  return result.issues ? `saved state doesn't fit: ${describeIssues(result.issues)}` : null;
}
