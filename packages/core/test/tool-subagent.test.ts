import { describe, expect } from "bun:test"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Schema, Scope, Stream } from "effect"
import { AIError, InvalidRequestError, LanguageModel, StreamEvent } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/internal/protocols"
import { TestLLM } from "@opencode/ai/testing"
import path from "path"
import { chmod } from "node:fs/promises"
import { Money } from "@opencode/schema/money"
import { Herdr } from "@opencode/schema/herdr"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Agent } from "@opencode/core/agent"
import { Job } from "@opencode/core/job"
import { JobTable } from "@opencode/core/job/sql"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { HerdrSession } from "@opencode/core/session/herdr"
import { HerdrInstructions } from "@opencode/core/instructions/herdr"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Permission } from "@opencode/core/permission"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { HerdrTool } from "@opencode/core/tool/plugin/herdr"
import { Tool } from "@opencode/core/tool"
import { tmpdirScoped } from "./fixture/tmpdir"
import { withEnv } from "./fixture/env"
import { installFakeHc, statefulFakeHc, statefulFakeHcState } from "./fixture/fake-hc"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { testEffect } from "./lib/effect"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"

const childText = "child final response"
const childModel = Model.Ref.make({ id: Model.ID.make("child"), providerID: Provider.ID.make("test") })
const parentModel = Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") })
const overrideModel = Model.Ref.make({
  id: Model.ID.make("override"),
  providerID: Provider.ID.make("test"),
  variant: Model.VariantID.make("fast"),
})
const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

const outputSessionID = (value: unknown) =>
  Schema.decodeUnknownSync(Schema.Struct({ sessionID: Session.ID }))(value).sessionID

const executionNode = makeGlobalNode({
  service: SessionExecution.Service,
  layer: Layer.effect(
    SessionExecution.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const db = (yield* Database.Service).db
      // One completed answer per admitted prompt batch: a continuation adds a user prompt, so it
      // must produce a fresh answer instead of reusing the first turn's.
      const completedInbox = new Map<Session.ID, number>()
      const complete = Effect.fn("SubagentTest.complete")(function* (sessionID: Session.ID) {
        const admitted = (yield* SessionInbox.list(db, sessionID)).filter((item) => item.type === "user").length
        if (completedInbox.get(sessionID) === admitted) return
        if ((yield* store.get(sessionID))?.title?.includes("fail")) {
          yield* new SessionRunnerModel.ModelNotSelectedError({ sessionID })
          return
        }
        completedInbox.set(sessionID, admitted)
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID,
          assistantMessageID,
          agent: Agent.ID.make("reviewer"),
          model: childModel,
          started: 0,
        })
        yield* bus.publish(SessionEvent.Text.Started, {
          sessionID,
          assistantMessageID,
          ordinal: 0,
        })
        yield* bus.publish(SessionEvent.Text.Ended, {
          sessionID,
          assistantMessageID,
          ordinal: 0,
          text: childText,
        })
        yield* bus.publish(SessionEvent.Step.Ended, {
          sessionID,
          assistantMessageID,
          finish: "stop",
          cost: Money.USD.zero,
          tokens,
        })
      })
      return SessionExecution.Service.of({
        active: Effect.succeed(new Set()),
        isActive: () => Effect.succeed(false),
        resume: complete,
        wake: () => Effect.void,
        interrupt: () => Effect.succeed(false),
        awaitIdle: (sessionID) => complete(sessionID).pipe(Effect.exit, Effect.asVoid),
      })
    }),
  ),
  deps: [Bus.node, Database.node, SessionStore.node],
})

const subagentPluginSupervisor = makeLocationNode({
  name: "test/subagent-plugins",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* registerToolPlugin(SubagentTool.Plugin, {}, (name, callback) => hooks.register("tool", name, callback))
    }),
  ),
  deps: [
    Agent.node,
    Config.node,
    Model.node,
    Permission.node,
    Session.node,
    Job.node,
    SubagentJob.node,
    Tool.node,
    PluginHooks.node,
  ],
})

const nodes = LayerNode.group([
  Database.node,
  Bus.node,
  Job.node,
  Session.node,
  SessionExecution.node,
  LocationServiceMap.node,
  SessionStore.node,
])
const replacements = [
  SessionExecution.node.replace(executionNode),
  Global.node.replace(tempGlobalLayer),
  offlineModels,
] satisfies LayerNode.Replacements
const productionIt = testEffect(AppNodeBuilder.build(LayerNode.group([nodes, Global.node]), replacements))
const it = testEffect(
  AppNodeBuilder.build(nodes, [...replacements, PluginSupervisor.node.replace(subagentPluginSupervisor)]),
)
const completionLLM = TestLLM.testLayer({ fallback: TestLLM.text(childText, "completion") })
const completionLayer = (plugins: LayerNode.Replacements) =>
  Layer.merge(
    completionLLM,
    AppNodeBuilder.build(LayerNode.group([nodes, SessionRestart.node, KV.node]), [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      ...plugins,
      LayerNodePlatform.aiClient.replace(completionLLM),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: () =>
            Effect.succeed(
              SessionRunnerModel.resolved(
                LanguageModel.make({ id: "child", provider: "test", route: OpenAIChat.route }),
                {
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  cost: [],
                  limit: { context: 200_000, output: 32_000 },
                },
              ),
            ),
        }),
      ),
    ]),
  )
const completionIt = testEffect(completionLayer([PluginSupervisor.node.replace(subagentPluginSupervisor)]))
const herdrIt = testEffect(completionLayer([]))

const withSubagent = (location: Location.Ref) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(locations.get(location)))
    yield* Provider.Service.use((providers) =>
      providers.transform((editor) => {
        editor.models.update(overrideModel.providerID, overrideModel.id, (model) => {
          model.variants = [{ id: Model.VariantID.make("fast") }]
        })
        editor.models.update(Provider.ID.make("test"), Model.ID.make("plain"), () => {})
        editor.models.update(Provider.ID.make("test"), Model.ID.make("painter"), (model) => {
          model.type = "image"
        })
        editor.models.update(Provider.ID.make("test"), Model.ID.make("classifier"), (model) => {
          model.type = "decision"
        })
      }),
    ).pipe(Effect.provide(locations.get(location)))
    yield* Agent.Service.use((agents) =>
      agents.transform((editor) => {
        // The caller identity used by executeTool; subagent permission asserts against it.
        editor.update(toolIdentity.agent, (agent) => {
          agent.mode = "primary"
          agent.permissions.push({ action: "*", resource: "*", effect: "allow" })
        })
        editor.update(Agent.ID.make("reviewer"), (agent) => {
          agent.mode = "subagent"
          agent.model = childModel
        })
        editor.update(Agent.ID.make("fallback"), (agent) => {
          agent.mode = "subagent"
        })
        editor.update(Agent.ID.make("primary"), (agent) => {
          agent.mode = "primary"
        })
      }),
    ).pipe(Effect.provide(locations.get(location)))
  })

