import { describe, expect } from "bun:test"
import path from "path"
import { AssistantMessage, Usage, type LLMRequest } from "@opencode/ai/effect"
import { TestAI } from "@opencode/ai/testing"
import { DateTime, Deferred, Effect, Fiber, Layer, Stream } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { aiClient } from "@opencode/core/effect/app-node-platform"
import { Flag } from "@opencode/core/flag"
import { Instance } from "@opencode/core/instance/service"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Instructions } from "@opencode/core/instructions/index"
import { InstructionBuiltIns } from "@opencode/core/instructions/builtins"
import { HerdrInstructions } from "@opencode/core/instructions/herdr"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { McpInstructions } from "@opencode/core/mcp/instructions"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { ReferenceInstructions } from "@opencode/core/reference/instructions"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionGenerate } from "@opencode/core/session/generate"
import { HerdrSession } from "@opencode/core/session/herdr"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SkillInstructions } from "@opencode/core/skill/instructions"
import { Tool } from "@opencode/core/tool"
import { Money } from "@opencode/schema/money"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { withEnv } from "./fixture/env"
import { tempGlobalLayer } from "./fixture/global"
import { location } from "./fixture/location"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it, testEffect } from "./lib/effect"
import { executeTool, toolIdentity } from "./lib/tool"

const KINDS: ReadonlyArray<SessionRequestKind> = ["primary", "compaction", "title", "generate"]
const usd = Money.USDPerMillionTokens.make
const tier = (input: number, output: number, read = 0, write = 0): Model.Info["cost"][number] => ({
  input: usd(input),
  output: usd(output),
  cache: { read: usd(read), write: usd(write) },
})

const opencode = Provider.ID.opencode
const go = Provider.ID.make("opencode-go")
const foreign = Provider.ID.make("foreign")
const high = Model.VariantID.make("high")
const standard = Model.VariantID.make("default")
const ids = {
  free: Model.ID.make("zen-free"),
  freeAlt: Model.ID.make("zen-free-alt"),
  paid: Model.ID.make("zen-paid"),
  pricey: Model.ID.make("zen-pricey"),
  unpriced: Model.ID.make("zen-unpriced"),
  output: Model.ID.make("zen-output"),
  goFree: Model.ID.make("go-free"),
  goPaid: Model.ID.make("go-paid"),
  foreignFree: Model.ID.make("foreign-free"),
  foreignPaid: Model.ID.make("foreign-paid"),
}
const ref = (providerID: Provider.ID, id: Model.ID, variant?: Model.VariantID) =>
  Model.Ref.make({ providerID, id, ...(variant ? { variant } : {}) })

const here = location({ directory: AbsolutePath.make("test") })
// The herdr flag as the policy reads it; each test sets it before resolving.
const herdr = { enabled: true }
const flags = Layer.sync(Flag.Service, () => {
  const current = () => ({
    ...Flag.resolve({ entries: [], channel: "local" }),
    herdr: { enabled: herdr.enabled, source: "config" as const },
  })
  return Flag.Service.of({
    current,
    changes: () => Stream.never,
    all: Effect.sync(current),
    enabled: (key) => Effect.sync(() => current()[key].enabled),
  })
})
const layer = AppNodeBuilder.build(
  LayerNode.group([
    Database.node,
    SessionStore.node,
    Provider.node,
    Model.node,
    ModelResolver.node,
    PluginHooks.node,
    SessionRunnerModel.node,
  ]),
  [Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(here))), Flag.node.replace(flags)],
)

const catalog = Effect.gen(function* () {
  const providers = yield* Provider.Service
  yield* providers.transform((editor) => {
    for (const providerID of [opencode, go, foreign])
      editor.update(providerID, (provider) => {
        provider.package = "@opencode/ai/providers/openai"
      })
    const add = (providerID: Provider.ID, id: Model.ID, cost: Model.Info["cost"]) =>
      editor.models.update(providerID, id, (model) => {
        model.cost = [...cost]
        model.variants = [{ id: high }]
      })
    add(opencode, ids.free, [tier(0, 0)])
    add(opencode, ids.freeAlt, [tier(0, 0)])
    add(opencode, ids.paid, [tier(3, 15)])
    add(opencode, ids.pricey, [tier(5, 25)])
    add(opencode, ids.unpriced, [])
    add(opencode, ids.output, [tier(0, 2)])
    add(go, ids.goFree, [tier(0, 0)])
    add(go, ids.goPaid, [tier(1, 4)])
    add(foreign, ids.foreignFree, [tier(0, 0)])
    add(foreign, ids.foreignPaid, [tier(3, 15)])
  })
})

// The paid opencode model's ID under the other eligible provider, for tests that need that pair.
const addGoPaid = Effect.gen(function* () {
  const providers = yield* Provider.Service
  yield* providers.transform((editor) =>
    editor.models.update(go, ids.paid, (model) => {
      model.cost = [tier(3, 15)]
      model.variants = [{ id: high }]
    }),
  )
})

// The hook moves requests for `from` to `to`, until the registering scope closes.
const route = (from: Model.ID, to: Model.Ref) =>
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "experimental.model.resolve", (event) =>
      Effect.sync(() => {
        if (event.model.id === from) event.model = to
      }),
    )
  })

const info = (input: {
  readonly id: string
  readonly model: Model.Ref
  readonly parentID?: Session.ID
  readonly metadata?: Session.Info["metadata"]
}) =>
  Session.Info.make({
    id: Session.ID.make(input.id),
    projectID: Project.ID.global,
    title: "test",
    model: input.model,
    ...(input.parentID ? { parentID: input.parentID } : {}),
    ...(input.metadata ? { metadata: input.metadata } : {}),
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
    location: here,
  })

