import { Herdr } from "@opencode/schema/herdr"
import { HerdrWorkflow } from "@opencode/schema/herdr-workflow"
import { Project } from "@opencode/schema/project"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"
import { ConflictError, InvalidRequestError, SessionNotFoundError } from "../errors.js"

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
  status: Schema.String,
  sessionID: Schema.optional(Session.ID),
  terminalName: Schema.optional(Schema.String),
}).annotate({ identifier: "Herdr.WorkerStatus" })
export type WorkerStatus = typeof WorkerStatus.Type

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

export const WorkflowArtifacts = Schema.Struct({
  plan: Schema.optional(RenderedPlan),
  reports: Schema.Array(RenderedReport),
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

/** Lives in the `server.experimental` group (see `groups/experimental.ts`). */
export const HerdrEndpoints = [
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
] as const
