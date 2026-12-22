import { describe, expect } from "bun:test"
import { OpenCode, type SessionMessageInfo } from "@opencode/client"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { KeyedMutex } from "@opencode/core/effect/keyed-mutex"
import { Flag } from "@opencode/core/flag"
import { HerdrWorkflowEngine } from "@opencode/core/herdr/workflow"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { Session } from "@opencode/core/session"
import { HerdrSession } from "@opencode/core/session/herdr"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import type { Herdr } from "@opencode/schema/herdr"
import { HerdrWorkflow } from "@opencode/schema/herdr-workflow"
import { Money } from "@opencode/schema/money"
import { AbsolutePath } from "@opencode/schema/schema"
import { SessionMessage } from "@opencode/schema/session-message"
import { Context, DateTime, Deferred, Effect, Fiber, Layer } from "effect"
import { LanguageModel } from "../../ai/src/effect"
import { OpenAIChat } from "../../ai/src/protocols/openai-chat"
import { TestLLM } from "../../ai/src/testing"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"
import { makeHerdr } from "../src/handlers/herdr"

// A native implementer and tester, and a reviewer on a custom CLI. `satisfies` keeps the inferred mutable arrays, so the
// metadata stays a JSON value for the generated client.
const team = {
  workers: [
    { id: "implementer", engine: "opencode", name: "Builder" },
    { id: "tester", engine: "opencode", name: "Checker" },
    { id: "reviewer", engine: "custom", name: "Critic" },
  ],
} satisfies Herdr.Profile
const settings = { programming: team }
const coordinatorMetadata = { herdr: { settings, mode: "programming" } }
// The route tests' implementer at the first activation and epoch.
const implementerMetadata = { herdr: { settings, mode: "programming", worker: "implementer" } }
const workerMetadata = (worker: string, extra: { activation?: string; epoch?: number } = {}) => ({
  herdr: { settings, mode: "programming", worker, ...extra },
})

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

const worker = (coordinator: Session.Info, id: Herdr.Worker, extra: { activation?: string; epoch?: number } = {}) =>
  info({
    id: HerdrSession.workerID(coordinator.id, id, extra.activation, extra.epoch),
    metadata: workerMetadata(id, extra),
    parentID: coordinator.id,
  })

const messageID = (id: string) => SessionMessage.ID.make(`msg_${id}`)