const coordinatorID = Session.ID.make("ses_herdr_coordinator")
const coordinator = (model: Model.Ref, explicit?: Model.Ref) =>
  info({
    id: coordinatorID,
    model,
    metadata: {
      herdr: {
        mode: "programming",
        settings: { ...(explicit && { coordinator: explicit }), programming: { workers: [] } },
      },
    },
  })
// `copied` is the coordinator a consultation carries in its own settings; herdr_plan omits it for an inherited model.
const consultation = (model: Model.Ref, copied?: Model.Ref, parentID: Session.ID = coordinatorID) =>
  info({
    id: HerdrSession.planningID(parentID),
    parentID,
    model,
    metadata: {
      herdr: {
        mode: "planning",
        consultation: "msg_consult",
        settings: { ...(copied && { coordinator: copied }), planning: { workers: [] } },
      },
    },
  })
const worker = (model: Model.Ref) =>
  info({
    id: HerdrSession.workerID(coordinatorID, "implementer"),
    parentID: coordinatorID,
    model,
    metadata: {
      herdr: {
        mode: "programming",
        worker: "implementer",
        settings: { programming: { workers: [{ id: "implementer", engine: "opencode" }] } },
      },
    },
  })

// Writes the session's row, replacing an earlier one with its ID, and returns it as SessionStore reads it back.
const save = (session: Session.Info) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const directory = AbsolutePath.make("/project")
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const row = {
      id: session.id,
      project_id: Project.ID.global,
      parent_id: session.parentID ?? null,
      slug: session.id,
      directory,
      title: "test",
      version: "test",
      model: session.model ?? null,
      metadata: session.metadata ?? null,
    }
    yield* db
      .insert(SessionTable)
      .values(row)
      .onConflictDoUpdate({ target: SessionTable.id, set: row })
      .run()
      .pipe(Effect.orDie)
    const store = yield* SessionStore.Service
    const saved = yield* store.get(session.id)
    if (!saved) return yield* Effect.die(new Error("Session fixture missing"))
    return saved
  })

// Counts what would be sent: a request is dispatched only after its model resolves.
const dispatched = { count: 0 }
const resolve = (session: Session.Info, kind: SessionRequestKind, policy?: SessionRunnerModel.Policy) =>
  Effect.gen(function* () {
    const runner = yield* SessionRunnerModel.Service
    const models = yield* Model.Service
    const resolved = yield* runner.resolve(session, models.available, {
      kind,
      agent: Agent.ID.make(kind === "primary" || kind === "generate" ? "build" : kind),
      ...(policy ? { policy } : {}),
    })
    dispatched.count++
    return resolved.ref
  })
const rejected = (session: Session.Info, kind: SessionRequestKind, policy?: SessionRunnerModel.Policy) =>
  resolve(session, kind, policy).pipe(
    Effect.flip,
    Effect.flatMap((error) =>
      error instanceof SessionRunnerModel.CoordinatorModelError ? Effect.succeed(error) : Effect.die(error),
    ),
    Effect.tap((error) => Effect.sync(() => expect(error.message).toContain("Herdr Settings -> Coordinator"))),
  )
const start = (enabled = true) =>
  Effect.gen(function* () {
    herdr.enabled = enabled
    dispatched.count = 0
    yield* catalog
  })

describe("Model.isFree", () => {
  it.effect("is true only for a priced model whose every tier costs nothing", () =>
    Effect.sync(() => {
      expect(Model.isFree({ cost: [tier(0, 0)] })).toBe(true)
      expect(Model.isFree({ cost: [tier(0, 0), tier(0, 0)] })).toBe(true)
      expect(Model.isFree({ cost: [tier(0, 1)] })).toBe(false)
      expect(Model.isFree({ cost: [tier(0, 0, 1)] })).toBe(false)
      expect(Model.isFree({ cost: [tier(0, 0, 0, 1)] })).toBe(false)
      expect(Model.isFree({ cost: [] })).toBe(false)
      expect(Model.isFree({ cost: [tier(0, 0), { ...tier(1, 0), tier: { type: "context", size: 200_000 } }] })).toBe(
        false,
      )
      expect(Model.isOpenCodeProvider("opencode")).toBe(true)
      expect(Model.isOpenCodeProvider("opencode-go")).toBe(true)
      expect(Model.isOpenCodeProvider("foreign")).toBe(false)
    }),
  )

  it.effect("disableFree removes only all-zero OpenCode models", () =>
    withEnv({ OPENCODE_DISABLE_FREE_MODELS: "1" }, () =>
      Effect.gen(function* () {
        yield* start()
        const models = yield* Model.Service
        const listed = (yield* models.all()).map((model) => `${model.providerID}/${model.id}`).sort()
        expect(listed).toEqual(
          [
            `${opencode}/${ids.paid}`,
            `${opencode}/${ids.pricey}`,
            `${opencode}/${ids.unpriced}`,
            `${opencode}/${ids.output}`,
            `${go}/${ids.goPaid}`,
            `${foreign}/${ids.foreignFree}`,
            `${foreign}/${ids.foreignPaid}`,
          ].sort(),
        )
      }).pipe(Effect.provide(layer)),
    ),
  )
})

