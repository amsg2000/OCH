import { Herdr } from "@opencode/schema/herdr"
import { HerdrWorkflow } from "@opencode/schema/herdr-workflow"
import { Model } from "@opencode/schema/model"
import { Project } from "@opencode/schema/project"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"
import {
  ConflictError,
  InvalidRequestError,
  LocationNotFoundError,
  ServiceUnavailableError,
  SessionNotFoundError,
} from "../errors.js"

export const LiveTerminal = Schema.Struct({
  address: Schema.String,
  name: Schema.String,
  state: Schema.String,
  status: Schema.optional(Schema.String),
}).annotate({ identifier: "Herdr.LiveTerminal" })
export type LiveTerminal = typeof LiveTerminal.Type

export const WorkerStatus = Schema.Struct({
  id: Herdr.Worker,
  name: Schema.optional(Schema.String),
  engine: Herdr.Engine,
  interactive: Schema.Boolean,
  /**
   * A worker with a session reports `running`, `done` (its last task ended), `stopped` (that task failed or was
   * interrupted), `idle` or `not_started`; one in an hc terminal reports what hc does.
   */
  status: Schema.String,
  /** The model the worker last ran on, or the one its settings choose. Absent when its CLI picks one it has not named. */
  model: Schema.optional(Schema.String),
  /** What a running CLI worker is doing. Absent for other workers, and until the CLI says it. */
  activity: Schema.optional(Herdr.Activity),
  sessionID: Schema.optional(Session.ID),
  terminalName: Schema.optional(Schema.String),
}).annotate({ identifier: "Herdr.WorkerStatus" })
export type WorkerStatus = typeof WorkerStatus.Type

/** A model a CLI offers. `id` is what the CLI accepts, which can be an alias of its latest version. */
export const CliModel = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
}).annotate({ identifier: "Herdr.CliModel" })
export type CliModel = typeof CliModel.Type

export const CliModelsResponse = Schema.Struct({
  models: Schema.Array(CliModel),
}).annotate({ identifier: "Herdr.CliModelsResponse" })
export type CliModelsResponse = typeof CliModelsResponse.Type

// Every `contentHash` is the SHA-256 hex digest of that artifact's `markdown`, so any rendered change shows.
export const RenderedPlan = Schema.Struct({
  markdown: Schema.String,
  contentHash: Schema.String,
}).annotate({ identifier: "Herdr.RenderedPlan" })
export type RenderedPlan = typeof RenderedPlan.Type

export const RenderedReport = Schema.Struct({
  id: Schema.String,
  packageID: HerdrWorkflow.PackageID,
  revisionHash: Schema.String,
  contentHash: Schema.String,
  verdict: Schema.optional(HerdrWorkflow.Verdict),
  active: Schema.Boolean,
  closedAt: Schema.optional(Schema.Number),
  imported: Schema.optional(Schema.Boolean),
  markdown: Schema.String,
}).annotate({ identifier: "Herdr.RenderedReport" })
export type RenderedReport = typeof RenderedReport.Type

export const RenderedNote = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  updatedAt: Schema.Number,
  contentHash: Schema.String,
  markdown: Schema.String,
}).annotate({ identifier: "Herdr.RenderedNote" })
export type RenderedNote = typeof RenderedNote.Type

/** What a worker last reported to the user or the coordinator, as it wrote it. */
export const WorkerReport = Schema.Struct({
  worker: Herdr.Worker,
  name: Schema.optional(Schema.String),
  at: Schema.Number,
  contentHash: Schema.String,
  markdown: Schema.String,
}).annotate({ identifier: "Herdr.WorkerReport" })
export type WorkerReport = typeof WorkerReport.Type

export const WorkflowArtifacts = Schema.Struct({
  plan: Schema.optional(RenderedPlan),
  reports: Schema.Array(RenderedReport),
  answers: Schema.Array(WorkerReport),
  notes: Schema.Array(RenderedNote),
}).annotate({ identifier: "Herdr.WorkflowArtifacts" })
export type WorkflowArtifacts = typeof WorkflowArtifacts.Type

export const WorkflowResponse = Schema.Struct({
  state: Schema.NullOr(HerdrWorkflow.State),
  hasPlan: Schema.Boolean,
  requiredPeers: Schema.Array(Herdr.Worker),
  missingAgreements: Schema.Array(Herdr.Worker),
  objections: Schema.Array(HerdrWorkflow.Objection),
  lockError: Schema.optional(Schema.String),
  terminals: Schema.Array(LiveTerminal),
  workers: Schema.Array(WorkerStatus),
  artifacts: WorkflowArtifacts,
}).annotate({ identifier: "Herdr.WorkflowResponse" })
export type WorkflowResponse = typeof WorkflowResponse.Type

