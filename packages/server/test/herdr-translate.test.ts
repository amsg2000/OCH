import { describe, expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { Agent } from "@opencode/core/agent"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Flag } from "@opencode/core/flag"
import { HerdrWorkflowEngine } from "@opencode/core/herdr/workflow"
import { Instance } from "@opencode/core/instance/service"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { HerdrSession } from "@opencode/core/session/herdr"
import { InvalidRequestError, ServiceUnavailableError, SessionNotFoundError } from "@opencode/protocol/errors"
import type { ArtifactRef } from "@opencode/protocol/groups/herdr"
import type { Herdr } from "@opencode/schema/herdr"
import { HerdrWorkflow } from "@opencode/schema/herdr-workflow"
import { Money } from "@opencode/schema/money"
import { AbsolutePath } from "@opencode/schema/schema"
import { SessionMessage } from "@opencode/schema/session-message"
import { Global } from "@opencode/util/global"
import { Context, DateTime, Effect, Layer, Stream } from "effect"
import { readdir } from "node:fs/promises"
import { AIError, AssistantMessage, Message, QuotaExceededError, Usage, type LLMRequest } from "../../ai/src/effect"
import { TestAI } from "../../ai/src/testing"
import { tempGlobalLayer } from "../../core/test/fixture/global"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"
import { makeHerdr } from "../src/handlers/herdr"

const usd = Money.USDPerMillionTokens.make
const tier = (input: number, output: number): Model.Info["cost"][number] => ({
  input: usd(input),
  output: usd(output),
  cache: { read: usd(0), write: usd(0) },
})
const opencode = Provider.ID.opencode
const go = Provider.ID.make("opencode-go")
const foreign = Provider.ID.make("foreign")
const ref = (providerID: Provider.ID, id: string) => Model.Ref.make({ providerID, id: Model.ID.make(id) })
const model = (providerID: Provider.ID, id: string, cost: Model.Info["cost"]): Model.Info => ({
  ...Model.Info.default(providerID, Model.ID.make(id)),
  cost: [...cost],
})

const freeA = ref(opencode, "zen-free-a")
const freeB = ref(opencode, "zen-free-b")
const goFree = ref(go, "go-free")
const paid = ref(opencode, "zen-paid")
const foreignPaid = ref(foreign, "foreign-paid")
// Listed out of order: the first free OpenCode model by provider and ID is opencode/zen-free-a.
const catalog = [
  model(foreign, "foreign-free", [tier(0, 0)]),
  model(foreign, "foreign-paid", [tier(3, 15)]),
  model(opencode, "zen-paid", [tier(3, 15)]),
  model(go, "go-free", [tier(0, 0)]),
  model(opencode, "zen-free-b", [tier(0, 0)]),
  model(opencode, "zen-unpriced", []),
  model(opencode, "zen-free-a", [tier(0, 0)]),
  model(opencode, "zen-output", [tier(0, 2)]),
]
// Nothing free from OpenCode: paid, unpriced, partly paid, or free from another provider.
const noFree = catalog.filter((item) => !(Model.isOpenCodeProvider(item.providerID) && Model.isFree(item)))

// The document follows this line in every translation prompt.
const documentStart = "The document:\n\n"

const team = { workers: [{ id: "implementer", engine: "opencode" }] } satisfies Herdr.Profile
const peers = ["implementer", "reviewer"]

const pkg = (id: string): HerdrWorkflow.WorkPackage => ({
  id: HerdrWorkflow.PackageID.make(id),
  title: `Package ${id}`,
  status: "todo",
  retries: 0,
  dependsOn: [],
  objective: "Implement the feature cleanly",
  steps: "1. Edit `src/index.ts`\n2. Run `bun test`",
  tools: "bun test",
  files: ["src/index.ts"],
  acceptance: "All unit tests pass",
  acceptanceCommand: "bun test",
  constraints: "No unrelated edits",
})

const closedRun: HerdrWorkflow.PackageRun = {
  packageID: HerdrWorkflow.PackageID.make("1.1.1.1"),
  executorReport: "Implemented the change in `src/index.ts`.",
  reviewerReport: "VERDICT: PASS",
  verdict: "PASS",
  findings: [],
  revisionHash: "a".repeat(64),
  closedAt: 1_700_000_000_000,
}
const activeRun: HerdrWorkflow.PackageRun = {
  packageID: HerdrWorkflow.PackageID.make("1.1.1.2"),
  executorReport: "Work in progress.",
  findings: [],
}

