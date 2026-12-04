/** Structured results of the sample agents. */
import * as Schema from "effect/Schema";

export const Plan = Schema.Struct({
  summary: Schema.String,
  steps: Schema.Array(
    Schema.Struct({
      title: Schema.String,
      files: Schema.Array(Schema.String),
      risk: Schema.Literals(["low", "medium", "high"]),
    }),
  ),
  openQuestions: Schema.Array(Schema.String),
});
export type Plan = typeof Plan.Type;

export const CodeResult = Schema.Struct({
  status: Schema.Literals(["done", "blocked", "partial"]),
  summary: Schema.String,
  testsRun: Schema.Array(Schema.String),
  followUps: Schema.Array(Schema.String),
});
export type CodeResult = typeof CodeResult.Type;

export const Review = Schema.Struct({
  verdict: Schema.Literals(["approve", "changes_requested"]),
  findings: Schema.Array(
    Schema.Struct({
      file: Schema.String,
      line: Schema.optionalKey(Schema.Int),
      severity: Schema.Literals(["blocker", "major", "nit"]),
      message: Schema.String,
    }),
  ),
});
export type Review = typeof Review.Type;