describe("Herdr coordinator model policy", () => {
  for (const kind of KINDS)
    it.effect(`${kind}: coordinators keep to OpenCode models that are free or exactly the explicit choice`, () =>
      Effect.gen(function* () {
        yield* start()
        // A foreign provider fails whether it was inherited or chosen explicitly.
        yield* rejected(coordinator(ref(foreign, ids.foreignFree)), kind)
        const explicitForeign = ref(foreign, ids.foreignPaid)
        expect((yield* rejected(coordinator(explicitForeign, explicitForeign), kind)).reason).toBe("provider")
        // An inherited model must be free: paid, unpriced and output-priced models fail closed.
        for (const id of [ids.paid, ids.unpriced, ids.output])
          expect((yield* rejected(coordinator(ref(opencode, id)), kind)).reason).toBe("paid")
        expect(yield* resolve(coordinator(ref(opencode, ids.free)), kind)).toEqual(ref(opencode, ids.free))
        expect(yield* resolve(coordinator(ref(go, ids.goFree)), kind)).toEqual(ref(go, ids.goFree))
        // The exact explicit paid model, variant included, is allowed.
        const explicit = ref(opencode, ids.paid, high)
        expect(yield* resolve(coordinator(explicit, explicit), kind)).toEqual(explicit)
        // Another variant of it, or another paid model of the same provider, is not.
        yield* rejected(coordinator(ref(opencode, ids.paid), explicit), kind)
        yield* rejected(coordinator(ref(opencode, ids.pricey), explicit), kind)
        expect(dispatched.count).toBe(3)
      }).pipe(Effect.provide(layer)),
    )

  for (const kind of KINDS)
    it.effect(`${kind}: a hook cannot swap an explicit paid coordinator for another paid model`, () =>
      Effect.gen(function* () {
        yield* start()
        const explicit = ref(opencode, ids.paid)
        yield* route(ids.paid, ref(opencode, ids.pricey))
        yield* rejected(coordinator(explicit, explicit), kind)
        yield* route(ids.free, ref(opencode, ids.unpriced))
        yield* rejected(coordinator(ref(opencode, ids.free)), kind)
        yield* route(ids.goFree, ref(go, ids.goPaid))
        yield* rejected(coordinator(ref(go, ids.goFree), explicit), kind)
        expect(dispatched.count).toBe(0)
      }).pipe(Effect.provide(layer)),
    )

  it.effect("rejects a paid title candidate on an inherited or explicit coordinator", () =>
    Effect.gen(function* () {
      yield* start()
      const explicit = ref(opencode, ids.paid)
      // selectTitle resolves its candidate as the session's model: a title agent model or the provider's small model.
      const candidate = (session: Session.Info, model: Model.Ref) => ({ ...session, model })
      yield* rejected(candidate(coordinator(ref(opencode, ids.free)), ref(opencode, ids.pricey)), "title")
      yield* rejected(candidate(coordinator(explicit, explicit), ref(opencode, ids.pricey)), "title")
      yield* rejected(candidate(coordinator(explicit, explicit), ref(foreign, ids.foreignFree)), "title")
      expect(yield* resolve(candidate(coordinator(explicit, explicit), ref(opencode, ids.free)), "title")).toEqual(
        ref(opencode, ids.free),
      )
      expect(dispatched.count).toBe(1)
    }).pipe(Effect.provide(layer)),
  )

  it.effect("holds an inherited consultation to free OpenCode models", () =>
    Effect.gen(function* () {
      yield* start()
      for (const kind of KINDS) {
        yield* rejected(consultation(ref(opencode, ids.paid)), kind)
        yield* rejected(consultation(ref(foreign, ids.foreignFree)), kind)
        expect(yield* resolve(consultation(ref(opencode, ids.free)), kind)).toEqual(ref(opencode, ids.free))
      }
    }).pipe(Effect.provide(layer)),
  )

  for (const kind of KINDS)
    it.effect(`${kind}: a consultation's paid model comes only from its parent coordinator's explicit choice`, () =>
      Effect.gen(function* () {
        yield* start()
        const paid = ref(opencode, ids.paid, high)
        const other = ref(opencode, ids.pricey, high)
        const free = ref(opencode, ids.free)
        // A legacy consultation: its parent only inherited the paid model, but the child carries it as explicit.
        yield* save(coordinator(paid))
        const legacy = yield* save(consultation(paid, paid))
        expect((yield* rejected(legacy, kind)).reason).toBe("paid")
        expect(yield* resolve(yield* save(consultation(free, paid)), kind)).toMatchObject(free)

        // The parent's explicit choice applies whether the child's copy is absent or differs.
        yield* save(coordinator(paid, paid))
        expect(yield* resolve(yield* save(consultation(paid)), kind)).toEqual(paid)
        expect(yield* resolve(yield* save(consultation(paid, other)), kind)).toEqual(paid)
        expect((yield* rejected(yield* save(consultation(other, other)), kind)).reason).toBe("paid")

        // Once the parent chooses another model or variant, the unchanged consultation is refused.
        const stale = yield* save(consultation(paid, paid))
        yield* save(coordinator(paid, other))
        expect((yield* rejected(stale, kind)).reason).toBe("paid")
        yield* save(coordinator(paid, ref(opencode, ids.paid)))
        expect((yield* rejected(stale, kind)).reason).toBe("paid")

        // A hook cannot swap the parent's choice for another paid model, even the one the child carries.
        yield* save(coordinator(paid, paid))
        const substituted = yield* save(consultation(paid, other))
        yield* route(ids.paid, other)
        expect((yield* rejected(substituted, kind)).reason).toBe("paid")
        expect(dispatched.count).toBe(3)
      }).pipe(Effect.provide(layer)),
    )

  for (const kind of KINDS)
    it.effect(`${kind}: a consultation without a valid root coordinator parent keeps to free OpenCode models`, () =>
      Effect.gen(function* () {
        yield* start()
        const paid = ref(opencode, ids.paid, high)
        const free = ref(opencode, ids.free)
        const check = (parentID: Session.ID) =>
          Effect.gen(function* () {
            expect((yield* rejected(yield* save(consultation(paid, paid, parentID)), kind)).reason).toBe("paid")
            expect(yield* resolve(yield* save(consultation(free, paid, parentID)), kind)).toMatchObject(free)
          })

        // No parent row at all.
        yield* check(coordinatorID)
        // A parent that is not a Herdr member, or whose membership is not valid.
        yield* save(info({ id: coordinatorID, model: paid }))
        yield* check(coordinatorID)
        yield* save(info({ id: coordinatorID, model: paid, metadata: { herdr: { mode: "programming" } } }))
        yield* check(coordinatorID)
        // A worker or consultation parent, each carrying the paid model as an explicit coordinator.
        const workerParent = yield* save(
          info({
            id: HerdrSession.workerID(coordinatorID, "implementer"),
            parentID: coordinatorID,
            model: paid,
            metadata: {
              herdr: {
                mode: "programming",
                worker: "implementer",
                settings: { coordinator: paid, programming: { workers: [{ id: "implementer", engine: "opencode" }] } },
              },
            },
          }),
        )
        expect(HerdrSession.membership(workerParent)?.worker).toBe("implementer")
        yield* check(workerParent.id)
        const consultationParent = yield* save(consultation(paid, paid))
        expect(HerdrSession.membership(consultationParent)?.consultation).toBeDefined()
        yield* check(consultationParent.id)
        expect(dispatched.count).toBe(5)
      }).pipe(Effect.provide(layer)),
    )

  it.effect("free-opencode policy applies to any session, without the herdr flag", () =>
    Effect.gen(function* () {
      yield* start(false)
      const plain = info({ id: "ses_plain", model: ref(opencode, ids.paid) })
      const explicit = ref(opencode, ids.paid)
      yield* route(ids.free, ref(opencode, ids.pricey))
      for (const kind of KINDS) {
        yield* rejected(plain, kind, "free-opencode")
        yield* rejected(coordinator(explicit, explicit), kind, "free-opencode")
        yield* rejected(worker(ref(foreign, ids.foreignFree)), kind, "free-opencode")
        // A same-provider hook replacement to a paid model is not dispatched.
        yield* rejected(info({ id: "ses_plain", model: ref(opencode, ids.free) }), kind, "free-opencode")
        expect(yield* resolve(info({ id: "ses_plain", model: ref(go, ids.goFree) }), kind, "free-opencode")).toEqual(
          ref(go, ids.goFree),
        )
      }
      expect(dispatched.count).toBe(KINDS.length)
      // With the flag off and no policy, a paid coordinator is not checked.
      expect(yield* resolve(coordinator(ref(opencode, ids.paid)), "primary")).toEqual(ref(opencode, ids.paid))
    }).pipe(Effect.provide(layer)),
  )

  it.effect("leaves workers and non-Herdr sessions alone", () =>
    Effect.gen(function* () {
      yield* start()
      for (const kind of KINDS) {
        for (const model of [ref(foreign, ids.foreignPaid), ref(opencode, ids.paid), ref(opencode, ids.unpriced)]) {
          expect(yield* resolve(worker(model), kind)).toEqual(model)
          expect(yield* resolve(info({ id: "ses_plain", model }), kind)).toEqual(model)
        }
      }
    }).pipe(Effect.provide(layer)),
  )
})