// In-memory Session, Job and KV services. The inbox keeps each first admission, and `deliver` moves a pending
// item into the projected messages the way a worker's step boundary does. SessionInbox only provides the per-Session
// lock the handler serializes replies on.
function fixture(sessionList: Session.Info[], options: { active?: Session.ID[] } = {}) {
  const sessions = new Map(sessionList.map((item) => [item.id, item]))
  const values = new Map<string, KV.Value>()
  const pending = new Map<SessionMessage.ID, SessionInbox.Synthetic>()
  const delivered = new Map<SessionMessage.ID, { sessionID: Session.ID; message: SessionMessage.Info }>()
  const synthetic: Parameters<Session.Interface["synthetic"]>[0][] = []
  const started: Job.StartInput[] = []
  const locks = KeyedMutex.makeUnsafe<Session.ID>()
  const kv = KV.Service.of({
    get: (key) => Effect.sync(() => structuredClone(values.get(key))),
    set: (key, value) => Effect.sync(() => void values.set(key, structuredClone(value))),
    remove: () => Effect.die("unused KV.remove"),
    scan: () => Effect.die("unused KV.scan"),
  })
  const layer = Layer.mergeAll(
    Layer.succeed(KV.Service, kv),
    Layer.mock(Session.Service, {
      get: (sessionID) => {
        const session = sessions.get(sessionID)
        return session ? Effect.succeed(session) : Effect.fail(new Session.NotFoundError({ sessionID }))
      },
      active: Effect.sync(() => new Set(options.active ?? [])),
      message: (input) =>
        Effect.sync(() => {
          const stored = delivered.get(input.messageID)
          return stored?.sessionID === input.sessionID ? stored.message : undefined
        }),
      inbox: (sessionID) => Effect.sync(() => [...pending.values()].filter((item) => item.sessionID === sessionID)),
      synthetic: (input) =>
        Effect.sync(() => {
          synthetic.push(input)
          const id = input.id ?? messageID("generated")
          const existing = pending.get(id)
          if (existing) return existing
          const admitted = SessionInbox.Synthetic.make({
            id,
            sessionID: input.sessionID,
            time: { created: DateTime.makeUnsafe(0) },
            delivery: input.delivery ?? "steer",
            type: "synthetic",
            payload: SessionInbox.SyntheticPayload.make({
              text: input.text,
              description: input.description,
              metadata: input.metadata,
            }),
          })
          pending.set(id, admitted)
          return admitted
        }),
      revert: {
        stage: () => Effect.die("unused Session.revert.stage"),
        clear: () => Effect.die("unused Session.revert.clear"),
        commit: () => Effect.die("unused Session.revert.commit"),
      },
    }),
    Layer.mock(Job.Service, {
      get: () => Effect.succeed(undefined),
      start: (input) =>
        Effect.sync(() => {
          started.push(input)
          return { id: input.id, type: input.type, status: "running" as const, started_at: 0 }
        }),
      isCancelled: () => Effect.succeed(false),
    }),
    Layer.mock(SessionInbox.Service, {
      serialized: (sessionID, effect) => locks.withLock(sessionID)(effect),
    }),
  )
  return {
    synthetic,
    started,
    pending,
    seed: (coordinatorID: Session.ID, state: HerdrWorkflow.State) => HerdrWorkflowEngine.save(kv, coordinatorID, state),
    seedMessage: (sessionID: Session.ID, message: SessionMessage.Info) =>
      Effect.sync(() => void delivered.set(message.id, { sessionID, message })),
    deliver: (id: SessionMessage.ID) =>
      Effect.sync(() => {
        const item = pending.get(id)
        if (!item) throw new Error(`No pending synthetic item ${id}`)
        pending.delete(id)
        delivered.set(id, {
          sessionID: item.sessionID,
          message: {
            id,
            type: "synthetic",
            text: item.payload.text,
            description: item.payload.description,
            metadata: item.payload.metadata,
            time: item.time,
          },
        })
      }),
    herdr: makeHerdr.pipe(Effect.provide(layer)),
  }
}

const workflowAtEpoch = (epoch: number): HerdrWorkflow.State => {
  const result = HerdrWorkflowEngine.submitPlan(undefined, [
    {
      id: HerdrWorkflow.PackageID.make("1.1.1.1"),
      title: "Package 1.1.1.1",
      status: "todo",
      retries: 0,
      dependsOn: [],
      objective: "Implement the feature cleanly",
      steps: "1. Edit file",
      tools: "bun test",
      files: ["src/index.ts"],
      acceptance: "All unit tests pass",
      acceptanceCommand: "echo ok",
      constraints: "No unrelated edits",
    },
  ])
  if (!result.ok) throw new Error(result.error)
  return { ...result.state, workerEpoch: epoch }
}