describe("SubagentTool", () => {
  herdrIt.live("parks Herdr Programming until its read-only planning decision comes back", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      yield* Effect.promise(() =>
        Bun.write(path.join(dir.path, "opencode.json"), JSON.stringify({ experimental: { herdr: true } })),
      )
      const sessions = yield* Session.Service
      const llm = yield* TestLLM.Test
      const bus = yield* Bus.Service
      const beganReview = yield* Deferred.make<{ tools: string[]; system: string }>()
      const releaseReview = yield* Deferred.make<void>()
      const resumed = yield* Deferred.make<void>()
      const blocker = "Which compiler versions must this support?"
      const decision = "Keep compatibility with the current minimum compiler."
      const resumedText = "Continuing implementation with the minimum compiler."
      const parent = yield* sessions.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
        agent: Agent.ID.make("build"),
        model: parentModel,
        title: "Programming task",
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
        metadata: {
          herdr: {
            mode: "programming",
            settings: { coordinator: parentModel, programming: { workers: [] } },
            planning: { profile: { workers: [], rules: "Review compiler constraints." } },
          },
        },
      })
      yield* withSubagent(parent.location)
      yield* bus.project(SessionEvent.Text.Ended, (event) =>
        event.data.sessionID === parent.id && event.data.text === resumedText
          ? Deferred.succeed(resumed, undefined).pipe(Effect.asVoid)
          : Effect.void,
      )
      yield* llm.serve((request) => {
        const message = JSON.stringify(request.messages)
        const tools = request.tools.map((tool) => tool.name)
        if (message.includes("<background-result") && message.includes(decision))
          return TestLLM.text(resumedText, "resumed")
        if (tools.includes(HerdrSession.planTool) && !message.includes(blocker))
          return TestLLM.toolCall("call-herdr-plan", HerdrSession.planTool, { blocker })
        if (tools.includes(HerdrSession.tool) && !tools.includes(HerdrSession.planTool) && message.includes(blocker))
          return Stream.unwrap(
            Deferred.succeed(beganReview, { tools, system: JSON.stringify(request.system) }).pipe(
              Effect.andThen(Deferred.await(releaseReview)),
              Effect.as(Stream.fromIterable(TestLLM.text(decision, "decision"))),
            ),
          )
        return TestLLM.text("Unexpected model request.", "unexpected")
      })

      yield* sessions.prompt({ sessionID: parent.id, text: "Implement the requested change." })
      const review = yield* Deferred.await(beganReview)
      expect(review.system).toContain("Review compiler constraints.")
      expect(review.tools).toContain("read")
      expect(review.tools.filter((tool) => !["read", "glob", "grep", "list", "skill", "herdr"].includes(tool))).toEqual(
        [],
      )
      yield* sessions.wait(parent.id)
      expect((yield* sessions.context(parent.id)).some((message) => message.type === "synthetic")).toBe(false)

      yield* Deferred.succeed(releaseReview, undefined)
      yield* Deferred.await(resumed)
      yield* sessions.wait(parent.id)
      const children = (yield* sessions.list({ parentID: parent.id })).data
      expect(children.map((child) => child.location)).toEqual([parent.location])
      expect((yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")).toMatchObject([
        { text: expect.stringContaining(decision), metadata: { agent: HerdrSession.planningAgent } },
      ])
    }).pipe(Effect.timeout("15 seconds")),
  )

  completionIt.live("admits one durable completion across live delivery and restart replay", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({
            location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
            model: parentModel,
            title: "Completion recipient",
          })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const jobs = yield* Job.Service
          const bus = yield* Bus.Service
          const admitted = yield* Deferred.make<Job.Background>()
          const notifications: SessionMessage.ID[] = []
          yield* bus.project(SessionEvent.InboxEnqueued, (event) =>
            Effect.gen(function* () {
              if (event.data.sessionID !== parent.id || event.data.item.type !== "synthetic") return
              notifications.push(event.data.inboxID)
              const marker = (yield* jobs.pendingBackground).find((job) => job.notificationID === event.data.inboxID)
              // The marker must survive until admission commits, not merely until delivery starts.
              expect(marker?.status).toBe("completed")
              if (marker) yield* Deferred.succeed(admitted, marker)
            }),
          )

          const result = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-completion-replay",
              name: SubagentTool.name,
              input: { agent: "reviewer", description: "background review", prompt: "review" },
            },
          })
          const marker = yield* Deferred.await(admitted)
          yield* jobs.pendingBackground.pipe(Effect.repeat({ until: (pending) => pending.length === 0 }))
          yield* sessions.wait(parent.id)
          const messages = (yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")
          expect(messages).toEqual([
            expect.objectContaining({
              id: marker.notificationID,
              description: "background review",
              text: `<background-result kind="subagent" sessionID="${outputSessionID(result.metadata)}" state="completed" description="background review">\n${childText}\n</background-result>`,
              metadata: {
                source: "subagent",
                childID: outputSessionID(result.metadata),
                agent: "reviewer",
                state: "completed",
              },
            }),
          ])

          // Reproduce a crash after admission but before acknowledgment using the real persisted row.
          const database = yield* Database.Service
          yield* database.db
            .insert(JobTable)
            .values({
              notification_id: marker.notificationID,
              id: marker.id,
              session_id: parent.id,
              child_session_id: outputSessionID(result.metadata),
              kind: marker.recovery.kind,
              title: "background review",
              status: marker.status,
              output: marker.output ?? null,
              error: marker.error ?? null,
              recovery: marker.recovery,
            })
            .run()
          const restart = yield* SessionRestart.Service
          yield* restart.resumeSuspendedSessions
          yield* sessions.wait(parent.id)
          expect(notifications).toEqual([marker.notificationID])
          expect((yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")).toEqual(
            messages,
          )
          expect(yield* jobs.pendingBackground).toEqual([])
        }),
      ),
    ),
  )

  productionIt.live("registers globally while resolving agents from the caller location", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const session = yield* Session.Service
          const parent = yield* session.create({ location })
          yield* withSubagent(parent.location)

          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          expect((yield* registry.snapshot()).definitions.map((tool) => tool.name)).toContain(SubagentTool.name)
          expect(
            yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-primary",
                name: SubagentTool.name,
                input: { agent: "primary", description: "primary", prompt: "should fail" },
              },
            }),
          ).toEqual({
            status: "error",
            error: { type: "tool.execution", message: "Agent primary cannot run as a subagent" },
          })
        }),
      ),
    ),
  )

  it.live("prevents subagents from launching subagents by default", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const root = yield* sessions.create({ location })
          const parent = yield* sessions.create({ parentID: root.id, title: "parent" })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))

          expect(
            yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-nested-subagent",
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "nested", prompt: "should fail" },
              },
            }),
          ).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: expect.stringContaining("Subagent depth limit reached (1)"),
            },
          })
          expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(0)
        }),
      ),
    ),
  )

  it.live("allows nested subagents up to the configured depth", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Bun.write(path.join(dir.path, "opencode.json"), JSON.stringify({ experimental: { subagent_depth: 2 } })),
          )
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const root = yield* sessions.create({ location })
          const parent = yield* sessions.create({ parentID: root.id, title: "parent", model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))

          const settled = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-configured-nested-subagent",
              name: SubagentTool.name,
              input: { agent: "reviewer", description: "nested", prompt: "should run" },
            },
          })

          expect(settled).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { status: "running" },
            content: [{ type: "text", text: expect.stringContaining("working in the background") }],
          })
          expect(settled.metadata).toEqual({
            sessionID: outputSessionID(settled.metadata),
            status: "running",
          })
          expect((yield* sessions.get(outputSessionID(settled.metadata))).parentID).toBe(parent.id)
        }),
      ),
    ),
  )

  it.live("starts a child session and returns the running handle", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const progress: Tool.Metadata[] = []

          const settled = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            progress: (update) => Effect.sync(() => progress.push(update)),
            call: {
              type: "tool-call",
              id: "call-subagent",
              name: SubagentTool.name,
              input: { agent: "reviewer", description: "review", prompt: "review this", model: "", sessionID: "" },
            },
          })

          expect(settled).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { status: "running" },
            content: [{ type: "text", text: expect.stringContaining("working in the background") }],
          })
          const child = yield* sessions.get(outputSessionID(settled.metadata))
          expect(settled.output).toMatchObject({ sessionID: child.id, status: "running" })
          expect(settled.output.output).toContain(`sessionID: ${child.id}`)
          expect(settled.metadata).toEqual({ sessionID: child.id, status: "running" })
          expect(progress[0]).toEqual({ sessionID: child.id, status: "running" })
          expect(child).toMatchObject({
            parentID: parent.id,
            location: parent.location,
            agent: "reviewer",
            model: childModel,
          })
          expect((yield* sessions.inbox(child.id)).find((message) => message.type === "user")?.payload.text).toBe(
            "You are a subagent spawned by another session.\nreview this",
          )

          const fallback = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-subagent-fallback",
              name: SubagentTool.name,
              input: { agent: "fallback", description: "fallback", prompt: "fallback" },
            },
          })
          const fallbackChild = yield* sessions.get(outputSessionID(fallback.metadata))
          expect(fallbackChild).toMatchObject({ parentID: parent.id, model: parentModel })
        }),
      ),
    ),
  )

  it.live("continues an existing child session", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))

          const first = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-subagent-first",
              name: SubagentTool.name,
              input: { agent: "reviewer", description: "review", prompt: "review this" },
            },
          })
          const childID = outputSessionID(first.metadata)
          const second = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-subagent-second",
              name: SubagentTool.name,
              input: {
                agent: "reviewer",
                description: "follow up",
                prompt: "continue this",
                sessionID: childID,
                model: "",
              },
            },
          })

          expect(outputSessionID(second.metadata)).toBe(childID)
          expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(1)
          expect((yield* sessions.get(childID)).title).toBe("review")
          expect(
            (yield* sessions.inbox(childID)).flatMap((message) =>
              message.type === "user" ? [message.payload.text] : [],
            ),
          ).toEqual(["You are a subagent spawned by another session.\nreview this", "continue this"])
          expect(second).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { sessionID: childID, status: "running" },
          })
        }),
      ),
    ),
  )

  it.live("steers a running child session in the background", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          const child = yield* sessions.create({
            parentID: parent.id,
            title: "review",
            agent: Agent.ID.make("reviewer"),
            model: childModel,
          })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const jobs = yield* Job.Service
          yield* jobs.start({ id: child.id, type: SubagentTool.name, run: Effect.never })

          const result = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-running-subagent",
              name: SubagentTool.name,
              input: {
                agent: "reviewer",
                description: "follow up",
                prompt: "continue while running",
                sessionID: child.id,
              },
            },
          })

          expect(result).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { sessionID: child.id, status: "running" },
          })
          expect((yield* sessions.inbox(child.id)).find((message) => message.type === "user")?.payload.text).toBe(
            "continue while running",
          )
          expect((yield* jobs.get(child.id))?.status).toBe("running")
          yield* jobs.cancel(child.id)
        }),
      ),
    ),
  )

  completionIt.live("follow-ups to a running child return immediately and notify once", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const jobs = yield* Job.Service
          const bus = yield* Bus.Service
          const llm = yield* TestLLM.Test
          const gate = yield* llm.gate()
          const delivered = yield* bus.subscribe(SessionEvent.InboxDelivered).pipe(
            Stream.filter((event) => event.data.sessionID === parent.id),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          )
          const call = (id: string, input: { sessionID?: Session.ID }) =>
            executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id,
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "review", prompt: id, ...input },
              },
            }).pipe(Effect.timeout("2 seconds"))

          const launched = yield* call("call-launch", {})
          const childID = outputSessionID(launched.metadata)
          yield* gate.started
          const steered = yield* call("call-steer", { sessionID: childID })
          const followed = yield* call("call-steer-again", { sessionID: childID })
          ;[launched, steered, followed].forEach((result) =>
            expect(result).toMatchObject({ metadata: { sessionID: childID, status: "running" } }),
          )

          yield* gate.release
          yield* Fiber.join(delivered).pipe(Effect.timeout("2 seconds"))
          yield* sessions.wait(parent.id)
          const notices = (yield* sessions.context(parent.id))
            .filter((message) => message.type === "synthetic")
            .filter((message) => message.metadata?.source === "subagent")
          expect(notices).toHaveLength(1)
          expect(notices[0]?.text).toContain(
            `<background-result kind="subagent" sessionID="${childID}" state="completed"`,
          )
          expect(yield* jobs.pendingBackground).toEqual([])
        }),
      ),
    ),
  )

  it.live("rejects unrelated children and switches agents on continuation", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          const otherParent = yield* sessions.create({ location, model: parentModel })
          const unrelated = yield* sessions.create({
            parentID: otherParent.id,
            title: "other review",
            agent: Agent.ID.make("reviewer"),
          })
          const switched = yield* sessions.create({
            parentID: parent.id,
            title: "fallback review",
            agent: Agent.ID.make("fallback"),
            model: parentModel,
          })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const call = (sessionID: Session.ID, id: string, agent = "reviewer") =>
            executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call" as const,
                id,
                name: SubagentTool.name,
                input: { agent, description: "follow up", prompt: "continue", sessionID },
              },
            })

          const missing = Session.ID.create()
          expect(yield* call(missing, "call-missing-child")).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: `Subagent session not found: ${missing}`,
            },
          })
          expect(
            yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-malformed-child-id",
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "follow up", prompt: "continue", sessionID: "placeholder" },
              },
            }),
          ).toMatchObject({
            status: "error",
            error: { message: expect.stringContaining('sessionID: Expected a string starting with "ses"') },
          })
          expect(yield* call(parent.id, "call-parent-id")).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: `Session ${parent.id} is not a child of the current session`,
            },
          })
          expect(yield* call(unrelated.id, "call-unrelated-child")).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: `Session ${unrelated.id} is not a child of the current session`,
            },
          })
          expect(yield* call(switched.id, "call-switched-child")).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { sessionID: switched.id, status: "running" },
          })
          expect(yield* sessions.get(switched.id)).toMatchObject({
            agent: "reviewer",
            model: childModel,
          })
          // Switching to an agent without a configured model keeps the child's current model.
          expect(yield* call(switched.id, "call-modelless-switch", "fallback")).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { sessionID: switched.id, status: "running" },
          })
          expect(yield* sessions.get(switched.id)).toMatchObject({
            agent: "fallback",
            model: childModel,
          })
        }),
      ),
    ),
  )

  it.live("runs the child on an explicitly requested model", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const call = (id: string, input: Record<string, unknown>) =>
            executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call" as const,
                id,
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "review", prompt: "review this", ...input },
              },
            })

          // The requested model beats the agent's configured model.
          const spawned = yield* call("call-override", { model: "test/override#fast", sessionID: "" })
          expect(spawned).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { status: "running" },
          })
          const child = yield* sessions.get(outputSessionID(spawned.metadata))
          expect(child).toMatchObject({ agent: "reviewer", model: overrideModel })

          // Continuing with a model switches the existing child even when the agent is unchanged.
          const continued = yield* call("call-override-continue", { sessionID: child.id, model: "test/override" })
          expect(continued).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { sessionID: child.id, status: "running" },
          })
          expect((yield* sessions.get(child.id)).model).toEqual({
            id: overrideModel.id,
            providerID: overrideModel.providerID,
            variant: Model.VariantID.make("default"),
          })

          const failures = [
            ["not-a-ref", 'Invalid model "not-a-ref". Use "providerID/modelID" or "providerID/modelID#variant".'],
            ["test/missing", 'Model "test/missing" is not available. Use the models tool to see what is available.'],
            ["test/override#slow", 'Variant "slow" is not available for "test/override". Available: fast.'],
            ["test/plain#high", 'Model "test/plain" has no variants. Omit the variant.'],
            [
              "test/painter",
              'Model "test/painter" is an image model; subagents need a chat model. Use the models tool to find one.',
            ],
            [
              "test/classifier",
              'Model "test/classifier" is a decision model; subagents need a chat model. Use the models tool to find one.',
            ],
          ] as const
          for (const [model, message] of failures) {
            expect(yield* call(`call-${model}`, { model })).toEqual({
              status: "error",
              error: { type: "tool.execution", message },
            })
          }
        }),
      ),
    ),
  )

  completionIt.live("notifies once when background work completes", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const jobs = yield* Job.Service
          const bus = yield* Bus.Service
          const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === parent.id && event.data.item.type === "synthetic"),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          )
          const delivered = yield* bus.subscribe(SessionEvent.InboxDelivered).pipe(
            Stream.filter((event) => event.data.sessionID === parent.id),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          )

          const settled = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-background-subagent",
              name: SubagentTool.name,
              input: { agent: "reviewer", description: "background review", prompt: "review" },
            },
          })
          const childID = outputSessionID(settled.metadata)
          expect(settled.metadata).toMatchObject({
            status: "running",
          })
          expect(settled.metadata).toEqual({ sessionID: childID, status: "running" })
          expect(settled.content).toEqual([{ type: "text", text: expect.stringContaining(`sessionID: ${childID}`) }])

          const admission = Array.from(yield* Fiber.join(admitted))[0]
          expect(admission?.data.item.type).toBe("synthetic")
          if (admission?.data.item.type !== "synthetic") return yield* Effect.die("Expected synthetic inbox item")
          expect(admission?.data.item.payload.text).toContain(
            `<background-result kind="subagent" sessionID="${childID}" state="completed"`,
          )
          expect(admission?.data.item.payload).toMatchObject({
            description: "background review",
            metadata: {
              source: "subagent",
              childID,
              agent: "reviewer",
              state: "completed",
            },
          })
          yield* Fiber.join(delivered).pipe(Effect.timeout("2 seconds"))
          yield* sessions.wait(parent.id)
          const synthetic = (yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")
          expect(synthetic).toHaveLength(1)
          expect(synthetic[0]?.text).toContain(
            `<background-result kind="subagent" sessionID="${childID}" state="completed"`,
          )
          expect(synthetic[0]?.text).toContain(childText)
          expect(yield* jobs.pendingBackground).toEqual([])
        }),
      ),
    ),
  )
})