// A persisted row hydrates an omitted model variant as "default", while stored coordinator settings keep theirs.
const stored = (session: Session.Info) => HerdrSession.membership(session)?.settings.coordinator

describe("Herdr coordinator default variant", () => {
  for (const kind of KINDS)
    it.effect(`${kind}: a persisted root coordinator treats an omitted variant and "default" as the same`, () =>
      Effect.gen(function* () {
        yield* start()
        yield* addGoPaid
        const paid = ref(opencode, ids.paid)
        const paidDefault = ref(opencode, ids.paid, standard)
        const paidHigh = ref(opencode, ids.paid, high)
        const goPaid = ref(go, ids.goPaid)

        for (const explicit of [paid, goPaid, paidDefault]) {
          const root = yield* save(coordinator(explicit, explicit))
          expect(stored(root)?.variant).toBe(explicit.variant)
          expect(root.model?.variant).toBe(standard)
          expect(yield* resolve(root, kind)).toEqual(ref(explicit.providerID, explicit.id, standard))
        }
        // The reverse direction, in memory: the explicit "default" allows a session model without a variant.
        expect((yield* resolve(coordinator(paid, paidDefault), kind)).variant).toBeUndefined()

        // A named variant survives persistence and matches only itself.
        const named = yield* save(coordinator(paidHigh, paidHigh))
        expect(named.model?.variant).toBe(high)
        expect(yield* resolve(named, kind)).toEqual(paidHigh)
        for (const explicit of [paid, paidDefault])
          expect((yield* rejected(yield* save(coordinator(paidHigh, explicit)), kind)).reason).toBe("paid")
        expect((yield* rejected(yield* save(coordinator(paid, paidHigh)), kind)).reason).toBe("paid")

        // Neither another model nor the same ID under the other OpenCode provider is the explicit choice.
        for (const model of [ref(opencode, ids.pricey), ref(go, ids.paid)]) {
          const root = yield* save(coordinator(model, paid))
          expect(root.model?.variant).toBe(standard)
          expect((yield* rejected(root, kind)).reason).toBe("paid")
        }
        for (const model of [ref(foreign, ids.foreignPaid), ref(foreign, ids.foreignFree)])
          expect((yield* rejected(yield* save(coordinator(model, model)), kind)).reason).toBe("provider")

        const root = yield* save(coordinator(paid, paid))
        expect((yield* rejected(root, kind, "free-opencode")).reason).toBe("paid")
        expect(dispatched.count).toBe(5)

        for (const substitute of [ref(opencode, ids.pricey), paidHigh])
          yield* Effect.gen(function* () {
            yield* route(ids.paid, substitute)
            expect((yield* rejected(root, kind)).reason).toBe("paid")
          }).pipe(Effect.scoped)

        // A hook's own omitted variant is kept, not restored to the session's "default".
        const explicitDefault = yield* save(coordinator(paid, paidDefault))
        expect(stored(explicitDefault)?.variant).toBe(standard)
        expect(explicitDefault.model?.variant).toBe(standard)
        yield* route(ids.paid, paid)
        const hooked = yield* resolve(explicitDefault, kind)
        expect(hooked).toMatchObject(paid)
        expect(hooked.variant).toBeUndefined()
        expect(dispatched.count).toBe(6)
      }).pipe(Effect.provide(layer)),
    )

  for (const kind of KINDS)
    it.effect(`${kind}: a persisted consultation matches its parent's default variant canonically`, () =>
      Effect.gen(function* () {
        yield* start()
        yield* addGoPaid
        const paid = ref(opencode, ids.paid)
        const paidDefault = ref(opencode, ids.paid, standard)
        const paidHigh = ref(opencode, ids.paid, high)
        const stale = ref(opencode, ids.pricey, high)

        const parent = yield* save(coordinator(paid, paid))
        expect(stored(parent)?.variant).toBeUndefined()
        expect(parent.model?.variant).toBe(standard)
        for (const copied of [undefined, stale]) {
          const child = yield* save(consultation(paid, copied))
          expect(child.model?.variant).toBe(standard)
          expect(yield* resolve(child, kind)).toEqual(paidDefault)
        }
        const child = yield* save(consultation(paid, stale))
        expect((yield* rejected(child, kind, "free-opencode")).reason).toBe("paid")
        const mismatched = yield* save(consultation(paidHigh, paid))
        expect(mismatched.model?.variant).toBe(high)
        expect((yield* rejected(mismatched, kind)).reason).toBe("paid")

        // A parent that only inherited the paid model grants nothing, whatever the child's copy says.
        const inherited = yield* save(coordinator(paid))
        expect(stored(inherited)).toBeUndefined()
        expect(inherited.model?.variant).toBe(standard)
        for (const copied of [paid, paidDefault])
          expect((yield* rejected(yield* save(consultation(paid, copied)), kind)).reason).toBe("paid")

        // Once the parent chooses another model, provider or variant, the unchanged consultation is refused.
        const unchanged = yield* save(consultation(paid, paid))
        for (const choice of [ref(opencode, ids.pricey), ref(go, ids.paid), paidHigh]) {
          yield* save(coordinator(paid, choice))
          expect((yield* rejected(unchanged, kind)).reason).toBe("paid")
        }
        expect(dispatched.count).toBe(2)

        const explicitDefault = yield* save(coordinator(paid, paidDefault))
        expect(stored(explicitDefault)?.variant).toBe(standard)
        expect(explicitDefault.model?.variant).toBe(standard)
        const reversed = yield* save(consultation(paid, stale))
        expect(reversed.model?.variant).toBe(standard)
        yield* route(ids.paid, paid)
        const hooked = yield* resolve(reversed, kind)
        expect(hooked).toMatchObject(paid)
        expect(hooked.variant).toBeUndefined()
        expect(dispatched.count).toBe(3)
      }).pipe(Effect.provide(layer)),
    )
})