describe("Herdr worker message handler", () => {
  it.live("wakes an idle native worker under its coordinator with user-reply metadata", () =>
    Effect.gen(function* () {
      const coordinator = info({ id: "ses_reply_coordinator", metadata: coordinatorMetadata })
      const implementer = worker(coordinator, "implementer")
      const test = fixture([coordinator, implementer])
      const herdr = yield* test.herdr

      const result = yield* herdr.workerMessage({
        sessionID: coordinator.id,
        worker: "implementer",
        childSessionID: implementer.id,
        messageID: messageID("reply_wake"),
        text: "Use the existing parser.",
      })

      expect(result).toEqual({ delivered: true, duplicate: false, childSessionID: implementer.id })
      // Peer and coordinator messages carry `{ from, to, sessionID }`; a user reply names its origin and coordinator.
      expect(test.synthetic).toEqual([
        {
          id: messageID("reply_wake"),
          sessionID: implementer.id,
          text: "Use the existing parser.",
          description: "User reply to Herdr worker",
          metadata: {
            herdr: {
              from: "user",
              to: "implementer",
              origin: "user-reply",
              coordinatorSessionID: coordinator.id,
            },
          },
          // An idle worker is admitted without a wake; its subagent job resumes it.
          resume: false,
        },
      ])
      expect(test.started).toHaveLength(1)
      expect(test.started[0]).toMatchObject({
        id: implementer.id,
        type: "subagent",
        title: "Herdr Builder",
        background: true,
        recovery: {
          kind: "subagent",
          parentSessionID: coordinator.id,
          childSessionID: implementer.id,
          agent: "implementer",
          description: "Herdr Builder",
        },
      })
    }),
  )

  it.live("steers a running worker and joins its subagent job", () =>
    Effect.gen(function* () {
      const coordinator = info({ id: "ses_reply_running", metadata: coordinatorMetadata })
      const tester = worker(coordinator, "tester")
      const test = fixture([coordinator, tester], { active: [tester.id] })
      const herdr = yield* test.herdr

      const result = yield* herdr.workerMessage({
        sessionID: coordinator.id,
        worker: "tester",
        childSessionID: tester.id,
        messageID: messageID("reply_running"),
        text: "Also cover the empty input.",
      })

      expect(result).toEqual({ delivered: true, duplicate: false, childSessionID: tester.id })
      expect(test.synthetic.map((input) => input.resume)).toEqual([true])
      expect(test.started.map((input) => input.recovery)).toEqual([
        {
          kind: "subagent",
          parentSessionID: coordinator.id,
          childSessionID: tester.id,
          agent: "tester",
          description: "Herdr Checker",
        },
      ])
    }),
  )

  it.live("returns a delivered reply as a duplicate without starting empty work", () =>
    Effect.gen(function* () {
      const coordinator = info({ id: "ses_reply_delivered", metadata: coordinatorMetadata })
      const implementer = worker(coordinator, "implementer")
      const test = fixture([coordinator, implementer])
      const herdr = yield* test.herdr
      const input = {
        sessionID: coordinator.id,
        worker: "implementer",
        childSessionID: implementer.id,
        messageID: messageID("reply_done"),
        text: "Ship it.",
      }

      expect(yield* herdr.workerMessage(input)).toEqual({
        delivered: true,
        duplicate: false,
        childSessionID: implementer.id,
      })
      // The worker received the reply and its job completed.
      yield* test.deliver(input.messageID)

      expect(yield* herdr.workerMessage(input)).toEqual({
        delivered: true,
        duplicate: true,
        childSessionID: implementer.id,
      })
      expect(test.synthetic).toHaveLength(1)
      expect(test.started).toHaveLength(1)
    }),
  )

  it.live("replays a still-pending reply and reattaches the job without losing it", () =>
    Effect.gen(function* () {
      const coordinator = info({ id: "ses_reply_pending", metadata: coordinatorMetadata })
      const implementer = worker(coordinator, "implementer")
      const test = fixture([coordinator, implementer])
      const herdr = yield* test.herdr
      const input = {
        sessionID: coordinator.id,
        worker: "implementer",
        childSessionID: implementer.id,
        messageID: messageID("reply_pending"),
        text: "First wording.",
      }

      expect((yield* herdr.workerMessage(input)).duplicate).toBe(false)
      // The handoff was interrupted before the worker took the item: it is still pending.
      const replay = yield* herdr.workerMessage({ ...input, text: "Retried wording." })

      expect(replay).toEqual({ delivered: true, duplicate: true, childSessionID: implementer.id })
      expect(test.synthetic.map((item) => item.id)).toEqual([input.messageID, input.messageID])
      expect(test.started.map((item) => item.recovery?.kind === "subagent" && item.recovery.childSessionID)).toEqual([
        implementer.id,
        implementer.id,
      ])
      expect(test.pending.get(input.messageID)?.payload.text).toBe("First wording.")
    }),
  )

  it.live("rejects a message ID already delivered as another kind of message", () =>
    Effect.gen(function* () {
      const coordinator = info({ id: "ses_reply_cross_type", metadata: coordinatorMetadata })
      const implementer = worker(coordinator, "implementer")
      const test = fixture([coordinator, implementer])
      const herdr = yield* test.herdr
      yield* test.seedMessage(implementer.id, {
        id: messageID("reply_user"),
        type: "user",
        text: "A prompt",
        time: { created: DateTime.makeUnsafe(0) },
      })

      const error = yield* herdr
        .workerMessage({
          sessionID: coordinator.id,
          worker: "implementer",
          childSessionID: implementer.id,
          messageID: messageID("reply_user"),
          text: "A reply",
        })
        .pipe(Effect.flip)

      expect(error._tag).toBe("ConflictError")
      expect(test.synthetic).toEqual([])
      expect(test.started).toEqual([])
    }),
  )

  it.live("rejects stale, unstarted, wrong-coordinator and CLI targets without admitting anything", () =>
    Effect.gen(function* () {
      const activation = "6f1c1f2e-8d5b-4d43-9a39-0a3c1f0d6b11"
      const coordinator = info({
        id: "ses_reply_targets",
        metadata: { herdr: { ...coordinatorMetadata.herdr, activation } },
      })
      const other = info({ id: "ses_reply_other", metadata: coordinatorMetadata })
      // The worker of an earlier package epoch, and its live replacement for the same role.
      const stale = worker(coordinator, "implementer", { activation, epoch: 1 })
      const live = worker(coordinator, "implementer", { activation, epoch: 2 })
      // A worker of an earlier team activation at the current epoch.
      const previousActivation = worker(coordinator, "implementer", {
        activation: "0b5d7a52-3c51-4f7e-8f0e-2f4f8b1c9a77",
        epoch: 2,
      })
      const otherWorker = worker(other, "implementer")
      const test = fixture([coordinator, other, stale, live, previousActivation, otherWorker])
      const herdr = yield* test.herdr
      yield* test.seed(coordinator.id, workflowAtEpoch(2))

      const reject = (input: { sessionID: Session.ID; worker: string; childSessionID: Session.ID }) =>
        herdr.workerMessage({ ...input, messageID: messageID("reply_rejected"), text: "Hello" }).pipe(
          Effect.flip,
          Effect.map((error) => error._tag),
        )

      expect(yield* reject({ sessionID: coordinator.id, worker: "implementer", childSessionID: stale.id })).toBe(
        "InvalidRequestError",
      )
      expect(
        yield* reject({ sessionID: coordinator.id, worker: "implementer", childSessionID: previousActivation.id }),
      ).toBe("InvalidRequestError")
      // Unstarted: the tester has no session at the current epoch.
      expect(
        yield* reject({
          sessionID: coordinator.id,
          worker: "tester",
          childSessionID: HerdrSession.workerID(coordinator.id, "tester", activation, 2),
        }),
      ).toBe("InvalidRequestError")
      // Wrong coordinator, in both directions.
      expect(yield* reject({ sessionID: other.id, worker: "implementer", childSessionID: live.id })).toBe(
        "InvalidRequestError",
      )
      expect(yield* reject({ sessionID: coordinator.id, worker: "implementer", childSessionID: otherWorker.id })).toBe(
        "InvalidRequestError",
      )
      // A worker on a custom CLI has no conversation to reply to.
      expect(
        yield* reject({
          sessionID: coordinator.id,
          worker: "reviewer",
          childSessionID: HerdrSession.workerID(coordinator.id, "reviewer", activation, 2),
        }),
      ).toBe("InvalidRequestError")
      // A worker session is not a coordinator.
      expect(yield* reject({ sessionID: live.id, worker: "implementer", childSessionID: live.id })).toBe(
        "InvalidRequestError",
      )
      expect(
        yield* reject({
          sessionID: Session.ID.make("ses_reply_missing"),
          worker: "implementer",
          childSessionID: live.id,
        }),
      ).toBe("SessionNotFoundError")
      expect(test.synthetic).toEqual([])
      expect(test.started).toEqual([])

      // The live replacement for the same role is accepted.
      const accepted = yield* herdr.workerMessage({
        sessionID: coordinator.id,
        worker: "implementer",
        childSessionID: live.id,
        messageID: messageID("reply_live"),
        text: "Continue.",
      })
      expect(accepted).toEqual({ delivered: true, duplicate: false, childSessionID: live.id })
      expect(test.started.map((item) => item.id)).toEqual([live.id])
    }),
  )
})