productionIt.live("routes Herdr messages inside the team and reuses the selected worker sessions", () =>
  tmpdirScoped().pipe(
    Effect.flatMap((dir) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(path.join(dir.path, "opencode.json"), JSON.stringify({ experimental: { herdr: true } })),
        )
        const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
        const sessions = yield* Session.Service
        const coordinator = yield* sessions.create({
          location,
          model: parentModel,
          metadata: { herdr: { settings: { reviewer: childModel } } },
        })
        yield* withSubagent(coordinator.location)
        const locations = yield* LocationServiceMap.Service
        const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(coordinator.location)))
        const send = (from: Session.ID, to: string, message: string) =>
          executeTool(registry, {
            ...toolIdentity,
            sessionID: from,
            call: { type: "tool-call", id: `call-${to}-${message}`, name: HerdrTool.name, input: { to, message } },
          })

        expect((yield* send(coordinator.id, "implementer", "Make the change")).status).toBe("completed")
        expect((yield* send(coordinator.id, "reviewer", "Review the change")).status).toBe("completed")
        const children = (yield* sessions.list({ parentID: coordinator.id })).data
        const implementer = children.find((item) => HerdrSession.membership(item)?.worker === "implementer")
        const reviewer = children.find((item) => HerdrSession.membership(item)?.worker === "reviewer")
        if (!implementer || !reviewer) return yield* Effect.die("Expected both Herdr workers")
        expect(implementer.model).toMatchObject(parentModel)
        expect(reviewer.model).toMatchObject(childModel)

        expect((yield* send(implementer.id, "reviewer", "The test is ready")).status).toBe("completed")
        expect((yield* send(reviewer.id, "coordinator", "Which platform should I test?")).status).toBe("completed")
        expect((yield* sessions.list({ parentID: coordinator.id })).data).toHaveLength(2)
        expect(yield* sessions.inbox(reviewer.id)).toContainEqual(
          expect.objectContaining({
            payload: expect.objectContaining({
              text: '<herdr-message from="implementer" to="reviewer">\nThe test is ready\n</herdr-message>',
            }),
          }),
        )
        expect(yield* sessions.inbox(coordinator.id)).toContainEqual(
          expect.objectContaining({
            payload: expect.objectContaining({
              metadata: { herdr: { from: "reviewer", to: "coordinator", sessionID: reviewer.id } },
            }),
          }),
        )
        const activation = "37c238f5-737d-4e04-83a5-75d20af30b90"
        yield* sessions.setMetadata({
          sessionID: coordinator.id,
          metadata: { herdr: { activation, settings: { reviewer: childModel } } },
        })
        expect((yield* send(reviewer.id, "coordinator", "An old team message")).status).toBe("error")
        expect((yield* send(coordinator.id, "reviewer", "Review for the active team")).status).toBe("completed")
        const restarted = yield* sessions.get(HerdrSession.workerID(coordinator.id, "reviewer", activation))
        expect(restarted.id).not.toBe(reviewer.id)
        expect(HerdrSession.membership(restarted)?.activation).toBe(activation)
        expect(yield* sessions.inbox(restarted.id)).toHaveLength(1)

        const workflow = (from: Session.ID, input: Record<string, unknown>) =>
          executeTool(registry, {
            ...toolIdentity,
            sessionID: from,
            call: {
              type: "tool-call",
              id: `call-workflow-${String(input.action)}`,
              name: HerdrSession.workflowTool,
              input,
            },
          })

        const planPkg = {
          id: "1.1.1.1",
          title: "Verify gates",
          status: "todo",
          retries: 0,
          dependsOn: [],
          objective: "Test role boundaries",
          steps: "1. Run gate",
          tools: "bun test",
          files: ["src/a.ts"],
          acceptance: "Passes",
          constraints: "Scoped",
        }
        expect((yield* workflow(restarted.id, { action: "submit_plan", packages: [planPkg] })).status).toBe("error")
        expect((yield* workflow(coordinator.id, { action: "submit_plan", packages: [planPkg] })).status).toBe(
          "completed",
        )
        // Coordinator cannot spoof agreement on behalf of an OpenCode worker.
        const spoofed = yield* workflow(coordinator.id, { action: "agree", worker: "reviewer" })
        expect(spoofed).toMatchObject({
          status: "error",
          error: { message: expect.stringContaining('OpenCode worker "reviewer" must record its own') },
        })
        // Worker cannot vote as another teammate, only as itself, and cannot run coordinator-only gates.
        expect((yield* workflow(restarted.id, { action: "agree", worker: "implementer" })).status).toBe("error")
        expect((yield* workflow(restarted.id, { action: "agree" })).status).toBe("completed")
        expect((yield* workflow(restarted.id, { action: "close_package" })).status).toBe("error")

        const unrelated = yield* sessions.create({ location, model: parentModel })
        expect((yield* send(unrelated.id, "implementer", "Do not deliver")).status).toBe("error")
        expect((yield* sessions.list({ parentID: unrelated.id })).data).toEqual([])

        // Planning sessions strip write, shell, and side-effect tools from coordinator and native OpenCode workers.
        const planningCoordinator = yield* sessions.create({
          location,
          model: parentModel,
          metadata: {
            herdr: {
              mode: "planning",
              settings: { planning: { workers: [{ id: "architect", engine: "opencode" }] } },
            },
          },
        })
        expect((yield* send(planningCoordinator.id, "architect", "Draft plan")).status).toBe("completed")
        const architectID = HerdrSession.workerID(planningCoordinator.id, "architect")
        const sessionContext = yield* SessionContext.Service.pipe(Effect.provide(locations.get(location)))
        const coordTools = (yield* sessionContext.select(planningCoordinator.id)).tools.definitions.map((t) => t.name)
        const workerTools = (yield* sessionContext.select(architectID)).tools.definitions.map((t) => t.name)
        for (const forbidden of [
          "edit",
          "write",
          "patch",
          "shell",
          "execute",
          "generate_image",
          "generate_video",
          "automation",
        ]) {
          expect(coordTools).not.toContain(forbidden)
          expect(workerTools).not.toContain(forbidden)
        }
        for (const allowed of ["read", HerdrTool.name, HerdrSession.workflowTool]) {
          expect(coordTools).toContain(allowed)
          expect(workerTools).toContain(allowed)
        }
        expect(coordTools).toContain("question")
        expect(workerTools).not.toContain("question")
      }),
    ),
  ),
)

