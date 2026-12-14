export * as SessionRunnerModel from "./model.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LanguageModel } from "@opencode/ai/effect"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Context, Effect, Layer, Schema } from "effect"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { Agent } from "../../agent.js"
import { Flag } from "../../flag.js"
import { ModelResolver } from "../../model-resolver.js"
import { PluginHooks } from "../../plugin/hooks.js"
import { HerdrSession } from "../herdr.js"
import { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"

export class ModelNotSelectedError extends Schema.TaggedError<ModelNotSelectedError>()(
  "SessionRunnerModel.ModelNotSelectedError",
  { sessionID: SessionSchema.ID },
) {
  override get message() {
    return `No model is available for session ${this.sessionID}`
  }
}

export class ModelUnavailableError extends Schema.TaggedError<ModelUnavailableError>()(
  "SessionRunnerModel.ModelUnavailableError",
  { providerID: Provider.ID, modelID: Model.ID },
) {
  override get message() {
    if (this.providerID === "azure-cognitive-services")
      return `Model unavailable: ${this.providerID}/${this.modelID}. This provider has been deprecated; use azure/${this.modelID} instead.`
    if (this.providerID === "google-vertex-anthropic")
      return `Model unavailable: ${this.providerID}/${this.modelID}. This provider has been deprecated; use google-vertex/${this.modelID} instead.`
    return `Model unavailable: ${this.providerID}/${this.modelID}`
  }
}
export class CoordinatorModelError extends Schema.TaggedError<CoordinatorModelError>()(
  "SessionRunnerModel.CoordinatorModelError",
  { providerID: Provider.ID, modelID: Model.ID, reason: Schema.Literals(["provider", "paid"]) },
) {
  override get message() {
    const model = `${this.providerID}/${this.modelID}`
    if (this.reason === "provider")
      return `Herdr coordinators use OpenCode models only; ${model} is not one. Choose an OpenCode model in Herdr Settings -> Coordinator.`
    return `Herdr coordinators use a free OpenCode model unless one is chosen explicitly; ${model} is not free. Choose the model in Herdr Settings -> Coordinator.`
  }
}

export type Error = ModelNotSelectedError | ModelUnavailableError | CoordinatorModelError | ModelResolver.Error

/**
 * `free-opencode` requires a free OpenCode model for this request whatever the session is. Without it, Herdr
 * coordinators (not workers) are held to OpenCode models that are free or exactly their explicit coordinator model. A
 * planning consultation's paid exception comes from its parent coordinator's explicit choice.
 */
export type Policy = "free-opencode"
export type Resolved = ModelResolver.Resolved

export interface Interface {
  readonly select: (
    session: SessionSchema.Info,
    available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
  ) => Effect.Effect<
    { readonly info: Model.Info; readonly variant: Model.VariantID | undefined },
    ModelNotSelectedError | ModelUnavailableError
  >
  /** Availability is sampled lazily for each explicitly selected model resolution. */
  readonly resolve: (
    session: SessionSchema.Info,
    available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
    request: { readonly kind: SessionRequestKind; readonly agent: Agent.ID; readonly policy?: Policy },
  ) => Effect.Effect<Resolved, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRunnerModel") {}

/** Builds a Resolved whose catalog identity mirrors the route model. Test or embedding seam. */
export const resolved = (
  model: LanguageModel,
  options: {
    readonly capabilities: Model.Capabilities
    readonly variant?: Model.VariantID
    readonly cost: Model.Info["cost"]
    readonly limit: Model.Info["limit"]
    readonly compaction?: Provider.Compaction
    readonly transport?: Provider.Transport
  },
): Resolved => ({
  model,
  ref: Model.Ref.make({
    id: Model.ID.make(model.id),
    providerID: Provider.ID.make(model.provider),
    ...(options.variant === undefined ? {} : { variant: options.variant }),
  }),
  capabilities: options.capabilities,
  cost: options.cost,
  limit: options.limit,
  compaction: options.compaction,
  transport: options.transport,
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const resolver = yield* ModelResolver.Service
    const agents = yield* Agent.Service
    const hooks = yield* PluginHooks.Service
    const flags = yield* Flag.Service
    const store = yield* SessionStore.Service
    // Location plugins populate and filter the catalog asynchronously during layer startup.
    const select = Effect.fn("SessionRunnerModel.select")(function* (
      session: SessionSchema.Info,
      available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
    ) {
      const find = (ref: Model.Ref) =>
        available().pipe(
          Effect.map((models) => models.find((model) => model.providerID === ref.providerID && model.id === ref.id)),
        )
      if (session.model) {
        const info = yield* find(session.model)
        if (info) return { info, variant: session.model.variant }
        return yield* new ModelUnavailableError({ providerID: session.model.providerID, modelID: session.model.id })
      }
      const agent = (yield* agents.select(session.agent)).info?.model
      const preferred = agent && (yield* find(agent))
      if (preferred) return { info: preferred, variant: agent.variant }
      const info = yield* resolver.fallback()
      if (info) return { info, variant: undefined }
      return yield* new ModelNotSelectedError({ sessionID: session.id })
    })
    return Service.of({
      select,
      resolve: Effect.fn("SessionRunnerModel.resolve")(function* (session, available, request) {
        const selected = yield* select(session, available)
        const ref = Model.Ref.make({
          providerID: selected.info.providerID,
          id: selected.info.id,
          ...(selected.variant === undefined ? {} : { variant: selected.variant }),
        })
        const model = (yield* hooks.trigger("session", "experimental.model.resolve", {
          sessionID: session.id,
          agent: request.agent,
          kind: request.kind,
          model: ref,
        })).model
        // Checked after the hook, which may replace the model, and before anything is sent.
        const rule = yield* coordinatorRule(store, session, request.policy, flags.current().herdr.enabled)
        if (rule && !Model.isOpenCodeProvider(model.providerID))
          return yield* new CoordinatorModelError({
            providerID: model.providerID,
            modelID: model.id,
            reason: "provider",
          })
        const kept = model.providerID === ref.providerID && model.id === ref.id && model.variant === ref.variant
        // Same provider only: the model may be hidden from the picker, and its credentials and hooks stay the selection's.
        const resolved = kept
          ? yield* resolver.resolveModel(selected.info, selected.variant)
          : model.providerID === ref.providerID
            ? yield* resolver.resolve(model)
            : undefined
        if (!resolved) return yield* new ModelUnavailableError({ providerID: model.providerID, modelID: model.id })
        if (rule && !allowed(rule, resolved))
          return yield* new CoordinatorModelError({
            providerID: resolved.ref.providerID,
            modelID: resolved.ref.id,
            reason: Model.isOpenCodeProvider(resolved.ref.providerID) ? "paid" : "provider",
          })
        return resolved
      }),
    })
  }),
)

/**
 * The rule for this request, or undefined when none applies. A rule's `exact` is the only paid model it allows. Worker
 * and non-Herdr sessions get a rule only from an explicit policy. A planning consultation's `exact` is its stored parent
 * coordinator's explicit choice, never the copy in its own settings, which may be stale.
 */
function coordinatorRule(
  store: SessionStore.Interface,
  session: SessionSchema.Info,
  policy: Policy | undefined,
  herdr: boolean,
) {
  return Effect.gen(function* () {
    if (policy === "free-opencode") return { exact: undefined }
    if (!herdr) return
    const member = HerdrSession.membership(session)
    if (!member || member.worker) return
    if (!member.consultation) return { exact: member.settings.coordinator }
    if (!session.parentID) return { exact: undefined }
    const parent = yield* store.get(session.parentID)
    const parentMember = parent && HerdrSession.membership(parent)
    if (!parentMember || parentMember.worker || parentMember.consultation) return { exact: undefined }
    return { exact: parentMember.settings.coordinator }
  })
}

function allowed(rule: { readonly exact: Model.Ref | undefined }, resolved: Resolved) {
  if (!Model.isOpenCodeProvider(resolved.ref.providerID)) return false
  if (Model.isFree(resolved)) return true
  return (
    rule.exact !== undefined &&
    rule.exact.providerID === resolved.ref.providerID &&
    rule.exact.id === resolved.ref.id &&
    (rule.exact.variant ?? "default") === (resolved.ref.variant ?? "default")
  )
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [ModelResolver.node, Agent.node, PluginHooks.node, Flag.node, SessionStore.node],
})