// An approved plan with a closed report, an open report and a note.
function stored() {
  const submitted = HerdrWorkflowEngine.submitPlan(undefined, [pkg("1.1.1.1"), pkg("1.1.1.2")])
  if (!submitted.ok) throw new Error(submitted.error)
  const agreed = peers.reduce((next, worker) => HerdrWorkflowEngine.recordAgreement(next, worker, 1), submitted.state)
  const approved = HerdrWorkflowEngine.approvePlan(agreed, peers)
  if (!approved.ok) throw new Error(approved.error)
  const noted = HerdrWorkflowEngine.saveNote(
    { ...approved.state, history: [closedRun], active: activeRun },
    { title: "Decision", content: "Keep `herdr.translate` read-only.", now: 1_800_000_000_000 },
  )
  if (!noted.ok) throw new Error(noted.error)
  return { state: noted.state, noteID: noted.note.id }
}

const info = (input: { id: string; metadata?: Session.Info["metadata"]; parentID?: Session.ID }) =>
  Session.Info.make({
    id: Session.ID.make(input.id),
    parentID: input.parentID,
    projectID: Project.ID.global,
    title: `Session ${input.id}`,
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
    location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
    metadata: input.metadata,
  })

const coordinator = (id: string, explicit?: { providerID: string; id: string }) =>
  info({
    id,
    metadata: {
      herdr: { mode: "programming", settings: { ...(explicit && { coordinator: explicit }), programming: team } },
    },
  })

const flagService = (enabled: boolean) => {
  const current = () => ({
    ...Flag.resolve({ entries: [], channel: "local" }),
    herdr: { enabled, source: "config" as const },
  })
  return Flag.Service.of({
    current,
    changes: () => Stream.never,
    all: Effect.sync(current),
    enabled: (key) => Effect.sync(() => current()[key].enabled),
  })
}

// In-memory Session and KV services, and a Location with the given flag and loaded models. Session implements only
// `get`, `create`, `generate` and `remove`: any prompt, synthetic message or other write to a session would die and fail the test.
function fixture(
  sessionList: Session.Info[],
  options: {
    herdr?: boolean
    models?: readonly Model.Info[]
    // What `experimental.model.resolve` dispatched the request to; defaults to the requested model.
    dispatch?: (requested: Model.Ref) => Model.Ref
    // Replaces the model's answer; undefined refuses the request as the gateway does at a usage limit.
    answer?: (requested: Model.Ref, markdown: string) => string | undefined
  } = {},
) {
  const sessions = new Map(sessionList.map((item) => [item.id, item]))
  const values = new Map<string, KV.Value>()
  const writes: string[] = []
  const generated: Parameters<Session.Interface["generate"]>[0][] = []
  const created: Parameters<Session.Interface["create"]>[0][] = []
  const removed: Session.ID[] = []
  const kv = KV.Service.of({
    get: (key) => Effect.sync(() => structuredClone(values.get(key))),
    set: (key, value) =>
      Effect.sync(() => {
        writes.push(key)
        values.set(key, structuredClone(value))
      }),
    remove: () => Effect.die("unused KV.remove"),
    scan: () => Effect.die("unused KV.scan"),
  })
  const location = Layer.mergeAll(
    Layer.succeed(Flag.Service, flagService(options.herdr ?? true)),
    Layer.mock(Model.Service, { available: () => Effect.sync(() => options.models ?? catalog) }),
  )
  const layer = Layer.mergeAll(
    Layer.succeed(KV.Service, kv),
    Layer.succeed(
      Instance.Service,
      // The Location supplies only the flag and the loaded models the handler reads.
      Instance.Service.of({ provide: () => Effect.provide(location as Layer.Layer<Instance.Services>) }),
    ),
    Layer.mock(Session.Service, {
      get: (sessionID) => {
        const session = sessions.get(sessionID)
        return session ? Effect.succeed(session) : Effect.fail(new Session.NotFoundError({ sessionID }))
      },
      create: (input) =>
        Effect.sync(() => {
          created.push(input)
          return info({ id: `ses_translator_${created.length}` })
        }),
      remove: (sessionID) => Effect.sync(() => void removed.push(sessionID)),
      generate: (input) =>
        Effect.suspend(() => {
          generated.push(input)
          const requested = input.model ?? paid
          const markdown = input.prompt.slice(input.prompt.indexOf(documentStart) + documentStart.length)
          const text = options.answer
            ? options.answer(requested, markdown)
            : `${input.prompt.includes('"Arabic"') ? "[ar]" : "[?]"}\n${markdown}`
          if (text === undefined)
            return Effect.fail(
              new AIError({ reason: new QuotaExceededError({ message: "Free usage limit reached." }) }),
            )
          return Effect.succeed({
            text,
            model: options.dispatch?.(requested) ?? requested,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            cost: Money.USD.zero,
          })
        }),
      active: Effect.sync(() => new Set<Session.ID>()),
      revert: {
        stage: () => Effect.die("unused Session.revert.stage"),
        clear: () => Effect.die("unused Session.revert.clear"),
        commit: () => Effect.die("unused Session.revert.commit"),
      },
    }),
  )
  return {
    kv,
    writes,
    generated,
    created,
    removed,
    seed: (coordinatorID: Session.ID, state: HerdrWorkflow.State) => HerdrWorkflowEngine.save(kv, coordinatorID, state),
    herdr: makeHerdr.pipe(Effect.provide(layer)),
  }
}

