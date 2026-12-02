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

export type StandardResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: readonly StandardIssue[] };

export interface StandardIssue {
  readonly message: string;
  readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[] | undefined;
}

/** "messages.3.role: expected string; …", for log entries people read. */
export function describeIssues(issues: readonly StandardIssue[]): string {
  return issues
    .slice(0, 3)
    .map((i) => {
      const path = (i.path ?? []).map((p) => String(typeof p === "object" ? p.key : p)).join(".");
      return `${path || "(root)"}: ${i.message}`;
    })
    .join("; ");
}