const nodes = LayerNode.group([
  Database.node,
  Bus.node,
  Job.node,
  Session.node,
  SessionExecution.node,
  LocationServiceMap.node,
  Global.node,
])
// Consultations are only created here; nothing runs them.
const idle = Layer.succeed(
  SessionExecution.Service,
  SessionExecution.Service.of({
    active: Effect.succeed(new Set()),
    isActive: () => Effect.succeed(false),
    resume: () => Effect.void,
    wake: () => Effect.void,
    interrupt: () => Effect.succeed(false),
    awaitIdle: () => Effect.void,
  }),
)
const teamIt = testEffect(
  AppNodeBuilder.build(nodes, [
    SessionExecution.node.replace(idle),
    Global.node.replace(tempGlobalLayer),
    offlineModels,
  ]),
)

// A Location with the herdr flag on, and `plan` to call the real herdr_plan tool from a session in it.
const team = (directory: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() =>
      Bun.write(path.join(directory, "opencode.json"), JSON.stringify({ experimental: { herdr: true } })),
    )
    const where = Location.Ref.make({ directory: AbsolutePath.make(directory) })
    const sessions = yield* Session.Service
    const locations = yield* LocationServiceMap.Service
    yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(locations.get(where)))
    yield* Agent.Service.use((agents) =>
      agents.transform((editor) =>
        editor.update(toolIdentity.agent, (agent) => {
          agent.mode = "primary"
          agent.permissions.push({ action: "*", resource: "*", effect: "allow" })
        }),
      ),
    ).pipe(Effect.provide(locations.get(where)))
    const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(where)))
    const plan = (sessionID: Session.ID) =>
      executeTool(registry, {
        ...toolIdentity,
        // herdr_plan derives its inbox item ID from the message, so each parent needs its own.
        messageID: SessionMessage.ID.create(),
        sessionID,
        call: {
          type: "tool-call",
          id: `call-plan-${sessionID}`,
          name: HerdrSession.planTool,
          input: { blocker: "Which API should this use?" },
        },
      })
    return { where, sessions, locations, plan }
  })