// The subscription executables below are POSIX scripts; no provider credentials or inference are used.
describe.skipIf(process.platform === "win32")("Herdr subscription workers", () => {
  productionIt.live("runs only the selected team's CLI workers and delivers one peer message directly", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        withEnv({ PATH: `${dir.path}${path.delimiter}${process.env.PATH}`, OPENCODE_HERDR_HC: "1" }, () =>
          Effect.gen(function* () {
            const global = yield* Global.Service
            const skill = { id: "54c9f14b-7f1d-4957-8788-2896b5d1abd2", name: "local-checklist" }
            const skillDirectory = path.join(global.data, Herdr.importedSkillsFolder, skill.id)
            yield* Effect.promise(() => Bun.write(path.join(skillDirectory, "SKILL.md"), "Follow the local checklist."))
            yield* Effect.promise(() =>
              Bun.write(path.join(dir.path, "opencode.json"), JSON.stringify({ experimental: { herdr: true } })),
            )
            yield* Effect.forEach(
              [
                {
                  bin: "claude",
                  output: {
                    is_error: false,
                    result: 'Plan draft.\nHERDR_PEER {"to":"critic","message":"Check the acceptance criteria"}',
                  },
                },
                {
                  bin: "agy",
                  output: { event: "result", result: { status: "SUCCESS", response: "Criteria checked." } },
                },
                {
                  bin: "codex",
                  output: { type: "item.completed", item: { type: "agent_message", text: "Code reviewed." } },
                },
                { bin: "local-agent", output: "External CLI worked." },
              ],
              (fixture) =>
                Effect.promise(async () => {
                  const file = path.join(dir.path, fixture.bin)
                  const output = typeof fixture.output === "string" ? fixture.output : JSON.stringify(fixture.output)
                  const script = `#!/bin/sh\nset -eu\nprintf '%s\\n' "$@" > "$0.args"\ncat > "$0.stdin"\ncat <<'RESULT'\n${output}\nRESULT\n`
                  await Bun.write(file, script)
                  await chmod(file, 0o755)
                }),
              { discard: true },
            )
            const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
            const sessions = yield* Session.Service
            const planning = yield* sessions.create({
              location,
              model: parentModel,
              metadata: {
                herdr: {
                  mode: "planning",
                  settings: {
                    planning: {
                      workers: [
                        { id: "architect", engine: "claude", cliModel: "opus", rules: "Write acceptance criteria." },
                        { id: "critic", engine: "antigravity", cliModel: "gemini-test", skills: "Check edge cases." },
                      ],
                    },
                  },
                },
              },
            })
            const programming = yield* sessions.create({
              location,
              model: parentModel,
              metadata: {
                herdr: {
                  mode: "persona-maintainer",
                  settings: {
                    catalog: [
                      { id: "codex", models: [] },
                      {
                        id: "cli-local",
                        executable: path.join(dir.path, "local-agent"),
                        args: "--model={model}\n--format=text",
                        models: ["local-model"],
                      },
                    ],
                    personas: [
                      {
                        id: "persona-maintainer",
                        name: "Maintainer",
                        behavior: "programming",
                        workers: [
                          { id: "reviewer", engine: "codex", effort: "medium" },
                          {
                            id: "external",
                            engine: "custom",
                            cliID: "cli-local",
                            cliModel: "local-model",
                            rules: "Use the local rules.",
                            importedSkills: [skill],
                          },
                          { id: "removed", engine: "custom", cliID: "cli-removed" },
                        ],
                      },
                    ],
                  },
                },
              },
            })
            const locations = yield* LocationServiceMap.Service
            yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(
              Effect.provide(locations.get(planning.location)),
            )
            const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(planning.location)))
            const send = (from: Session.ID, to: string, task: string) =>
              executeTool(registry, {
                ...toolIdentity,
                sessionID: from,
                call: {
                  type: "tool-call",
                  id: `call-herdr-cli-${to}`,
                  name: HerdrTool.name,
                  input: { to, message: task },
                },
              })
            const codexArgs = () => Bun.file(path.join(dir.path, "codex.args"))
            expect((yield* send(planning.id, "reviewer", "Do not start other teams")).status).toBe("error")
            expect(yield* Effect.promise(() => codexArgs().exists())).toBe(false)
            const plan = yield* send(planning.id, "architect", "Plan the change")
            expect(plan.error).toBeUndefined()
            expect(plan.status).toBe("completed")
            expect(plan.output).toContain("Plan draft.")
            expect(plan.output).toContain("Criteria checked.")
            const prompt = yield* Effect.promise(() => Bun.file(path.join(dir.path, "claude.stdin")).text())
            expect(prompt).toContain("Write acceptance criteria.")
            expect(prompt).toContain("Plan the change")
            expect(prompt).not.toContain("Follow the local checklist.")
            const peer = yield* Effect.promise(() => Bun.file(path.join(dir.path, "agy.stdin")).text())
            expect(peer).toContain("Check edge cases.")
            expect(peer).toContain("Check the acceptance criteria")
            expect(yield* Effect.promise(() => codexArgs().exists())).toBe(false)
            expect((yield* send(programming.id, "reviewer", "Review the code")).output).toContain("Code reviewed.")
            const codex = yield* Effect.promise(() => codexArgs().text())
            expect(codex).toContain("model_reasoning_effort=medium")
            expect(codex).toContain("workspace-write")
            const custom = yield* send(programming.id, "external", "Check the implementation")
            expect(custom.status).toBe("completed")
            expect(custom.output).toContain("External CLI worked.")
            const args = yield* Effect.promise(() => Bun.file(path.join(dir.path, "local-agent.args")).text())
            expect(args).toBe("--model=local-model\n--format=text\n")
            const stdin = yield* Effect.promise(() => Bun.file(path.join(dir.path, "local-agent.stdin")).text())
            expect(stdin).toContain('active Herdr persona "Maintainer"')
            expect(stdin).toContain("Check the implementation")
            expect(stdin).toContain("Use the local rules.")
            expect(stdin).toContain("Follow the local checklist.")
            expect(stdin).toContain(`Base directory for this skill: ${skillDirectory}`)
            const removed = yield* send(programming.id, "removed", "Do not launch")
            expect(removed.error?.message).toContain("missing from the Herdr catalog")
            expect((yield* sessions.list({ parentID: planning.id })).data).toEqual([])
            expect((yield* sessions.list({ parentID: programming.id })).data).toEqual([])
          }),
        ),
      ),
    ),
  )

  productionIt.live("routes peer messages to hc workers only through their confirmed live incarnation", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        withEnv(
          {
            PATH: `${dir.path}${path.delimiter}${process.env.PATH}`,
            FAKE_HC_DIR: dir.path,
            OPENCODE_HERDR_HC: "1",
          },
          () =>
            Effect.gen(function* () {
              yield* installFakeHc(dir.path, statefulFakeHc)
              const fake = statefulFakeHcState(dir.path)
              // hc never runs these; the coordinator only needs them on PATH to launch a terminal.
              yield* Effect.forEach(
                ["claude", "agy"],
                (bin) =>
                  Effect.promise(async () => {
                    await Bun.write(path.join(dir.path, bin), "#!/bin/sh\nexit 0\n")
                    await chmod(path.join(dir.path, bin), 0o755)
                  }),
                { discard: true },
              )
              const probe = path.join(dir.path, "custom-probe")
              yield* Effect.promise(async () => {
                await Bun.write(
                  probe,
                  `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' 'Probe checked.' 'HERDR_PEER {"to":"critic","message":"ONE_SHOT_PEER_PROBE"}'\n`,
                )
                await chmod(probe, 0o755)
              })
              yield* Effect.promise(() =>
                Bun.write(path.join(dir.path, "opencode.json"), JSON.stringify({ experimental: { herdr: true } })),
              )
              const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
              const sessions = yield* Session.Service
              const coordinator = yield* sessions.create({
                location,
                model: parentModel,
                metadata: {
                  herdr: {
                    mode: "planning",
                    settings: {
                      planning: {
                        workers: [
                          { id: "architect", engine: "claude", rules: "ARCHITECT-RULES" },
                          { id: "critic", engine: "antigravity", rules: "CRITIC-RULES" },
                          { id: "custom-probe", engine: "custom", cliID: "cli-probe" },
                          { id: "analyst", engine: "opencode" },
                        ],
                      },
                      catalog: [
                        { id: "claude", models: [] },
                        { id: "antigravity", models: [] },
                        { id: "cli-probe", executable: probe, models: [] },
                      ],
                    },
                  },
                },
              })
              const locations = yield* LocationServiceMap.Service
              yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(
                Effect.provide(locations.get(coordinator.location)),
              )
              const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(coordinator.location)))
              const calls = { next: 0 }
              const send = (from: Session.ID, to: string, message: string) =>
                executeTool(registry, {
                  ...toolIdentity,
                  sessionID: from,
                  call: {
                    type: "tool-call",
                    id: `call-hc-${calls.next++}`,
                    name: HerdrTool.name,
                    input: { to, message },
                  },
                })
              const architectTerminal = HerdrSession.terminalName(coordinator.id, "architect")
              const criticTerminal = HerdrSession.terminalName(coordinator.id, "critic")
              // Every address critic's terminal has had, so an attempt against a replaced incarnation still counts.
              const criticAddresses = new Set<string>()
              // Attempts to start, retire, label or type into critic's terminal, whether or not hc found it: by its
              // name or one of its addresses, or resolved to it.
              const touchingCritic = fake.commands.pipe(
                Effect.map((commands) =>
                  commands.filter(
                    (command) =>
                      ["run", "send", "label", "kill", "rm"].includes(command.cmd) &&
                      (command.terminal === criticTerminal ||
                        command.target === criticTerminal ||
                        (command.target !== undefined && criticAddresses.has(command.target))),
                  ),
                ),
              )
              const criticSends = fake.terminal(criticTerminal).pipe(Effect.map((terminal) => terminal?.sent ?? []))

              // The coordinator primes architect; its baseline advertises the managed helper for sending and reading.
              expect((yield* send(coordinator.id, "architect", "TASK_ARCHITECT")).status).toBe("completed")
              const baseline = (yield* fake.terminal(architectTerminal))?.sent[0] ?? ""
              expect(baseline).toContain("You are worker architect")
              const helper = baseline.match(/run `('[^']+-send') <worker-id> "<message>"`/)?.[1]
              expect(helper).toBeDefined()
              expect(baseline).toContain(`read a teammate's screen with \`${helper} --read <worker-id>\``)
              expect(baseline).not.toContain("hc read")
              expect(baseline).not.toContain("hc send")

              // critic is unstarted: the one-shot HERDR_PEER reply and the native worker are both refused.
              const probeUnstarted = yield* send(coordinator.id, "custom-probe", "PROBE_ONE")
              expect(probeUnstarted.status).toBe("completed")
              expect(probeUnstarted.output).toContain("Probe checked.")
              expect(probeUnstarted.output).toMatch(/Herdr peer delivery to critic:\n.*not ready\/primed yet/)
              expect(yield* touchingCritic).toEqual([])
              expect((yield* send(coordinator.id, "analyst", "Start analysing")).status).toBe("completed")
              const analyst = (yield* sessions.list({ parentID: coordinator.id })).data.find(
                (item) => HerdrSession.membership(item)?.worker === "analyst",
              )
              if (!analyst) return yield* Effect.die("Expected the analyst session")
              const nativeUnstarted = yield* send(analyst.id, "critic", "NATIVE_PEER_PROBE")
              expect(nativeUnstarted.status).toBe("error")
              expect(nativeUnstarted.error?.message).toContain("not ready/primed yet")
              expect(yield* touchingCritic).toEqual([])
              expect(yield* fake.terminal(criticTerminal)).toBeUndefined()

              // The coordinator starts and primes critic.
              expect((yield* send(coordinator.id, "critic", "TASK_CRITIC")).status).toBe("completed")
              const primed = yield* fake.terminal(criticTerminal)
              if (!primed) return yield* Effect.die("Expected critic's terminal")
              criticAddresses.add(primed.address)
              const token = `v2:${primed.address}:${primed.pid}:${HerdrInstructions.personaRevision({ rules: "CRITIC-RULES" })}`
              expect(primed.sent).toHaveLength(1)
              expect(primed.sent[0]).toContain("You are worker critic")
              expect(primed.labels["opencode.primed"]).toBe(token)
              expect(primed.labels["opencode.peer_ready"]).toBe(token)
              const primedTouches = (yield* touchingCritic).length

              // Both peer paths now send exactly the authenticated task to the validated address, and nothing else.
              const probePrimed = yield* send(coordinator.id, "custom-probe", "PROBE_TWO")
              expect(probePrimed.status).toBe("completed")
              expect(probePrimed.output).toContain(
                `Herdr peer delivery to critic:\nHerdr critic (antigravity via hc:${criticTerminal}):\nCRITIC_SCREEN_DELTA_2`,
              )
              expect(probePrimed.output).not.toContain('"started"')
              const nativePrimed = yield* send(analyst.id, "critic", "NATIVE_PEER_PROBE")
              expect(nativePrimed.status).toBe("completed")
              expect(nativePrimed.output).toBe(
                `Herdr critic (antigravity via hc:${criticTerminal}):\nCRITIC_SCREEN_DELTA_3`,
              )
              expect((yield* criticSends).slice(1)).toEqual([
                '<herdr-message from="custom-probe" to="critic">\nONE_SHOT_PEER_PROBE\n</herdr-message>',
                '<herdr-message from="analyst" to="critic">\nNATIVE_PEER_PROBE\n</herdr-message>',
              ])
              const peerTouches = (yield* touchingCritic).slice(primedTouches)
              expect(peerTouches.map((command) => [command.cmd, command.args.at(-2)])).toEqual([
                ["send", primed.address],
                ["send", primed.address],
              ])

              // A same-name replacement carrying the earlier incarnation's labels, then a live owned incarnation that
              // never confirmed readiness: both peer paths are refused and nothing touches the terminal.
              const revision = HerdrInstructions.personaRevision({ rules: "CRITIC-RULES" })
              const stale = (previous: Readonly<Record<string, string>>) => ({ ...previous })
              const unconfirmed = (
                previous: Readonly<Record<string, string>>,
                next: { address: string; pid: number },
              ) => ({
                ...Object.fromEntries(Object.entries(previous).filter(([key]) => key !== "opencode.peer_ready")),
                "opencode.primed": `v2:${next.address}:${next.pid}:${revision}`,
              })
              yield* Effect.forEach(
                [stale, unconfirmed],
                (labels) =>
                  Effect.gen(function* () {
                    yield* fake.respawn(criticTerminal, labels)
                    const replaced = yield* fake.terminal(criticTerminal)
                    if (!replaced) return yield* Effect.die("Expected critic's replacement")
                    criticAddresses.add(replaced.address)
                    expect(replaced.address).not.toBe(primed.address)
                    expect(replaced.labels["opencode.session"]).toBe(coordinator.id)
                    const before = (yield* touchingCritic).length
                    const probe = yield* send(coordinator.id, "custom-probe", "PROBE_STALE")
                    expect(probe.status).toBe("completed")
                    expect(probe.output).toMatch(/Herdr peer delivery to critic:\n.*not ready\/primed yet/)
                    expect((yield* touchingCritic).length).toBe(before)
                    const native = yield* send(analyst.id, "critic", "NATIVE_PEER_PROBE")
                    expect(native.status).toBe("error")
                    expect(native.error?.message).toContain("not ready/primed yet")
                    expect((yield* touchingCritic).length).toBe(before)
                    expect(yield* criticSends).toEqual([])
                  }),
                { discard: true },
              )

              // The filter above also counts attempts that miss: once critic's terminal is gone, a send, label, kill
              // or rm by its name or a former address exits 3 and is still counted.
              const counted = (yield* touchingCritic).length
              const attempts = [
                ["rm", "--json", criticTerminal],
                ["send", "--json", "--wait", "--", criticTerminal, "MISSED"],
                ["label", "--json", criticTerminal, "opencode.primed=x"],
                ["kill", "--json", criticTerminal],
                ["rm", "--json", primed.address],
              ]
              const exits = attempts.map(
                (args) => Bun.spawnSync([path.join(dir.path, "hc"), ...args], { env: process.env }).exitCode,
              )
              expect(exits).toEqual([0, 3, 3, 3, 3])
              expect((yield* touchingCritic).length).toBe(counted + attempts.length)
            }),
        ),
      ),
    ),
  )
})