describe("Herdr artifact translation", () => {
  it.live("translates a plan, closed and active reports, and a note by stable ID in short-lived sessions", () =>
    Effect.gen(function* () {
      const session = coordinator("ses_translate_all")
      const test = fixture([session])
      const herdr = yield* test.herdr
      const { state, noteID } = stored()
      yield* test.seed(session.id, state)
      const artifacts = (yield* herdr.workflow(session.id)).artifacts
      const plan = artifacts.plan
      const closed = artifacts.reports.find((item) => item.id === "1.1.1.1#1")
      const active = artifacts.reports.find((item) => item.id === "1.1.1.2#active")
      const note = artifacts.notes.find((item) => item.id === noteID)
      if (!plan || !closed || !active || !note) throw new Error("Herdr artifacts missing")
      expect(active.active).toBe(true)
      expect(closed.active).toBe(false)
      const before = yield* HerdrWorkflowEngine.load(test.kv, session.id)
      test.writes.length = 0

      const cases: Array<[ArtifactRef, string]> = [
        [{ kind: "plan", contentHash: plan.contentHash }, plan.markdown],
        [{ kind: "report", reportID: closed.id, contentHash: closed.contentHash }, closed.markdown],
        [{ kind: "report", reportID: active.id, contentHash: active.contentHash }, active.markdown],
        [{ kind: "note", noteID, contentHash: note.contentHash }, note.markdown],
        // The content hash is optional.
        [{ kind: "note", noteID }, note.markdown],
      ]
      for (const [artifact, markdown] of cases) {
        const result = yield* herdr.translate({ sessionID: session.id, artifact, targetLanguage: "Arabic" })
        expect(result).toEqual({ translated: `[ar]\n${markdown}`, model: freeA })
      }

      expect(test.generated).toHaveLength(cases.length)
      for (const [index, input] of test.generated.entries()) {
        expect(input).toMatchObject({
          sessionID: `ses_translator_${index + 1}`,
          awaitPlugins: false,
          history: false,
          model: freeA,
          policy: "free-opencode",
        })
        expect(input.prompt.endsWith(`${documentStart}${cases[index]?.[1]}`)).toBe(true)
        expect(input.prompt).toContain('"Arabic"')
        expect(input.prompt).toContain("code identifiers, file paths, command syntax, package IDs")
        expect(input.prompt).toContain("Output only the translated document")
      }
      // Each request had a standalone session in the coordinator's folder, outside the team, and it is gone.
      for (const input of test.created) expect(input).toMatchObject({ location: session.location, metadata: {} })
      expect(test.created.map((input) => input.parentID)).toEqual(cases.map(() => undefined))
      expect(test.removed).toEqual(test.generated.map((input) => input.sessionID))

      // Nothing stored changed: no KV write, the same English artifacts, and the same approval fingerprint.
      expect(test.writes).toEqual([])
      const after = yield* HerdrWorkflowEngine.load(test.kv, session.id)
      expect(after).toEqual(before)
      expect(after?.fingerprint).toBe(state.fingerprint)
      expect(after?.approved).toEqual(state.approved)
      expect((yield* herdr.workflow(session.id)).artifacts).toEqual(artifacts)
    }),
  )

  it.live("returns the model generation reports as dispatched, not the requested one", () =>
    Effect.gen(function* () {
      const session = coordinator("ses_translate_dispatched")
      // Generation reports another free model of the same provider, as after `experimental.model.resolve`; the route
      // test below runs the real hook and resolver.
      const test = fixture([session], { dispatch: (requested) => (requested.id === freeA.id ? freeB : requested) })
      const herdr = yield* test.herdr
      yield* test.seed(session.id, stored().state)

      const result = yield* herdr.translate({
        sessionID: session.id,
        artifact: { kind: "plan" },
        targetLanguage: "Arabic",
      })
      expect(test.generated.map((input) => input.model)).toEqual([freeA])
      expect(result.model).toEqual(freeB)
    }),
  )

  it.live("rejects a stale content hash after same-ID edits without dispatching", () =>
    Effect.gen(function* () {
      const session = coordinator("ses_translate_stale")
      const test = fixture([session])
      const herdr = yield* test.herdr
      const { state, noteID } = stored()
      yield* test.seed(session.id, state)
      const read = (yield* herdr.workflow(session.id)).artifacts
      const planHash = read.plan?.contentHash
      const activeHash = read.reports.find((item) => item.id === "1.1.1.2#active")?.contentHash
      const noteHash = read.notes.find((item) => item.id === noteID)?.contentHash
      if (!planHash || !activeHash || !noteHash) throw new Error("Herdr artifacts missing")

      // A retry changes the plan's status and retries; the approval fingerprint stays the same.
      const retried = {
        ...state,
        packages: state.packages.map((item) =>
          item.id === "1.1.1.2" ? { ...item, status: "rework" as const, retries: 1 } : item,
        ),
      }
      // The open report's text changes; its package, and so its revision hash and ID, do not.
      const edited = { ...retried, active: { ...activeRun, executorReport: "Work in progress, now with tests." } }
      const renoted = HerdrWorkflowEngine.saveNote(edited, {
        id: noteID,
        title: "Decision",
        content: "Keep `herdr.translate` read-only and free.",
        now: 1_800_000_000_001,
      })
      if (!renoted.ok) throw new Error(renoted.error)
      yield* test.seed(session.id, renoted.state)
      const current = (yield* herdr.workflow(session.id)).artifacts
      expect(renoted.state.fingerprint).toBe(state.fingerprint)
      expect(current.reports.find((item) => item.id === "1.1.1.2#active")?.revisionHash).toBe(
        read.reports.find((item) => item.id === "1.1.1.2#active")?.revisionHash,
      )

      const stale: ArtifactRef[] = [
        { kind: "plan", contentHash: planHash },
        { kind: "report", reportID: "1.1.1.2#active", contentHash: activeHash },
        { kind: "note", noteID, contentHash: noteHash },
      ]
      for (const artifact of stale) {
        const error = yield* herdr
          .translate({ sessionID: session.id, artifact, targetLanguage: "Arabic" })
          .pipe(Effect.flip)
        expect(error).toBeInstanceOf(InvalidRequestError)
        expect(error.message).toContain("changed since it was read")
      }
      // Unknown IDs are rejected too.
      const unknown: ArtifactRef[] = [
        { kind: "report", reportID: "9.9.9.9#1" },
        { kind: "note", noteID: "note_missing" },
      ]
      for (const artifact of unknown) {
        const error = yield* herdr
          .translate({ sessionID: session.id, artifact, targetLanguage: "Arabic" })
          .pipe(Effect.flip)
        expect(error).toBeInstanceOf(InvalidRequestError)
      }
      expect(test.generated).toEqual([])

      // The current hash still translates, and writes nothing.
      const writes = test.writes.length
      const result = yield* herdr.translate({
        sessionID: session.id,
        artifact: { kind: "plan", contentHash: current.plan?.contentHash },
        targetLanguage: "Arabic",
      })
      expect(result.translated).toBe(`[ar]\n${current.plan?.markdown}`)
      expect(test.writes).toHaveLength(writes)
    }),
  )

  it.live("rejects non-Herdr, worker, and disabled-flag sessions with zero dispatch", () =>
    Effect.gen(function* () {
      const session = coordinator("ses_translate_member")
      const plain = info({ id: "ses_translate_plain" })
      const worker = info({
        id: HerdrSession.workerID(session.id, "implementer"),
        parentID: session.id,
        metadata: { herdr: { mode: "programming", settings: { programming: team }, worker: "implementer" } },
      })
      const enabled = fixture([session, plain, worker])
      const herdr = yield* enabled.herdr
      yield* enabled.seed(session.id, stored().state)
      yield* enabled.seed(plain.id, stored().state)
      const translate = (sessionID: Session.ID) =>
        herdr.translate({ sessionID, artifact: { kind: "plan" }, targetLanguage: "Arabic" }).pipe(Effect.flip)

      expect(yield* translate(plain.id)).toBeInstanceOf(InvalidRequestError)
      expect(yield* translate(worker.id)).toBeInstanceOf(InvalidRequestError)
      expect(yield* translate(Session.ID.make("ses_translate_missing"))).toBeInstanceOf(SessionNotFoundError)
      expect(enabled.generated).toEqual([])

      const disabled = fixture([session], { herdr: false })
      yield* disabled.seed(session.id, stored().state)
      const error = yield* (yield* disabled.herdr)
        .translate({ sessionID: session.id, artifact: { kind: "plan" }, targetLanguage: "Arabic" })
        .pipe(Effect.flip)
      expect(error).toBeInstanceOf(InvalidRequestError)
      expect(error.message).toContain("not enabled")
      expect(disabled.generated).toEqual([])
    }),
  )

  it.live("uses a free OpenCode model instead of an explicitly paid coordinator, and keeps a free one", () =>
    Effect.gen(function* () {
      const paidCoordinator = coordinator("ses_translate_paid", paid)
      const freeCoordinator = coordinator("ses_translate_free", goFree)
      const test = fixture([paidCoordinator, freeCoordinator])
      const herdr = yield* test.herdr
      yield* test.seed(paidCoordinator.id, stored().state)
      yield* test.seed(freeCoordinator.id, stored().state)

      const fromPaid = yield* herdr.translate({
        sessionID: paidCoordinator.id,
        artifact: { kind: "plan" },
        targetLanguage: "Arabic",
      })
      const fromFree = yield* herdr.translate({
        sessionID: freeCoordinator.id,
        artifact: { kind: "plan" },
        targetLanguage: "Arabic",
      })
      expect(fromPaid.model).toEqual(freeA)
      expect(fromFree.model).toEqual(goFree)
      expect(test.generated.map((input) => [input.model, input.policy])).toEqual([
        [freeA, "free-opencode"],
        [goFree, "free-opencode"],
      ])
    }),
  )

  it.live("moves to the next free model after a usage limit or an incomplete answer", () =>
    Effect.gen(function* () {
      const session = coordinator("ses_translate_fallback", goFree)
      const test = fixture([session], {
        answer: (requested, markdown) => {
          if (requested.id === goFree.id) return undefined
          return requested.id === freeA.id ? "I will translate this." : `[ar]\n${markdown}`
        },
      })
      const herdr = yield* test.herdr
      yield* test.seed(session.id, stored().state)

      const result = yield* herdr.translate({
        sessionID: session.id,
        artifact: { kind: "plan" },
        targetLanguage: "Arabic",
      })
      expect(result.model).toEqual(freeB)
      expect(result.translated.startsWith("[ar]\n")).toBe(true)
      expect(test.generated.map((input) => input.model)).toEqual([goFree, freeA, freeB])
      expect(test.removed).toEqual(test.generated.map((input) => input.sessionID))
    }),
  )

  it.live("says which free models failed, and why, when none can translate", () =>
    Effect.gen(function* () {
      const session = coordinator("ses_translate_limits")
      const test = fixture([session], { answer: () => undefined })
      const herdr = yield* test.herdr
      yield* test.seed(session.id, stored().state)

      const error = yield* herdr
        .translate({ sessionID: session.id, artifact: { kind: "plan" }, targetLanguage: "Arabic" })
        .pipe(Effect.flip)
      expect(error).toBeInstanceOf(ServiceUnavailableError)
      expect(error).toMatchObject({ service: "herdr free translation" })
      for (const item of [freeA, freeB, goFree]) expect(error.message).toContain(item.id)
      // The shared reason shows once.
      expect(error.message.split("Free usage limit reached.")).toHaveLength(2)
      expect(test.removed).toHaveLength(3)
    }),
  )

  it.live("asks only a chosen model, for the document alone", () =>
    Effect.gen(function* () {
      const session = coordinator("ses_translate_chosen")
      const test = fixture([session], { answer: (_, markdown) => `[ar]\n${markdown}` })
      const refusing = fixture([session], { answer: () => undefined })
      const herdr = yield* test.herdr
      const refused = yield* refusing.herdr
      yield* test.seed(session.id, stored().state)
      yield* refusing.seed(session.id, stored().state)
      const plan = (yield* herdr.workflow(session.id)).artifacts.plan
      if (!plan) throw new Error("Herdr plan missing")
      const input = { sessionID: session.id, artifact: { kind: "plan" as const }, targetLanguage: "Arabic" }

      expect((yield* herdr.translate({ ...input, model: foreignPaid })).model).toEqual(foreignPaid)
      expect(test.generated).toHaveLength(1)
      expect(test.generated[0]).toMatchObject({ model: foreignPaid, history: false, prompt: plan.markdown })
      expect(test.generated[0]?.policy).toBeUndefined()
      expect(test.generated[0]?.system).toContain('"Arabic"')

      // A failure never moves the document to another model.
      const error = yield* refused.translate({ ...input, model: foreignPaid }).pipe(Effect.flip)
      expect(error).toMatchObject({ _tag: "ServiceUnavailableError", service: "herdr translation" })
      expect(refusing.generated.map((item) => item.model)).toEqual([foreignPaid])
      expect(refusing.removed).toHaveLength(1)

      const missing = yield* herdr.translate({ ...input, model: ref(foreign, "gone") }).pipe(Effect.flip)
      expect(missing).toBeInstanceOf(InvalidRequestError)
      expect(test.generated).toHaveLength(1)
    }),
  )

  it.live("fails closed before any dispatch when no free OpenCode model is loaded", () =>
    Effect.gen(function* () {
      const session = coordinator("ses_translate_none", paid)
      const test = fixture([session], { models: noFree })
      const herdr = yield* test.herdr
      yield* test.seed(session.id, stored().state)

      const error = yield* herdr
        .translate({ sessionID: session.id, artifact: { kind: "plan" }, targetLanguage: "Arabic" })
        .pipe(Effect.flip)
      expect(error).toBeInstanceOf(InvalidRequestError)
      expect(error.message).toContain("No free OpenCode model")
      expect(test.generated).toEqual([])
    }),
  )
})