describe("Herdr planning consultation", () => {
  teamIt.live("copies only an explicit coordinator into the consultation", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const { where, sessions, plan } = yield* team(dir.path)
          const inherited = ref(opencode, ids.paid)
          const explicit = ref(opencode, ids.pricey, high)
          const consult = (metadata: Session.Info["metadata"]) =>
            Effect.gen(function* () {
              const parent = yield* sessions.create({
                location: where,
                agent: toolIdentity.agent,
                model: inherited,
                permissions: [{ action: "*", resource: "*", effect: "allow" }],
                metadata,
              })
              const result = yield* plan(parent.id)
              expect(result.status).toBe("completed")
              return yield* sessions.get(HerdrSession.planningID(parent.id))
            })

          const fromInherited = yield* consult({
            herdr: { mode: "programming", settings: { programming: { workers: [] } } },
          })
          expect(fromInherited.model).toMatchObject(inherited)
          expect(HerdrSession.membership(fromInherited)?.consultation).toBeDefined()
          expect(HerdrSession.membership(fromInherited)?.settings.coordinator).toBeUndefined()

          const fromExplicit = yield* consult({
            herdr: { mode: "programming", settings: { coordinator: explicit, programming: { workers: [] } } },
          })
          expect(fromExplicit.model).toMatchObject(explicit)
          expect(HerdrSession.membership(fromExplicit)?.settings.coordinator).toEqual(explicit)
        }),
      ),
    ),
  )

  teamIt.live("refuses a reused legacy consultation that carries an inherited paid coordinator", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const { where, sessions, locations, plan } = yield* team(dir.path)
          const paid = ref(opencode, ids.paid, high)
          const permissions: Session.Info["permissions"] = [{ action: "*", resource: "*", effect: "allow" }]
          const parent = yield* sessions.create({
            location: where,
            agent: toolIdentity.agent,
            model: paid,
            permissions,
            metadata: { herdr: { mode: "programming", settings: { programming: { workers: [] } } } },
          })
          const childID = HerdrSession.planningID(parent.id)
          yield* sessions.create({
            id: childID,
            parentID: parent.id,
            agent: toolIdentity.agent,
            model: paid,
            permissions,
            metadata: {
              herdr: {
                mode: "planning",
                consultation: "msg_legacy",
                settings: { coordinator: paid, planning: { workers: [] } },
              },
            },
          })

          expect((yield* plan(parent.id)).status).toBe("completed")
          const child = yield* sessions.get(childID)
          expect(child.id).toBe(childID)
          expect(child.model).toMatchObject(paid)
          expect(HerdrSession.membership(child)?.consultation).toBe(SessionMessage.ID.make("msg_legacy"))
          expect(HerdrSession.membership(child)?.settings.coordinator).toEqual(paid)

          yield* catalog.pipe(Effect.provide(locations.get(where)))
          // Signed out, the OpenCode plugin disables paid models. A placeholder key keeps them selectable here, so the
          // refusal comes from the coordinator rule. Only resolution runs, so nothing is sent.
          yield* Provider.Service.use((providers) =>
            providers.transform((editor) =>
              editor.update(opencode, (provider) => {
                provider.activation = "enabled"
                provider.settings = { ...provider.settings, apiKey: "test" }
              }),
            ),
          ).pipe(Effect.provide(locations.get(where)))
          for (const kind of KINDS)
            expect((yield* rejected(child, kind).pipe(Effect.provide(locations.get(where)))).reason).toBe("paid")
        }),
      ),
    ),
  )
})

// What generation sends: TestAI answers every request and records it.
const requests: LLMRequest[] = []
const client = TestAI.layer({
  stream: () => Stream.die(new Error("unused")),
  generate: (request) =>
    Effect.sync(() => {
      requests.push(request)
      return {
        message: new AssistantMessage({ role: "assistant", content: [{ type: "text", text: "Free answer" }] }),
        usage: new Usage({
          inputTokens: 10,
          outputTokens: 2,
          nonCachedInputTokens: 10,
          cacheReadInputTokens: 0,
          cacheWriteInputTokens: 0,
        }),
        finish: { reason: "stop" as const },
      }
    }),
})
const generateIt = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      Project.node,
      SessionStore.node,
      Agent.node,
      Provider.node,
      Model.node,
      ModelResolver.node,
      PluginHooks.node,
      SessionRunnerModel.node,
      InstructionBuiltIns.node,
      SessionContext.node,
      aiClient,
    ]),
    [
      aiClient.replace(client),
      Flag.node.replace(flags),
      InstructionBuiltIns.node.replace(
        Layer.mock(InstructionBuiltIns.Service, { load: () => Effect.succeed(Instructions.empty) }),
      ),
      InstructionDiscovery.node.replace(
        Layer.mock(InstructionDiscovery.Service, {
          project: true,
          global: true,
          claude: true,
          load: () => Effect.succeed(Instructions.empty),
        }),
      ),
      SkillInstructions.node.replace(
        Layer.mock(SkillInstructions.Service, { load: () => Effect.succeed(Instructions.empty) }),
      ),
      ReferenceInstructions.node.replace(
        Layer.mock(ReferenceInstructions.Service, { load: () => Effect.succeed(Instructions.empty) }),
      ),
      McpInstructions.node.replace(
        Layer.mock(McpInstructions.Service, { load: () => Effect.succeed(Instructions.empty) }),
      ),
      PluginSupervisor.node.replace(Layer.empty),
      Tool.node.replace(
        Layer.mock(Tool.Service, {
          snapshot: () => Effect.succeed({ definitions: [], execute: () => Effect.die(new Error("unused")) }),
          transform: () => Effect.die(new Error("unused")),
        }),
      ),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
    ],
  ),
)