// Through the production router: payload validation, the real SessionInbox and error mapping. These requests never
// start a worker job; the worker run below does.
describe("Herdr worker message route", () => {
  const setup = Effect.gen(function* () {
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: ":memory:" },
      config: { project: false },
      models: { fetch: false },
      fs: { filewatcher: false },
    }).pipe(Effect.provideService(Flag.Overrides, "herdr"))
    const api = OpenCode.make({
      baseUrl: "http://opencode.local",
      fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
        preconnect: fetch.preconnect,
      }),
    })
    const send = (body: object) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request("http://opencode.local/api/experimental/herdr/worker/message", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        )
        return { status: response.status, body: await response.json() }
      })
    return { api, send }
  })

  it.live("returns delivered replies as duplicates and keeps inbox conflicts", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const coordinatorID = Session.ID.make("ses_reply_route_coordinator")
      const childID = HerdrSession.workerID(coordinatorID, "implementer")
      const delivered: SessionMessageInfo[] = [
        { id: "msg_route_done", type: "synthetic", text: "Earlier reply", time: { created: 100 } },
        { id: "msg_route_user", type: "user", text: "A prompt", time: { created: 200 } },
      ]
      yield* Effect.promise(async () => {
        const coordinator = await fixture.api.session.create({ id: coordinatorID, metadata: coordinatorMetadata })
        await fixture.api.experimental.session.import({
          info: { ...coordinator, id: childID, parentID: coordinatorID, metadata: implementerMetadata },
          messages: delivered,
        })
        // A user prompt still waiting in the worker's inbox.
        await fixture.api.session.prompt({ sessionID: childID, id: "msg_route_queued", text: "Queued", resume: false })
      })
      const base = { sessionID: coordinatorID, worker: "implementer", childSessionID: childID, text: "A reply" }

      const duplicate = yield* Effect.promise(() =>
        fixture.api.experimental.herdr.workerMessage({ ...base, messageID: "msg_route_done" }),
      )
      expect(duplicate).toEqual({ delivered: true, duplicate: true, childSessionID: childID })

      const deliveredUser = yield* fixture.send({ ...base, messageID: "msg_route_user" })
      expect(deliveredUser.status).toBe(409)
      expect(deliveredUser.body).toMatchObject({ _tag: "ConflictError", resource: "msg_route_user" })
      const pendingUser = yield* fixture.send({ ...base, messageID: "msg_route_queued" })
      expect(pendingUser.status).toBe(409)
      expect(pendingUser.body).toMatchObject({ _tag: "ConflictError", resource: "msg_route_queued" })

      // The worker's history and inbox are unchanged.
      const state = yield* Effect.promise(async () => ({
        messages: (await fixture.api.message.list({ sessionID: childID })).data.map((message) => message.id),
        inbox: (await fixture.api.session.inbox.list({ sessionID: childID })).map((item) => [item.id, item.type]),
      }))
      expect(state.messages.toSorted()).toEqual(["msg_route_done", "msg_route_user"])
      expect(state.inbox).toEqual([["msg_route_queued", "user"]])
    }),
  )

  it.live("rejects invalid payloads, stale children, wrong coordinators and CLI workers", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const coordinatorID = Session.ID.make("ses_reply_route_targets")
      const otherID = Session.ID.make("ses_reply_route_other")
      const childID = HerdrSession.workerID(coordinatorID, "implementer")
      yield* Effect.promise(async () => {
        await fixture.api.session.create({ id: coordinatorID, metadata: coordinatorMetadata })
        await fixture.api.session.create({ id: otherID, metadata: coordinatorMetadata })
        await fixture.api.session.create({
          id: childID,
          parentID: coordinatorID,
          metadata: implementerMetadata,
        })
      })
      const base = {
        sessionID: coordinatorID,
        worker: "implementer",
        childSessionID: childID,
        messageID: "msg_route_reply",
        text: "A reply",
      }
      const status = (body: object) => fixture.send(body).pipe(Effect.map((response) => response.status))

      expect(yield* status({ ...base, messageID: "reply" })).toBe(400)
      expect(yield* status({ ...base, text: "" })).toBe(400)
      expect(yield* status({ ...base, text: " padded " })).toBe(400)
      expect(yield* status({ ...base, text: "x".repeat(8001) })).toBe(400)
      expect(
        yield* status({ ...base, childSessionID: HerdrSession.workerID(coordinatorID, "implementer", undefined, 1) }),
      ).toBe(400)
      expect(yield* status({ ...base, sessionID: otherID })).toBe(400)
      expect(
        yield* status({
          ...base,
          worker: "reviewer",
          childSessionID: HerdrSession.workerID(coordinatorID, "reviewer"),
        }),
      ).toBe(400)
      expect(yield* status({ ...base, sessionID: "ses_reply_route_missing" })).toBe(404)
      const inbox = yield* Effect.promise(() => fixture.api.session.inbox.list({ sessionID: childID }))
      expect(inbox).toEqual([])
    }),
  )

  // A coordinator and its native implementer on the production router, with the real SessionInbox, Job service and
  // subagent report, and a deterministic model.
  const workerServer = Effect.fn(function* (name: string) {
    const tmp = yield* tmpdirScoped("opencode-herdr-reply-run-")
    const model = SessionRunnerModel.resolved(
      LanguageModel.make({ id: "reply-model", provider: "test", route: OpenAIChat.route }),
      {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        cost: [],
        limit: { context: 100_000, output: 1_000 },
      },
    )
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
          LayerNodePlatform.aiClient.replace(
            TestLLM.testLayer({ fallback: TestLLM.text("Worker result from the deterministic model", "reply-text") }),
          ),
          SessionRunnerModel.node.replace(
            Layer.succeed(SessionRunnerModel.Service, {
              select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
              resolve: () => Effect.succeed(model),
            }),
          ),
        ],
      },
    ).pipe(Effect.provideService(Flag.Overrides, "herdr"))
    const api = OpenCode.make({
      baseUrl: "http://opencode.local",
      fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
        preconnect: fetch.preconnect,
      }),
    })
    const coordinatorID = Session.ID.make(`ses_reply_run_${name}`)
    const childID = HerdrSession.workerID(coordinatorID, "implementer")
    yield* Effect.promise(async () => {
      await api.session.create({
        id: coordinatorID,
        agent: "build",
        model: { id: "reply-model", providerID: "test" },
        metadata: coordinatorMetadata,
        location: { directory: tmp.path },
      })
      await api.session.create({
        id: childID,
        parentID: coordinatorID,
        agent: "general",
        model: { id: "reply-model", providerID: "test" },
        metadata: implementerMetadata,
      })
    })
    return {
      api,
      sessions: Context.get(context, Session.Service),
      jobs: Context.get(context, Job.Service),
      inboxes: Context.get(context, SessionInbox.Service),
      coordinatorID,
      childID,
      replyMetadata: { from: "user", to: "implementer", origin: "user-reply", coordinatorSessionID: coordinatorID },
    }
  })

  // Counts the subagent job starts of one child on the server's Job service until the current Scope closes.
  // `onStart` runs at each counted start, before the job starts.
  const countStarts = Effect.fn(function* (
    jobs: Job.Interface,
    childID: Session.ID,
    onStart: (count: number) => Effect.Effect<void> = () => Effect.void,
  ) {
    const start = jobs.start
    const starts = { count: 0 }
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        Object.assign(jobs, {
          start: (input: Job.StartInput) =>
            Effect.gen(function* () {
              if (input.id === childID) {
                starts.count++
                yield* onStart(starts.count)
              }
              return yield* start(input)
            }),
        }),
      ),
      () => Effect.sync(() => Object.assign(jobs, { start })),
    )
    return starts
  })

  // A real worker run: the production router, SessionInbox, Job service and subagent report, with a deterministic model.
  const runWorker = Effect.fn(function* (pending: boolean) {
    const { api, sessions, jobs, coordinatorID, childID, replyMetadata } = yield* workerServer(
      pending ? "pending" : "idle",
    )
    const replyID = messageID(pending ? "reply_run_pending" : "reply_run_idle")
    const starts = yield* countStarts(jobs, childID)
    // An earlier handoff admitted the reply but was interrupted before the worker's job started.
    if (pending)
      yield* sessions.synthetic({
        id: replyID,
        sessionID: childID,
        text: "Original wording",
        description: "User reply to Herdr worker",
        metadata: { herdr: replyMetadata },
        resume: false,
      })
    expect(yield* jobs.get(childID)).toBeUndefined()
    const input = {
      sessionID: coordinatorID,
      worker: "implementer",
      childSessionID: childID,
      messageID: replyID,
      text: "Route wording",
    }

    expect(yield* Effect.promise(() => api.experimental.herdr.workerMessage(input))).toEqual({
      delivered: true,
      duplicate: pending,
      childSessionID: childID,
    })
    yield* sessions.wait(childID)
    yield* sessions.wait(coordinatorID)
    // One job delivered the reply: a fresh start for an idle worker, a reattach for a pending one.
    expect(starts.count).toBe(1)

    // The worker took the reply exactly once, with the first admission's wording, and answered.
    const worked = yield* sessions.context(childID)
    const replies = worked.filter((message) => message.id === replyID)
    expect(replies).toHaveLength(1)
    expect(replies[0]).toMatchObject({
      type: "synthetic",
      text: pending ? "Original wording" : "Route wording",
      metadata: { herdr: replyMetadata },
    })
    expect(worked.some((message) => message.type === "assistant")).toBe(true)
    // The coordinator received one completed result from this worker.
    const results = (yield* sessions.context(coordinatorID)).filter(
      (message) => message.type === "synthetic" && message.metadata?.childID === childID,
    )
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ metadata: { state: "completed" } })
    expect(results[0]?.type === "synthetic" && results[0].text).toContain("Worker result from the deterministic model")
    expect(yield* jobs.get(childID)).toBeUndefined()

    // Replaying the delivered reply starts no further work: no job, no new worker turn, no second result.
    expect(yield* Effect.promise(() => api.experimental.herdr.workerMessage(input))).toEqual({
      delivered: true,
      duplicate: true,
      childSessionID: childID,
    })
    expect(yield* jobs.get(childID)).toBeUndefined()
    expect(starts.count).toBe(1)
    yield* sessions.wait(childID)
    expect(yield* sessions.context(childID)).toEqual(worked)
    expect(
      (yield* sessions.context(coordinatorID)).filter(
        (message) => message.type === "synthetic" && message.metadata?.childID === childID,
      ),
    ).toEqual(results)
  })

  it.live("wakes an idle worker whose result reaches the coordinator, and replays without new work", () =>
    runWorker(false).pipe(Effect.scoped),
  )

  it.live("reattaches a pending reply without losing it, and replays without new work", () =>
    runWorker(true).pipe(Effect.scoped),
  )

  // F-1: a replay that passed the unlocked delivered check before the first reply was delivered and its job completed
  // must not start a second, empty worker run.
  it.live("classifies an overlapping replay under the inbox lock and starts no second run", () =>
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      const { api, sessions, jobs, inboxes, coordinatorID, childID, replyMetadata } = yield* workerServer("overlap")
      const replyID = messageID("reply_run_overlap")
      const input = { sessionID: coordinatorID, worker: "implementer", childSessionID: childID, messageID: replyID }
      const passedLookup = yield* Deferred.make<void>()
      const continueLookup = yield* Deferred.make<void>()
      const lockProbeEntered = yield* Deferred.make<void>()
      const lock: { probe?: Fiber.Fiber<boolean>; heldDuringStart?: boolean } = {}
      // The first job start for the child probes the child's inbox lock: the probe enters only once it is free.
      const starts = yield* countStarts(jobs, childID, (count) =>
        count === 1
          ? Effect.gen(function* () {
              lock.probe = yield* inboxes
                .serialized(childID, Deferred.succeed(lockProbeEntered, undefined))
                .pipe(Effect.forkIn(scope, { startImmediately: true }))
              lock.heldDuringStart = !(yield* Deferred.isDone(lockProbeEntered))
            })
          : Effect.void,
      )
      // Pauses the first request after its unlocked delivered check, which finds nothing yet.
      const message = sessions.message
      const paused = { done: false }
      Object.assign(sessions, {
        message: (lookup: Parameters<typeof message>[0]) =>
          message(lookup).pipe(
            Effect.tap((found) => {
              if (found || paused.done || lookup.sessionID !== childID || lookup.messageID !== replyID)
                return Effect.void
              paused.done = true
              return Deferred.succeed(passedLookup, undefined).pipe(Effect.andThen(Deferred.await(continueLookup)))
            }),
          ),
      })

      yield* Effect.gen(function* () {
        const requestA = yield* Effect.promise(() =>
          api.experimental.herdr.workerMessage({ ...input, text: "Overlapping wording" }),
        ).pipe(Effect.forkIn(scope))
        yield* Deferred.await(passedLookup)

        expect(yield* Effect.promise(() => api.experimental.herdr.workerMessage({ ...input, text: "Route wording" })))
          .toEqual({ delivered: true, duplicate: false, childSessionID: childID })
        expect(lock.probe).toBeDefined()
        if (lock.probe) yield* Fiber.join(lock.probe)
        expect(yield* Deferred.isDone(lockProbeEntered)).toBe(true)
        yield* sessions.wait(childID)
        yield* jobs.wait({ id: childID })
        yield* sessions.wait(coordinatorID)

        const childReplies = () =>
          sessions.context(childID).pipe(Effect.map((messages) => messages.filter((item) => item.id === replyID)))
        const coordinatorResults = () =>
          sessions
            .context(coordinatorID)
            .pipe(
              Effect.map((messages) =>
                messages.filter((item) => item.type === "synthetic" && item.metadata?.childID === childID),
              ),
            )
        const expectWinningReply = Effect.gen(function* () {
          const replies = yield* childReplies()
          expect(replies).toHaveLength(1)
          expect(replies[0]).toMatchObject({
            type: "synthetic",
            text: "Route wording",
            metadata: { herdr: replyMetadata },
          })
        })
        expect(starts.count).toBe(1)
        yield* expectWinningReply
        const results = yield* coordinatorResults()
        expect(results).toHaveLength(1)
        expect(results[0]).toMatchObject({ metadata: { state: "completed" } })
        expect(yield* jobs.get(childID)).toBeUndefined()

        // The paused replay resumes after delivery and job completion: it sees the delivered reply under the lock.
        yield* Deferred.succeed(continueLookup, undefined)
        expect(yield* Fiber.join(requestA)).toEqual({ delivered: true, duplicate: true, childSessionID: childID })
        yield* sessions.wait(childID)
        yield* jobs.wait({ id: childID })
        yield* sessions.wait(coordinatorID)

        expect(starts.count).toBe(1)
        yield* expectWinningReply
        expect(yield* coordinatorResults()).toEqual(results)
        expect(yield* jobs.get(childID)).toBeUndefined()
        // The route held the shared SessionInbox lock of the child across its job start.
        expect(lock.heldDuringStart).toBe(true)
      }).pipe(
        Effect.ensuring(
          Deferred.succeed(continueLookup, undefined).pipe(
            Effect.andThen(Effect.sync(() => Object.assign(sessions, { message }))),
          ),
        ),
      )
    }).pipe(Effect.scoped),
  )
})