/** A parent with the subagent tool registered, its child calls, and every synthetic notice it received. */
const reportingFixture = () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
    const sessions = yield* Session.Service
    const parent = yield* sessions.create({ location, model: parentModel })
    yield* withSubagent(parent.location)
    const locations = yield* LocationServiceMap.Service
    const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
    const call = (id: string, input: Record<string, unknown> = {}) =>
      executeTool(registry, {
        sessionID: parent.id,
        ...toolIdentity,
        call: {
          type: "tool-call" as const,
          id,
          name: SubagentTool.name,
          input: { agent: "reviewer", description: "review", prompt: "review this", ...input },
        },
      })
    // A notice is either still queued or already delivered to the parent; count both.
    const notices = Effect.gen(function* () {
      const pending = (yield* sessions.inbox(parent.id)).flatMap((item) =>
        item.type === "synthetic" ? [{ text: item.payload.text, metadata: item.payload.metadata }] : [],
      )
      const delivered = (yield* sessions.context(parent.id)).flatMap((message) =>
        message.type === "synthetic" ? [{ text: message.text, metadata: message.metadata }] : [],
      )
      return [...pending, ...delivered]
    })
    return { parent, sessions, call, notices }
  })

describe("SubagentTool reporting", () => {
  completionIt.live("reports only the current busy period when an idle child is continued", () =>
    Effect.gen(function* () {
      const fixture = yield* reportingFixture()
      const llm = yield* TestLLM.Test
      yield* llm.push(TestLLM.text("first answer", "first"))

      const first = yield* fixture.call("call-first")
      const childID = outputSessionID(first.metadata)
      yield* fixture.sessions.wait(childID)
      yield* fixture.sessions.wait(fixture.parent.id)
      const firstReports = (yield* fixture.notices).filter((notice) => notice.metadata?.["source"] === "subagent")
      expect(firstReports).toHaveLength(1)
      expect(firstReports[0]?.text).toContain("first answer")

      const second = yield* fixture.call("call-second", { sessionID: childID })
      expect(second).toMatchObject({
        status: "completed",
        output: { status: "running" },
        metadata: { sessionID: childID, status: "running" },
      })
      yield* fixture.sessions.wait(childID)
      yield* fixture.sessions.wait(fixture.parent.id)

      const reports = (yield* fixture.notices).filter((notice) => notice.metadata?.["source"] === "subagent")
      expect(reports).toHaveLength(2)
      expect(reports[1]?.text).toContain(childText)
      expect(reports[1]?.text).not.toContain("first answer")
    }),
  )

  completionIt.live("reports a child runner failure to the parent", () =>
    Effect.gen(function* () {
      const fixture = yield* reportingFixture()
      const llm = yield* TestLLM.Test
      yield* llm.push(
        TestLLM.failAfter(
          new AIError({ reason: new InvalidRequestError({ message: "provider exploded" }) }),
          StreamEvent.textStart({ id: "failed" }),
        ),
      )

      const settled = yield* fixture.call("call-failing-child", { description: "fail review" })
      const childID = outputSessionID(settled.metadata)
      expect(settled).toMatchObject({
        status: "completed",
        output: { status: "running" },
        metadata: { sessionID: childID, status: "running" },
      })
      yield* fixture.sessions.wait(childID)
      yield* fixture.sessions.wait(fixture.parent.id)

      const reports = (yield* fixture.notices).filter((notice) => notice.metadata?.["source"] === "subagent")
      expect(reports).toHaveLength(1)
      expect(reports[0]?.text).toContain(`<background-result kind="subagent" sessionID="${childID}" state="error"`)
      expect(reports[0]?.text).toContain("provider exploded")
    }),
  )
})