// The Location generation runs in: this test's SessionContext and a Plugin service whose activation is `activation`.
const instances = (context: SessionContext.Interface, activation: Effect.Effect<void>) =>
  Instance.Service.of({
    provide: () =>
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(SessionContext.Service, context),
          Layer.mock(Plugin.Service, { awaitActivation: activation }),
        ) as Layer.Layer<Instance.Services>,
      ),
  })
// A server handler must never reach plugin activation.
const unawaited = Effect.die(new Error("generation awaited plugin activation"))
const generate = (input: SessionGenerate.Input, activation: Effect.Effect<void> = unawaited) =>
  Effect.gen(function* () {
    const context = yield* SessionContext.Service
    return yield* SessionGenerate.generate(input).pipe(
      Effect.provideService(Instance.Service, instances(context, activation)),
    )
  })
const refused = (input: SessionGenerate.Input) =>
  generate(input).pipe(
    Effect.flip,
    Effect.flatMap((error) =>
      error instanceof SessionRunnerModel.CoordinatorModelError ? Effect.succeed(error) : Effect.die(error),
    ),
  )
const startGenerate = Effect.gen(function* () {
  // With the herdr flag off, a plain session gets a model rule only from the policy generate forwards.
  yield* start(false)
  requests.length = 0
})
const plainSession = (model: Model.Ref) => info({ id: "ses_plain", model })

describe("SessionGenerate free-opencode policy", () => {
  generateIt.effect("history: false forwards the policy and returns the dispatched post-hook free model", () =>
    Effect.gen(function* () {
      yield* startGenerate
      yield* route(ids.free, ref(opencode, ids.freeAlt))
      const result = yield* generate({
        session: plainSession(ref(opencode, ids.free)),
        prompt: "Summarize",
        history: false,
        awaitPlugins: false,
        policy: "free-opencode",
      })
      expect(result.text).toBe("Free answer")
      // The hook's replacement, not the session's model, is what was dispatched and reported.
      expect(result.model).toEqual(ref(opencode, ids.freeAlt))
      expect(requests).toHaveLength(1)

      // The same paid request passes without the policy and is refused with it, so the policy reached the resolver.
      const paid = plainSession(ref(opencode, ids.paid))
      const base = { session: paid, prompt: "Summarize", history: false, awaitPlugins: false }
      expect((yield* generate(base)).model).toEqual(ref(opencode, ids.paid))
      expect(requests).toHaveLength(2)
      expect((yield* refused({ ...base, policy: "free-opencode" })).reason).toBe("paid")
      // A request model override is held to the policy too.
      expect(
        (yield* refused({
          session: plainSession(ref(opencode, ids.free)),
          model: ref(foreign, ids.foreignFree),
          prompt: "Summarize",
          history: false,
          awaitPlugins: false,
          policy: "free-opencode",
        })).reason,
      ).toBe("provider")
      expect(requests).toHaveLength(2)
    }),
  )

  generateIt.effect("rejects a hook-replaced paid model before dispatch", () =>
    Effect.gen(function* () {
      yield* startGenerate
      yield* route(ids.free, ref(opencode, ids.pricey))
      yield* route(ids.goFree, ref(go, ids.goPaid))
      for (const model of [ref(opencode, ids.free), ref(go, ids.goFree)]) {
        const error = yield* refused({
          session: plainSession(model),
          prompt: "Summarize",
          history: false,
          awaitPlugins: false,
          policy: "free-opencode",
        })
        expect(error.reason).toBe("paid")
      }
      expect(requests).toHaveLength(0)
    }),
  )

  generateIt.effect("history: true forwards the policy", () =>
    Effect.gen(function* () {
      yield* startGenerate
      const db = (yield* Database.Service).db
      const projects = yield* Project.Service
      const store = yield* SessionStore.Service
      const agents = yield* Agent.Service
      yield* agents.transform((editor) =>
        editor.update(Agent.ID.make("build"), (agent) => {
          agent.mode = "primary"
        }),
      )
      const id = Session.ID.make("ses_generate_history")
      yield* db
        .insert(SessionTable)
        .values({
          id,
          project_id: (yield* projects.resolve(AbsolutePath.make("/project"))).id,
          slug: "generate-history",
          directory: "/project",
          title: "Generate history",
          version: "test",
          agent: Agent.ID.make("build"),
        })
        .run()
        .pipe(Effect.orDie)
      const session = yield* store.get(id)
      if (!session) return yield* Effect.die(new Error("Session fixture missing"))
      const error = yield* refused({
        session,
        model: ref(opencode, ids.paid),
        prompt: "Summarize",
        awaitPlugins: false,
        policy: "free-opencode",
      })
      expect(error.reason).toBe("paid")
      expect(requests).toHaveLength(0)
    }),
  )

  generateIt.effect("awaits plugin activation by default and skips it only when awaitPlugins is false", () =>
    Effect.gen(function* () {
      yield* startGenerate
      const input = { session: plainSession(ref(opencode, ids.free)), prompt: "Summarize", history: false }
      const reached = yield* Deferred.make<void>()
      const blocked = yield* generate(
        input,
        Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)),
      ).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(reached)
      expect(requests).toHaveLength(0)
      yield* Fiber.interrupt(blocked)
      // The same request with awaitPlugins: false never reaches activation (it would die) and is sent.
      expect((yield* generate({ ...input, awaitPlugins: false, policy: "free-opencode" })).model).toEqual(
        ref(opencode, ids.free),
      )
      expect(requests).toHaveLength(1)
    }),
  )
})

