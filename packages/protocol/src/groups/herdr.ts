import { Herdr } from "@opencode/schema/herdr"
import { HerdrWorkflow } from "@opencode/schema/herdr-workflow"
import { Session } from "@opencode/schema/session"
import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"
import { InvalidRequestError, SessionNotFoundError } from "../errors.js"

export const LiveTerminal = Schema.Struct({
  address: Schema.String,
  name: Schema.String,
  state: Schema.String,
  status: Schema.optional(Schema.String),
}).annotate({ identifier: "Herdr.LiveTerminal" })
export type LiveTerminal = typeof LiveTerminal.Type

export const WorkflowResponse = Schema.Struct({
  state: Schema.NullOr(HerdrWorkflow.State),
  requiredPeers: Schema.Array(Herdr.Worker),
  missingAgreements: Schema.Array(Herdr.Worker),
  objections: Schema.Array(HerdrWorkflow.Objection),
  lockError: Schema.optional(Schema.String),
  terminals: Schema.Array(LiveTerminal),
}).annotate({ identifier: "Herdr.WorkflowResponse" })
export type WorkflowResponse = typeof WorkflowResponse.Type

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
] as const