// Through the production router: payload validation, the coordinator's real Location and flag, and error mapping.
// None of these requests reaches a model.
describe("Herdr translate route", () => {
  const serve = Effect.fn(function* (flags: string) {
    const tmp = yield* tmpdirScoped("opencode-herdr-translate-")
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: ":memory:" },
      config: { directory: tmp.path, content: "{}", project: false },
      models: { fetch: false },
      fs: { filewatcher: false },
    }).pipe(Effect.provideService(Flag.Overrides, flags))
    const api = OpenCode.make({
      baseUrl: "http://opencode.local",
      fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
        preconnect: fetch.preconnect,
      }),
    })
    const send = (body: object) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request("http://opencode.local/api/experimental/herdr/workflow/translate", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        )
        return { status: response.status, body: await response.json() }
      })
    return { api, send, directory: tmp.path }
  })

  const metadata = { herdr: { mode: "programming", settings: { programming: team } } }

  it.live("validates payloads and rejects non-coordinators, unknown artifacts, and missing sessions", () =>
    Effect.gen(function* () {
      const fixture = yield* serve("herdr")
      const coordinatorID = Session.ID.make("ses_translate_route")
      const plainID = Session.ID.make("ses_translate_route_plain")
      const workerID = HerdrSession.workerID(coordinatorID, "implementer")
      yield* Effect.promise(async () => {
        await fixture.api.session.create({ id: coordinatorID, metadata, location: { directory: fixture.directory } })
        await fixture.api.session.create({ id: plainID, location: { directory: fixture.directory } })
        await fixture.api.session.create({
          id: workerID,
          parentID: coordinatorID,
          metadata: { herdr: { ...metadata.herdr, worker: "implementer" } },
        })
      })
      const base = { sessionID: coordinatorID, artifact: { kind: "plan" }, targetLanguage: "Arabic" }

      for (const body of [
        { ...base, targetLanguage: "" },
        { ...base, targetLanguage: " Arabic " },
        { ...base, targetLanguage: "x".repeat(65) },
        { ...base, artifact: { kind: "report", reportID: "" } },
        { ...base, artifact: { kind: "note" } },
        { ...base, artifact: { kind: "transcript" } },
      ])
        expect((yield* fixture.send(body)).status).toBe(400)

      // Herdr is enabled, but nothing is stored yet.
      for (const artifact of [{ kind: "plan" }, { kind: "note", noteID: "note_missing" }]) {
        const missing = yield* fixture.send({ ...base, artifact })
        expect(missing.status).toBe(400)
        expect(missing.body).toMatchObject({ _tag: "InvalidRequestError" })
      }
      for (const sessionID of [plainID, workerID]) {
        const rejected = yield* fixture.send({ ...base, sessionID })
        expect(rejected.status).toBe(400)
        expect(rejected.body).toMatchObject({ _tag: "InvalidRequestError" })
      }
      expect((yield* fixture.send({ ...base, sessionID: "ses_translate_route_missing" })).status).toBe(404)

      // Nothing was admitted to the coordinator.
      const messages = yield* Effect.promise(() => fixture.api.message.list({ sessionID: coordinatorID }))
      expect(messages.data).toEqual([])
    }).pipe(Effect.scoped),
  )

  it.live("rejects a Herdr coordinator while the herdr flag is disabled", () =>
    Effect.gen(function* () {
      const fixture = yield* serve("-herdr")
      const coordinatorID = Session.ID.make("ses_translate_route_disabled")
      yield* Effect.promise(() =>
        fixture.api.session.create({ id: coordinatorID, metadata, location: { directory: fixture.directory } }),
      )
      const rejected = yield* fixture.send({
        sessionID: coordinatorID,
        artifact: { kind: "plan" },
        targetLanguage: "Arabic",
      })
      expect(rejected.status).toBe(400)
      expect(rejected.body).toMatchObject({ _tag: "InvalidRequestError", message: "Herdr is not enabled." })
    }).pipe(Effect.scoped),
  )
  // The real router, generation, resolver and resolve hook, with a deterministic AI transport. Plugin activation never
  // completes, so the request passes only because it does not wait for it.
  it.live("translates over HTTP with the hook's free substitute and no stored workflow or message change", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("opencode-herdr-translate-run-")
      const requests: LLMRequest[] = []
      const { state } = stored()
      const translated = `[fr]\n${HerdrWorkflowEngine.renderPlanMarkdown(state)}`
      const transport = TestAI.layer({
        stream: () => Stream.die(new Error("unexpected stream")),
        generate: (request) =>
          Effect.sync(() => {
            requests.push(request)
            return {
              message: new AssistantMessage({ role: "assistant", content: [{ type: "text", text: translated }] }),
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
      const { handler, context } = yield* ServerFetch.makeWithContext(
        {
          app: { version: "test" },
          database: { path: ":memory:" },
          config: { directory: tmp.path, content: "{}", project: false },
          models: { fetch: false },
          fs: { filewatcher: false },
        },
        {
          overrides: [
            LayerNodePlatform.aiClient.replace(transport),
            PluginSupervisor.node.replace(Layer.empty),
            Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.never })),
            Global.node.replace(tempGlobalLayer),
          ],
        },
      ).pipe(Effect.provideService(Flag.Overrides, "herdr"))
      const api = OpenCode.make({
        baseUrl: "http://opencode.local",
        fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
          preconnect: fetch.preconnect,
        }),
      })
      const sessions = Context.get(context, Session.Service)
      const kv = Context.get(context, KV.Service)
      const instances = Context.get(context, Instance.Service)
      const preferred = ref(opencode, "route-free-a")
      const substitute = ref(opencode, "route-free-b")
      const routePaid = ref(opencode, "route-paid")
      const id = Session.ID.make("ses_translate_route_run")
      // An explicitly paid coordinator: translation must still pick a free model.
      yield* Effect.promise(() =>
        api.session.create({
          id,
          agent: "build",
          location: { directory: tmp.path },
          metadata: {
            herdr: {
              mode: "programming",
              settings: { coordinator: { providerID: "opencode", id: "route-paid" }, programming: team },
            },
          },
        }),
      )
      const session = yield* sessions.get(id)
      // The coordinator's Location loads two free OpenCode models and a paid one; the hook moves the first free
      // model, which selection picks, to the second.
      yield* Effect.gen(function* () {
        const providers = yield* Provider.Service
        yield* providers.transform((editor) => {
          editor.update(opencode, (provider) => {
            provider.package = "@opencode/ai/providers/openai"
            provider.activation = "enabled"
            provider.settings = { ...provider.settings, apiKey: "test" }
          })
          for (const item of [preferred, substitute, routePaid])
            editor.models.update(item.providerID, item.id, (candidate) => {
              candidate.cost = [item.id === routePaid.id ? tier(3, 15) : tier(0, 0)]
            })
        })
        const agents = yield* Agent.Service
        yield* agents.transform((editor) => editor.update(Agent.defaultID, () => {}))
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "experimental.model.resolve", (event) =>
          Effect.sync(() => {
            if (event.model.id === preferred.id) event.model = substitute
          }),
        )
      }).pipe(instances.provide(session))

      yield* HerdrWorkflowEngine.save(kv, id, state)
      // A queued message and a delivered one, which translation must neither see nor change.
      yield* sessions.synthetic({
        id: SessionMessage.ID.make("msg_translate_route_context"),
        sessionID: id,
        text: "Private coordinator context",
        resume: false,
      })
      const before = {
        inbox: yield* sessions.inbox(id),
        messages: yield* sessions.context(id),
        workflow: yield* HerdrWorkflowEngine.load(kv, id),
        files: yield* Effect.promise(() => readdir(tmp.path, { recursive: true })),
      }
      const workflow = yield* Effect.promise(() => api.experimental.herdr.workflow({ sessionID: id }))
      const plan = workflow.artifacts.plan
      if (!plan) throw new Error("Herdr plan missing")

      const result = yield* Effect.promise(() =>
        api.experimental.herdr.translate({
          sessionID: id,
          artifact: { kind: "plan", contentHash: plan.contentHash },
          targetLanguage: "French",
        }),
      )
      expect(result).toEqual({ translated, model: { providerID: "opencode", id: "route-free-b" } })
      expect(requests).toHaveLength(1)
      const request = requests[0]
      if (!request) throw new Error("No request dispatched")
      expect(String(request.model.id)).toBe("route-free-b")
      expect(request.tools).toEqual([])
      const prompt = request.messages.map((item) => Message.text(item)).join("\n")
      expect(prompt).toContain('"French"')
      expect(prompt.endsWith(`${documentStart}${plan.markdown}`)).toBe(true)
      expect(JSON.stringify([request.system, request.messages])).not.toContain("Private coordinator context")
      // Only the coordinator remains: the translator's session is gone.
      expect((yield* sessions.list()).data.map((item) => item.id)).toEqual([id])

      // Messages, inbox, the stored English workflow with its approval, and the project tree are unchanged.
      expect(yield* sessions.inbox(id)).toEqual(before.inbox)
      expect(yield* sessions.context(id)).toEqual(before.messages)
      const after = yield* HerdrWorkflowEngine.load(kv, id)
      expect(after).toEqual(before.workflow)
      expect(after?.approved).toEqual(state.approved)
      expect(after?.fingerprint).toBe(state.fingerprint)
      expect(yield* Effect.promise(() => readdir(tmp.path, { recursive: true }))).toEqual(before.files)
      expect((yield* Effect.promise(() => api.experimental.herdr.workflow({ sessionID: id }))).artifacts).toEqual(
        workflow.artifacts,
      )
    }).pipe(Effect.scoped),
  )
})