export const ProjectWorkflowItem = Schema.Struct({
  sessionID: Session.ID,
  title: Schema.optional(Schema.String),
  directory: Schema.String,
  hasPlan: Schema.Boolean,
  fingerprint: Schema.optional(Schema.String),
  approved: Schema.Boolean,
  packagesDone: Schema.Number,
  packagesTotal: Schema.Number,
  reportCount: Schema.Number,
  noteCount: Schema.Number,
  updatedAt: Schema.Number,
}).annotate({ identifier: "Herdr.ProjectWorkflowItem" })
export type ProjectWorkflowItem = typeof ProjectWorkflowItem.Type

export const ProjectWorkflowsResponse = Schema.Struct({
  items: Schema.Array(ProjectWorkflowItem),
}).annotate({ identifier: "Herdr.ProjectWorkflowsResponse" })
export type ProjectWorkflowsResponse = typeof ProjectWorkflowsResponse.Type

export const WorkerMessageResponse = Schema.Struct({
  delivered: Schema.Boolean,
  duplicate: Schema.Boolean,
  childSessionID: Session.ID,
}).annotate({ identifier: "Herdr.WorkerMessageResponse" })
export type WorkerMessageResponse = typeof WorkerMessageResponse.Type

// A stored artifact by its stable ID. `contentHash`, when given, must still match the canonical English markdown.
export const ArtifactRef = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("plan"), contentHash: Schema.optional(Schema.String) }),
  Schema.Struct({
    kind: Schema.Literal("report"),
    reportID: Schema.String.check(Schema.isMinLength(1)),
    contentHash: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("answer"),
    worker: Herdr.Worker,
    contentHash: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("note"),
    noteID: Schema.String.check(Schema.isMinLength(1)),
    contentHash: Schema.optional(Schema.String),
  }),
]).annotate({ identifier: "Herdr.ArtifactRef" })
export type ArtifactRef = typeof ArtifactRef.Type

export const TranslateResponse = Schema.Struct({
  translated: Schema.String,
  model: Model.Ref,
}).annotate({ identifier: "Herdr.TranslateResponse" })
export type TranslateResponse = typeof TranslateResponse.Type

export const ImportProjectResponse = Schema.Struct({
  sessionID: Session.ID,
  /** The plan file, relative to the imported folder. */
  plan: Schema.String,
  packages: Schema.Number,
  reports: Schema.Number,
  notes: Schema.Number,
  /** The same plan and reports were imported before; nothing new was stored. */
  existing: Schema.Boolean,
  /** The model that read the files. Absent when the plan's format needed none. */
  model: Schema.optional(Model.Ref),
}).annotate({ identifier: "Herdr.ImportProjectResponse" })
export type ImportProjectResponse = typeof ImportProjectResponse.Type