describe("SessionGenerate consultation coordinator", () => {
  generateIt.effect("dispatches a paid consultation only on its parent's explicit choice", () =>
    Effect.gen(function* () {
      yield* start()
      requests.length = 0
      const paid = ref(opencode, ids.paid, high)
      const free = ref(opencode, ids.free)
      const input = (session: Session.Info) => ({ session, prompt: "Summarize", history: false, awaitPlugins: false })

      yield* save(coordinator(paid))
      const legacy = yield* save(consultation(paid, paid))
      expect((yield* refused(input(legacy))).reason).toBe("paid")
      expect(requests).toHaveLength(0)

      yield* save(coordinator(paid, paid))
      expect((yield* generate(input(legacy))).model).toEqual(paid)
      expect(requests).toHaveLength(1)

      requests.length = 0
      yield* save(coordinator(paid))
      expect((yield* generate(input(yield* save(consultation(free, paid))))).model).toMatchObject(free)
      expect(requests).toHaveLength(1)
    }),
  )

  const unhydrated = ref(opencode, ids.paid)
  const stale = ref(opencode, ids.pricey, high)
  const summarize = (session: Session.Info) => ({
    session,
    prompt: "Summarize",
    history: false,
    awaitPlugins: false,
  })
  // A persisted paid parent with the given explicit choice, and its persisted consultation with a stale copy.
  const persisted = (explicit: Model.Ref | undefined, model = unhydrated) =>
    Effect.gen(function* () {
      const parent = yield* save(coordinator(unhydrated, explicit))
      const child = yield* save(consultation(model, stale))
      expect(stored(parent)?.variant).toBe(explicit?.variant)
      expect(parent.model?.variant).toBe(standard)
      expect(child.model?.variant).toBe(model.variant ?? standard)
      return [parent, child] as const
    })

  generateIt.effect("dispatches a reloaded parent and consultation whose explicit choice omits the variant", () =>
    Effect.gen(function* () {
      yield* start()
      requests.length = 0
      for (const [index, session] of (yield* persisted(unhydrated)).entries()) {
        expect((yield* generate(summarize(session))).model.variant).toBe(standard)
        expect(requests).toHaveLength(index + 1)
      }
    }),
  )

  generateIt.effect("dispatches a hook's omitted variant under an explicit default choice", () =>
    Effect.gen(function* () {
      yield* start()
      requests.length = 0
      const sessions = yield* persisted(ref(opencode, ids.paid, standard))
      yield* route(ids.paid, unhydrated)
      for (const [index, session] of sessions.entries()) {
        expect((yield* generate(summarize(session))).model.variant).toBeUndefined()
        expect(requests).toHaveLength(index + 1)
      }
    }),
  )

  generateIt.effect("sends nothing for a default-variant consultation outside its parent's choice", () =>
    Effect.gen(function* () {
      yield* start()
      requests.length = 0
      const [, inherited] = yield* persisted(undefined)
      expect((yield* refused(summarize(inherited))).reason).toBe("paid")
      const [, mismatched] = yield* persisted(unhydrated, ref(opencode, ids.paid, high))
      expect((yield* refused(summarize(mismatched))).reason).toBe("paid")
      const [, substituted] = yield* persisted(unhydrated)
      for (const substitute of [ref(opencode, ids.pricey), ref(opencode, ids.paid, high)])
        yield* Effect.gen(function* () {
          yield* route(ids.paid, substitute)
          expect((yield* refused(summarize(substituted))).reason).toBe("paid")
        }).pipe(Effect.scoped)
      expect(requests).toHaveLength(0)
    }),
  )
})

describe("Herdr instructions language", () => {
  const guidance = (session: Session.Info) => {
    const member = HerdrSession.membership(session)
    if (!member) return Effect.die(new Error("not a Herdr member"))
    return Instructions.read(HerdrInstructions.make(member)).pipe(Effect.map((entries) => String(entries[0]?.value)))
  }

  it.effect("keeps artifacts behind the coordinator in English and translations out of them", () =>
    Effect.gen(function* () {
      const lead = yield* guidance(coordinator(ref(opencode, ids.free)))
      expect(lead).toContain("Write and keep every artifact behind the coordinator in English")
      expect(lead).toContain("plans, reports, notes and peer messages")
      expect(lead).toContain("Only your conversation with the user follows the user's language.")
      expect(lead).toContain("Translating an artifact for the user never changes it")
      expect(lead).toContain("the stored English artifact and its approval fingerprint stay exactly as they were")

      const member = yield* guidance(worker(ref(opencode, ids.free)))
      expect(member).toContain("Write every artifact behind the coordinator in English")
      expect(member).toContain("plans, reports, notes and peer messages")
      expect(member).toContain("Only the coordinator's conversation with the user follows the user's language.")
    }),
  )
})
