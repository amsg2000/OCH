export * as HerdrWorkflow from "./herdr-workflow.js"

import { Schema } from "effect"
import { Herdr } from "./herdr.js"

export const PackageID = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+\.\d+$/))
export type PackageID = typeof PackageID.Type

export const PackageStatus = Schema.Literals(["todo", "doing", "review", "rework", "done", "blocked"])
export type PackageStatus = typeof PackageStatus.Type

export const Verdict = Schema.Literals(["PASS", "FAIL"])
export type Verdict = typeof Verdict.Type

export const WorkPackage = Schema.Struct({
  id: PackageID,
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  status: PackageStatus,
  retries: Schema.Number,
  notes: Schema.optional(Schema.String.check(Schema.isMaxLength(4000))),
  dependsOn: Schema.Array(PackageID),
  objective: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_000)),
  steps: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32_000)),
  tools: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  files: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))),
  acceptance: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_000)),
  acceptanceCommand: Schema.optional(Schema.String.check(Schema.isMaxLength(4000))),
  constraints: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_000)),
})
export type WorkPackage = typeof WorkPackage.Type

export const Agreement = Schema.Struct({
  worker: Herdr.Worker,
  fingerprint: Schema.String,
  at: Schema.Number,
})
export type Agreement = typeof Agreement.Type

export const Objection = Schema.Struct({
  worker: Herdr.Worker,
  fingerprint: Schema.String,
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  at: Schema.Number,
})
export type Objection = typeof Objection.Type

export const Finding = Schema.Struct({
  id: Schema.String,
  message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  resolution: Schema.optional(Schema.String.check(Schema.isMaxLength(2000))),
})
export type Finding = typeof Finding.Type

export const CheckRecord = Schema.Struct({
  command: Schema.String,
  status: Schema.Literals(["passed", "failed", "manual"]),
  exitCode: Schema.optional(Schema.Number),
  output: Schema.String,
  sourceHash: Schema.String,
  error: Schema.optional(Schema.String),
  at: Schema.Number,
})
export type CheckRecord = typeof CheckRecord.Type

export const ReviewSeal = Schema.Struct({
  packageID: PackageID,
  packageHash: Schema.String,
  sourceHash: Schema.String,
  reportHash: Schema.String,
  checkHash: Schema.String,
  at: Schema.Number,
})
export type ReviewSeal = typeof ReviewSeal.Type

export const PackageRun = Schema.Struct({
  packageID: PackageID,
  executorReport: Schema.optional(Schema.String),
  reviewerReport: Schema.optional(Schema.String),
  verdict: Schema.optional(Verdict),
  findings: Schema.Array(Finding),
  preReviewSourceHash: Schema.optional(Schema.String),
  preReviewCheck: Schema.optional(CheckRecord),
  check: Schema.optional(CheckRecord),
  seal: Schema.optional(ReviewSeal),
  closedAt: Schema.optional(Schema.Number),
  revisionHash: Schema.optional(Schema.String),
  /** The file an imported report came from. OpenCode neither ran nor checked the work it describes. */
  imported: Schema.optional(Schema.String),
})
export type PackageRun = typeof PackageRun.Type

export const ApprovedPlan = Schema.Struct({
  fingerprint: Schema.String,
  locks: Schema.Record(Schema.String, Schema.String),
  approvedAt: Schema.Number,
})
export type ApprovedPlan = typeof ApprovedPlan.Type

export const BatchState = Schema.Struct({
  queue: Schema.Array(PackageID),
  autoCommit: Schema.Boolean,
  status: Schema.Literals(["running", "paused", "completed", "blocked"]),
  replanSignatures: Schema.Array(Schema.String),
  pauseReason: Schema.optional(Schema.String),
})
export type BatchState = typeof BatchState.Type

export const StageCheck = Schema.Struct({
  stage: Schema.String,
  check: CheckRecord,
})
export type StageCheck = typeof StageCheck.Type

export const WorkflowNote = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  content: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_000)),
  updatedAt: Schema.Number,
})
export type WorkflowNote = typeof WorkflowNote.Type

export const State = Schema.Struct({
  version: Schema.Literal(1),
  packages: Schema.Array(WorkPackage),
  fingerprint: Schema.String,
  approved: Schema.optional(ApprovedPlan),
  agreements: Schema.Array(Agreement),
  objections: Schema.Array(Objection),
  active: Schema.optional(PackageRun),
  batch: Schema.optional(BatchState),
  stageChecks: Schema.optional(Schema.Array(StageCheck)),
  workerEpoch: Schema.optional(Schema.Number),
  history: Schema.optional(Schema.Array(PackageRun)),
  notes: Schema.optional(Schema.Array(WorkflowNote)),
  /** Set when the plan was imported from an old project's files. */
  imported: Schema.optional(Schema.Struct({ plan: Schema.String, at: Schema.Number })),
})
export type State = typeof State.Type