describe("SubagentJob cancellation", () => {
  it.live("interrupts the child only for an explicit cancel and preserves shutdown claims", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.make()
      const cancelStarted = yield* Deferred.make<void>()
      const shutdownStarted = yield* Deferred.make<void>()
      const cancelChild = Session.ID.make("ses_job_cancel_child")
      const shutdownChild = Session.ID.make("ses_job_shutdown_child")
      const interrupts: Session.ID[] = []
      const interrupted = new Set<Session.ID>()
      const claimed = new Set<Session.ID>()
      const execution = SessionExecution.Service.of({
        active: Effect.succeed(new Set<Session.ID>()),
        isActive: () => Effect.succeed(false),
        resume: (sessionID) =>
          Effect.sync(() => claimed.add(sessionID)).pipe(
            Effect.andThen(
              sessionID === cancelChild
                ? Deferred.succeed(cancelStarted, undefined)
                : Deferred.succeed(shutdownStarted, undefined),
            ),
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Effect.sync(() => interrupted.add(sessionID))),
          ),
        wake: () => Effect.void,
        interrupt: (sessionID) =>
          Effect.sync(() => {
            interrupts.push(sessionID)
            claimed.delete(sessionID)
            return true
          }),
        awaitIdle: () => Effect.void,
      })
      const jobs = yield* Job.make.pipe(Scope.provide(scope), Effect.provideService(Database.Service, database))
      const context = yield* Layer.buildWithScope(
        SubagentJob.layer.pipe(
          Layer.provide(Layer.succeed(SessionExecution.Service, execution)),
          Layer.provide(Layer.succeed(Job.Service, jobs)),
        ),
        scope,
      )
      const subagents = Context.get(context, SubagentJob.Service)
      const recovery = (parent: string, child: Session.ID) => ({
        kind: "subagent" as const,
        parentSessionID: Session.ID.make(parent),
        childSessionID: child,
        agent: "reviewer",
        description: "review",
      })

      yield* subagents.start(recovery("ses_job_cancel_parent", cancelChild))
      yield* Deferred.await(cancelStarted)
      yield* jobs.cancel(cancelChild)
      expect(interrupted.has(cancelChild)).toBe(true)
      expect(interrupts).toEqual([cancelChild])
      expect(claimed.has(cancelChild)).toBe(false)

      // A server shutdown interrupts the job fiber but must not release the child's claim.
      yield* subagents.start(recovery("ses_job_shutdown_parent", shutdownChild))
      yield* Deferred.await(shutdownStarted)
      yield* Scope.close(scope, Exit.void)
      expect(interrupted.has(shutdownChild)).toBe(true)
      expect(interrupts).toEqual([cancelChild])
      expect(claimed.has(shutdownChild)).toBe(true)
    }),
  )
})