/** Lives in the `server.experimental` group (see `groups/experimental.ts`). */
export const HerdrEndpoints = [
  HttpApiEndpoint.get("herdr.cliModels", "/api/experimental/herdr/cli/models", {
    query: Schema.Struct({ cli: Herdr.BuiltInCli }),
    success: CliModelsResponse,
    error: [InvalidRequestError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.herdr.cliModels",
      summary: "List a CLI's models",
      description:
        "Ask a subscription CLI on the server machine which models it offers the account signed in to it. Empty when the CLI is not installed, not signed in, or did not answer. Experimental: may change without compatibility guarantees.",
      transform: (operation) => ({ ...operation, tags: ["experimental"] }),
    }),
  ),
  HttpApiEndpoint.get("herdr.workflow", "/api/experimental/herdr/workflow", {
    query: Schema.Struct({ sessionID: Session.ID }),
    success: WorkflowResponse,
    error: [InvalidRequestError, SessionNotFoundError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.herdr.workflow",
      summary: "Get Herdr workflow state",
      description:
        "Return the deterministic Herdr workflow state, agreements, objections, and lock status for a session. Experimental: may change without compatibility guarantees.",
      transform: (operation) => ({ ...operation, tags: ["experimental"] }),
    }),
  ),
  HttpApiEndpoint.post("herdr.approve", "/api/experimental/herdr/workflow/approve", {
    payload: Schema.Struct({ sessionID: Session.ID }),
    success: WorkflowResponse,
    error: [InvalidRequestError, SessionNotFoundError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.herdr.approve",
      summary: "Approve and lock Herdr plan",
      description:
        "Approve and lock the active Herdr workflow plan for a session after all required peers have agreed to its fingerprint. Experimental: may change without compatibility guarantees.",
      transform: (operation) => ({ ...operation, tags: ["experimental"] }),
    }),
  ),
  HttpApiEndpoint.get("herdr.projectWorkflows", "/api/experimental/herdr/project/workflows", {
    query: Schema.Struct({ projectID: Project.ID, directory: Schema.optional(Schema.String) }),
    success: ProjectWorkflowsResponse,
    error: [InvalidRequestError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.herdr.projectWorkflows",
      summary: "List Herdr project workflows",
      description:
        "List the Herdr coordinator sessions of a project with a summary of each saved workflow. The global project requires the directory, so separate folders never share workflows. Experimental: may change without compatibility guarantees.",
      transform: (operation) => ({ ...operation, tags: ["experimental"] }),
    }),
  ),
  HttpApiEndpoint.post("herdr.saveNote", "/api/experimental/herdr/workflow/note", {
    payload: Schema.Struct({
      sessionID: Session.ID,
      noteID: Schema.optional(Schema.String),
      title: Schema.optional(Schema.String),
      content: Schema.optional(Schema.String),
      delete: Schema.optional(Schema.Boolean),
    }),
    success: WorkflowResponse,
    error: [InvalidRequestError, SessionNotFoundError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.herdr.saveNote",
      summary: "Save or delete a Herdr note",
      description:
        "Create, update, or delete a note in the Herdr workflow of a session. Notes are stored in OpenCode and may exist before any plan. Experimental: may change without compatibility guarantees.",
      transform: (operation) => ({ ...operation, tags: ["experimental"] }),
    }),
  ),
  HttpApiEndpoint.post("herdr.workerMessage", "/api/experimental/herdr/worker/message", {
    payload: Schema.Struct({
      sessionID: Session.ID,
      worker: Herdr.Worker,
      childSessionID: Session.ID,
      messageID: SessionMessage.ID,
      text: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(8000)),
    }),
    success: WorkerMessageResponse,
    error: [InvalidRequestError, SessionNotFoundError, ConflictError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.herdr.workerMessage",
      summary: "Reply to a Herdr worker",
      description:
        "Send a user reply to the live native OpenCode worker session of a Herdr coordinator and wake it so its result returns to the coordinator. The child session ID must name the worker at the current team activation and worker epoch. Retrying a message ID is idempotent. Experimental: may change without compatibility guarantees.",
      transform: (operation) => ({ ...operation, tags: ["experimental"] }),
    }),
  ),
  HttpApiEndpoint.post("herdr.translate", "/api/experimental/herdr/workflow/translate", {
    payload: Schema.Struct({
      sessionID: Session.ID,
      artifact: ArtifactRef,
      targetLanguage: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
      /** Translates instead of the free models. Its provider may charge for it. */
      model: Schema.optional(Model.Ref),
    }),
    success: TranslateResponse,
    error: [InvalidRequestError, SessionNotFoundError, LocationNotFoundError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.herdr.translate",
      summary: "Translate a Herdr artifact",
      description:
        "Translate a Herdr plan, report, worker's report, or note of a coordinator session into another language with the given model only, or without one with a free OpenCode model, trying the next when one is unavailable. It runs in a short-lived session of its own, without the coordinator's history. The translation is returned only: the coordinator's messages, the stored workflow, and project files are not changed, and the coordinator's run is not steered. A stale content hash is rejected. Experimental: may change without compatibility guarantees.",
      transform: (operation) => ({ ...operation, tags: ["experimental"] }),
    }),
  ),
  HttpApiEndpoint.post("herdr.importProject", "/api/experimental/herdr/project/import", {
    payload: Schema.Struct({
      directory: Schema.String,
      membership: Herdr.Membership,
      /** Reads the files instead of the free models. Its provider may charge for it. */
      model: Schema.optional(Model.Ref),
    }),
    success: ImportProjectResponse,
    error: [InvalidRequestError, LocationNotFoundError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.herdr.importProject",
      summary: "Import a project's old plan and reports",
      description:
        "Search a project folder for a plan and reports and store them as the draft workflow of a new Herdr coordinator session. Plans in the agent-system format are read directly; any other format is found and converted by a free OpenCode model, or by `model` when the request names one. The folder's files are only read, and nothing imported counts as agreed, reviewed or approved. Importing the same files again returns the earlier session. Experimental: may change without compatibility guarantees.",
      transform: (operation) => ({ ...operation, tags: ["experimental"] }),
    }),
  ),
] as const
