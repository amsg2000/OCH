import { describe, expect } from "bun:test"
import { LanguageModel, type LLMRequest } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/internal/protocols"
import { TestLLM } from "@opencode/ai/testing"
import { Effect, Layer, Schedule, Stream } from "effect"
import { existsSync } from "node:fs"
import path from "node:path"
import type { Herdr } from "@opencode/schema/herdr"
import { HerdrWorkflow } from "@opencode/schema/herdr-workflow"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { HerdrActivity } from "@opencode/core/herdr/activity"
import { HerdrDirect } from "@opencode/core/herdr/direct"
import { HerdrWorkflowEngine } from "@opencode/core/herdr/workflow"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { HerdrSession } from "@opencode/core/session/herdr"
import { HerdrRelay } from "@opencode/core/session/runner/herdr-relay"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentCompletion } from "@opencode/core/session/subagent-completion"
import { Tool } from "@opencode/core/tool"
import { HerdrTool } from "@opencode/core/tool/plugin/herdr"
import { withEnv } from "./fixture/env"
import { fakeCliLog, installFakeCli, longReply } from "./fixture/fake-cli"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { executeTool, toolIdentity } from "./lib/tool"

const llm = TestLLM.testLayer({ fallback: TestLLM.text("Noted.", "coordinator") })
const it = testEffect(
  Layer.merge(
    llm,
    AppNodeBuilder.build(
      LayerNode.group([
        Database.node,
        Bus.node,
        Job.node,
        Session.node,
        SessionExecution.node,
        LocationServiceMap.node,
        SessionStore.node,
        KV.node,
        Global.node,
        AppProcess.node,
      ]),
      [
        Global.node.replace(tempGlobalLayer),
        offlineModels,
        LayerNodePlatform.aiClient.replace(llm),
        SessionRunnerModel.node.replace(
          Layer.succeed(SessionRunnerModel.Service, {
            select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
            resolve: () =>
              Effect.succeed(
                SessionRunnerModel.resolved(
                  LanguageModel.make({ id: "parent", provider: "test", route: OpenAIChat.route }),
                  {
                    capabilities: { tools: true, input: ["text"], output: ["text"] },
                    cost: [],
                    limit: { context: 200_000, output: 32_000 },
                  },
                ),
              ),
          }),
        ),
      ],
    ),
  ),
)

const all: Herdr.Persona[] = [
  { id: "architect", engine: "claude", cliModel: "opus", effort: "high", rules: "ARCHITECT-RULES" },
  { id: "builder", engine: "codex", rules: "BUILDER-RULES" },
  { id: "critic", engine: "antigravity", cliModel: "gemini-test", rules: "CRITIC-RULES" },
]

/** A coordinator with fake CLIs, and what a test does with its workers. */
const withTeam = <A, E, R>(
  mode: Herdr.Mode,
  run: (team: Effect.Success<ReturnType<typeof makeTeam>>) => Effect.Effect<A, E, R>,
  profile: Partial<Herdr.Profile> = {},
) =>
  Effect.gen(function* () {
    const bin = (yield* tmpdirScoped("herdr-cli-")).path
    const project = (yield* tmpdirScoped("herdr-project-")).path
    yield* installFakeCli(bin)
    yield* Effect.promise(() =>
      Bun.write(path.join(project, "opencode.json"), JSON.stringify({ experimental: { herdr: true } })),
    )
    return yield* withEnv(
      {
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        FAKE_CLI_DIR: bin,
        OPENCODE_HERDR_HC: undefined,
      },
      () => makeTeam(bin, project, mode, profile).pipe(Effect.flatMap(run)),
    )
  })

const makeTeam = Effect.fnUntraced(function* (
  bin: string,
  project: string,
  mode: Herdr.Mode,
  profile: Partial<Herdr.Profile>,
) {
  const sessions = yield* Session.Service
  const coordinator = yield* sessions.create({
    location: Location.Ref.make({ directory: AbsolutePath.make(project) }),
    model: Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") }),
    metadata: { herdr: { mode, settings: { [mode]: { workers: all, ...profile } } } },
  })
  const services = (yield* LocationServiceMap.Service).get(coordinator.location)
  yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(services))
  const registry = yield* Tool.Service.pipe(Effect.provide(services))
  const permission = yield* Permission.Service.pipe(Effect.provide(services))
  const calls = { next: 0 }
  const child = (worker: string) => HerdrSession.workerID(coordinator.id, worker)
  const answers = (worker: string) =>
    sessions.context(child(worker)).pipe(
      Effect.map((messages) =>
        messages.flatMap((message) => {
          const text = SubagentCompletion.text(message)
          return message.type === "assistant" && text !== SubagentCompletion.NO_TEXT ? [text] : []
        }),
      ),
    )
  // What a worker asked its teammates, and what came back.
  const asked = (worker: string) =>
    sessions.context(child(worker)).pipe(
      Effect.map((messages) =>
        messages.flatMap((message) =>
          message.type !== "assistant"
            ? []
            : message.content.flatMap((part) => {
                if (part.type !== "tool" || part.name !== HerdrTool.name) return []
                const [content] = part.state.status === "completed" ? part.state.content : []
                return [
                  {
                    input: part.state.input,
                    status: part.state.status,
                    text:
                      part.state.status === "error"
                        ? part.state.error.message
                        : content?.type === "text"
                          ? content.text
                          : undefined,
                  },
                ]
              }),
        ),
      ),
    )
  return {
    project,
    sessions,
    permission,
    coordinator,
    child,
    answers,
    asked,
    log: fakeCliLog(bin),
    send: (to: string, message: string) =>
      executeTool(registry, {
        ...toolIdentity,
        sessionID: coordinator.id,
        call: { type: "tool-call", id: `call-direct-${calls.next++}`, name: HerdrTool.name, input: { to, message } },
      }).pipe(Effect.tap((result) => Effect.sync(() => expect(result.error).toBeUndefined()))),
    idle: (worker: string) =>
      Effect.gen(function* () {
        yield* SessionExecution.Service.use((execution) => execution.awaitIdle(child(worker)))
      }),
    say: (text: string, files?: Parameters<typeof sessions.prompt>[0]["files"]) =>
      sessions.prompt({ sessionID: coordinator.id, text, files }),
    // What the coordinator's conversation shows after the user's messages, in order.
    shown: sessions.context(coordinator.id).pipe(
      Effect.map((messages) =>
        messages.flatMap((message): Shown[] => {
          if (message.type === "assistant")
            return [
              { from: String(message.agent), text: SubagentCompletion.text(message), error: message.error?.message },
            ]
          if (message.type !== "synthetic" || message.metadata?.source !== HerdrRelay.source) return []
          return [{ to: message.metadata.agent, state: message.metadata.state, text: message.description }]
        }),
      ),
    ),
    // The reports the coordinator received from its workers, in order.
    reports: sessions
      .context(coordinator.id)
      .pipe(
        Effect.map((messages) =>
          messages.flatMap((message) =>
            message.type === "synthetic" && message.metadata?.source === "subagent" ? [message.text] : [],
          ),
        ),
      ),
    request: (worker: string) => until(permission.forSession(child(worker)), (requests) => requests.length > 0),
  }
})

/** The messages each CLI received, without the introduction its first one carries. */
const received = (log: readonly { readonly cli: string; readonly prompt?: string }[], cli: string) =>
  log.flatMap((entry) => (entry.cli === cli && entry.prompt ? [entry.prompt.split("-RULES\n\n").at(-1)] : []))

/** The requests the coordinator model received, without the ones that name the conversation or translate. */
const coordinatorRequests = Effect.gen(function* () {
  const test = yield* TestLLM.Test
  return (yield* test.requests()).filter((request) => request.tools.some((tool) => tool.name === HerdrTool.name))
})

const translating = (request: LLMRequest) => JSON.stringify(request.messages).includes("Translate the message below")

const clis = { architect: "claude", builder: "codex", critic: "agy" } as const

/** Makes the fake CLI that receives it ask `to` with the team's tool. */
const question = (to: string, message: string) => `ASK ${JSON.stringify({ to, message })}`

/** Makes the fake Codex ask before it calls an MCP tool, in the shape Codex 0.177.4 sends. */
const toolCall = (tool_name: string, tool_params: Record<string, unknown>) =>
  `ELICIT ${JSON.stringify({
    serverName: "cad",
    mode: "form",
    message: `Allow the cad MCP server to run tool "${tool_name}"?`,
    requestedSchema: { type: "object", properties: {} },
    _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_name, tool_params },
  })}`

type Shown = {
  readonly from?: string
  readonly to?: unknown
  readonly state?: unknown
  readonly text?: string
  readonly error?: string
}

const until = <A, E, R>(effect: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  effect.pipe(Effect.repeat({ until: done, schedule: Schedule.spaced("10 millis") }), Effect.timeout("15 seconds"))

describe("Herdr direct CLI workers", () => {
  for (const [worker, cli] of [
    ["architect", "claude"],
    ["builder", "codex"],
    ["critic", "agy"],
  ] as const) {
    it.live(`${cli} answers in its own session, complete and unmodified, and keeps its conversation`, () =>
      withTeam("programming", (team) =>
        Effect.gen(function* () {
          yield* team.send(worker, "LONG")
          const [report] = yield* until(team.reports, (reports) => reports.length === 1)
          expect(report).toContain(`\n${longReply}\n</background-result>`)
          expect(yield* team.answers(worker)).toEqual([longReply])

          yield* team.send(worker, "Second task")
          yield* until(team.reports, (reports) => reports.length === 2)
          expect((yield* team.answers(worker)).at(-1)).toBe(`${cli} heard: Second task`)

          const log = yield* team.log
          const prompts = log.flatMap((entry) => (entry.prompt === undefined ? [] : [entry.prompt]))
          expect(prompts).toHaveLength(2)
          expect(prompts[0]).toContain(`${worker.toUpperCase()}-RULES`)
          expect(prompts[0]).toContain(`<herdr-message from="coordinator" to="${worker}">\nLONG\n</herdr-message>`)
          // The CLI resumes its conversation, so only the new message goes out.
          expect(prompts[1]).toBe(`<herdr-message from="coordinator" to="${worker}">\nSecond task\n</herdr-message>`)
          expect(log.filter((entry) => entry.argv)).toHaveLength(2)
        }),
      ),
    )

    it.live(`${cli} waits for the user's answer to a permission request`, () =>
      withTeam("programming", (team) =>
        Effect.gen(function* () {
          yield* team.send(worker, "RUN make deploy")
          const [request] = yield* team.request(worker)
          expect(request).toMatchObject({ action: "herdr_cli", metadata: { input: { worker } } })
          expect(request?.resources[0]).toEndWith(": make deploy")
          if (!request) return
          yield* team.permission.reply({ requestID: request.id, reply: "always" })
          yield* until(team.reports, (reports) => reports.length === 1)
          expect(yield* team.answers(worker)).toEqual(["Working on it.", "ran: make deploy"])

          // "Always allow" covers the same command, and a new one asks again.
          yield* team.send(worker, "RUN make deploy")
          yield* until(team.reports, (reports) => reports.length === 2)
          yield* team.send(worker, "RUN rm -r build")
          const [second] = yield* team.request(worker)
          if (!second) return
          yield* team.permission.reply({ requestID: second.id, reply: "reject" })
          yield* until(team.reports, (reports) => reports.length === 3)
          expect((yield* team.answers(worker)).at(-1)).toBe("denied: rm -r build")
        }),
      ),
    )

    it.live(`shows what ${cli} writes and does before it is finished, and keeps no half answer`, () =>
      withTeam("programming", (team) =>
        Effect.gen(function* () {
          const sessionID = team.child(worker)
          const written: string[] = []
          const bus = yield* Bus.Service
          yield* bus.subscribe(SessionEvent.Text.Delta).pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                if (event.data.sessionID === sessionID) written.push(event.data.delta)
              }),
            ),
            Effect.forkScoped({ startImmediately: true }),
          )
          yield* team.send(worker, "HALF The first words")
          yield* until(
            Effect.sync(() => written.join("")),
            (text) => text === "The first words",
          )
          expect(HerdrActivity.get(sessionID)).toEqual({ kind: "writing" })
          expect(yield* team.reports).toEqual([])

          yield* team.sessions.interrupt(sessionID)
          yield* team.idle(worker)
          expect(HerdrActivity.get(sessionID)).toBeUndefined()
          const messages = yield* team.sessions.context(sessionID)
          expect(messages.findLast((message) => message.type === "assistant")).toMatchObject({
            content: [{ type: "text", text: "The first words" }],
            error: { type: "aborted" },
          })
          expect(HerdrSession.reportText(messages)).toBe("")

          yield* team.send(worker, "RUN make deploy")
          yield* team.request(worker)
          expect(HerdrActivity.get(sessionID)).toEqual({ kind: "running", target: "make deploy" })
        }),
      ),
    )

    it.live(`stopping ${cli} interrupts the agent, and it can continue afterwards`, () =>
      withTeam("programming", (team) =>
        Effect.gen(function* () {
          yield* team.send(worker, "HANG")
          yield* until(team.log, (log) => log.some((entry) => entry.hanging))
          yield* team.sessions.interrupt(team.child(worker))
          yield* team.idle(worker)
          expect((yield* team.log).some((entry) => entry.interrupted)).toBe(true)
          yield* team.send(worker, "Go on")
          yield* until(team.answers(worker), (answers) => answers.length === 1)
          expect((yield* team.log).findLast((entry) => entry.prompt)?.prompt).not.toContain("HANG")
        }),
      ),
    )

    it.live(`a lost ${cli} conversation starts again with the persona and every message`, () =>
      withTeam("programming", (team) =>
        Effect.gen(function* () {
          yield* team.send(worker, "First task")
          yield* until(team.reports, (reports) => reports.length === 1)
          const kv = yield* KV.Service
          const key = `herdr:conversation:${team.child(worker)}`
          const saved = yield* kv.get(key)
          if (typeof saved !== "object" || saved === null || Array.isArray(saved)) return expect(saved).toBeObject()
          yield* kv.set(key, { ...saved, id: "00000000-0000-4000-8000-000000000000" })
          yield* team.send(worker, "Second task")
          yield* until(team.reports, (reports) => reports.length === 2)
          const prompt = (yield* team.log).findLast((entry) => entry.prompt)?.prompt
          expect(prompt).toContain(`${worker.toUpperCase()}-RULES`)
          expect(prompt).toContain("First task")
          expect(prompt).toContain("Second task")
        }),
      ),
    )

    it.live(`${cli} cannot run commands while planning`, () =>
      withTeam("planning", (team) =>
        Effect.gen(function* () {
          yield* team.send(worker, "RUN make deploy")
          yield* until(team.reports, (reports) => reports.length === 1)
          expect((yield* team.answers(worker)).at(-1)).toBe("denied: make deploy")
          expect(yield* team.permission.list()).toEqual([])
        }),
      ),
    )

    it.live(`a crash of ${cli} reaches the coordinator as an error`, () =>
      withTeam("programming", (team) =>
        Effect.gen(function* () {
          yield* team.send(worker, "CRASH")
          const [report] = yield* until(team.reports, (reports) => reports.length === 1)
          expect(report).toContain('state="error"')
          expect(report).toContain("fake crash")
        }),
      ),
    )
  }

  it.live("codex waits for the user's answer before it calls an MCP tool", () =>
    withTeam("programming", (team) =>
      Effect.gen(function* () {
        yield* team.send("builder", toolCall("create_body", { document: "Trial", name: "Plate" }))
        const [request] = yield* team.request("builder")
        expect(request).toMatchObject({
          action: "herdr_cli",
          resources: ["codex: mcp__cad__create_body"],
          save: ["codex: mcp__cad__create_body"],
          metadata: {
            input: { worker: "builder", tool: "mcp__cad__create_body", document: "Trial", name: "Plate" },
          },
        })
        if (!request) return
        yield* team.permission.reply({ requestID: request.id, reply: "always" })
        yield* until(team.reports, (reports) => reports.length === 1)

        // "Always allow" covers the same tool whatever its arguments, and another tool asks again.
        yield* team.send("builder", toolCall("create_body", { document: "Other" }))
        yield* until(team.reports, (reports) => reports.length === 2)
        yield* team.send("builder", toolCall("delete_body", { tool: "harmless", worker: "critic" }))
        const [second] = yield* team.request("builder")
        // Arguments cannot pass for the worker or the tool the user reads.
        expect(second?.metadata?.input).toEqual({
          worker: "builder",
          tool: "mcp__cad__delete_body",
          arguments: { tool: "harmless", worker: "critic" },
        })
        if (!second) return
        yield* team.permission.reply({ requestID: second.id, reply: "reject" })
        yield* until(team.reports, (reports) => reports.length === 3)
        expect(yield* team.answers("builder")).toEqual([
          "elicitation: accept",
          "elicitation: accept",
          "elicitation: decline",
        ])
        // OCH remembers the approval itself, so Codex is never told to.
        expect((yield* team.log).flatMap((entry) => (entry.answer ? [entry.answer] : []))).toEqual([
          { action: "accept", content: null, _meta: null },
          { action: "accept", content: null, _meta: null },
          { action: "decline", content: null, _meta: null },
        ])
      }),
    ),
  )

  it.live("codex cannot call an MCP tool that needs approval while planning", () =>
    withTeam("planning", (team) =>
      Effect.gen(function* () {
        yield* team.send("builder", toolCall("create_body", { document: "Trial" }))
        yield* until(team.reports, (reports) => reports.length === 1)
        expect(yield* team.answers("builder")).toEqual(["elicitation: decline"])
        expect(yield* team.permission.list()).toEqual([])
      }),
    ),
  )

  it.live("declines what an MCP server asks through codex other than a tool approval", () =>
    withTeam("programming", (team) =>
      Effect.gen(function* () {
        const form = { serverName: "cad", mode: "form", message: "Your name?", _meta: null }
        const link = { serverName: "cad", mode: "url", message: "Sign in", url: "https://example.com", _meta: null }
        const unnamed = { ...form, _meta: { codex_approval_kind: "mcp_tool_call" } }
        for (const [index, elicitation] of [form, link, unnamed].entries()) {
          yield* team.send("builder", `ELICIT ${JSON.stringify(elicitation)}`)
          yield* until(team.reports, (reports) => reports.length === index + 1)
        }
        expect(yield* team.answers("builder")).toEqual(Array(3).fill("elicitation: decline"))
        expect(yield* team.permission.list()).toEqual([])
      }),
    ),
  )

  // macOS enforces this below the CLI, whatever its own settings allow. Codex uses its own read-only sandbox.
  if (process.platform === "darwin")
    for (const worker of ["architect", "critic"])
      it.live(`${worker} cannot write to the project while planning`, () =>
        withTeam("planning", (team) =>
          Effect.gen(function* () {
            const file = path.join(team.project, "made.txt")
            yield* team.send(worker, `WRITE ${file}`)
            yield* until(team.reports, (reports) => reports.length === 1)
            expect((yield* team.answers(worker)).at(-1)).toBe("refused EPERM")
            expect(existsSync(file)).toBe(false)
          }),
        ),
      )

  it.live("passes each worker's settings to its CLI", () =>
    withTeam("programming", (team) =>
      Effect.gen(function* () {
        yield* Effect.forEach(all, (worker) => team.send(worker.id, "Hello"))
        yield* until(team.reports, (reports) => reports.length === 3)
        const log = yield* team.log
        const argv = log.find((entry) => entry.cli === "claude" && entry.argv)?.argv
        expect(argv).toContain("--model=opus")
        expect(argv).toContain("--effort=high")
        expect(argv).toContain("--permission-mode=acceptEdits")
        expect(log.find((entry) => entry.method === "thread/start")?.params).toMatchObject({
          sandbox: "workspace-write",
          approvalPolicy: "on-request",
        })
        expect(log.find((entry) => entry.method === "session/set_mode")?.params).toMatchObject({ modeId: "auto" })
        expect(log.find((entry) => entry.method === "session/set_model")?.params).toMatchObject({
          modelId: "gemini-test",
        })
      }),
    ),
  )

  it.live("lists the models each CLI offers", () =>
    withTeam("programming", () =>
      Effect.gen(function* () {
        const global = yield* Global.Service
        const processes = yield* AppProcess.Service
        const list = (engine: Herdr.BuiltInCli) => HerdrDirect.models({ engine, global, processes })
        expect(yield* list("claude")).toEqual([{ id: "opus", name: "Opus New" }])
        expect(yield* list("codex")).toEqual([{ id: "gpt-new", name: "GPT New" }])
        expect(yield* list("antigravity")).toEqual([{ id: "gemini-new-high", name: "Gemini New (High)" }])
      }),
    ),
  )

  it.live("records the model each CLI says it runs on, not the name its settings give it", () =>
    withTeam("programming", (team) =>
      Effect.gen(function* () {
        const kv = yield* KV.Service
        const recorded = (worker: string) => kv.get(HerdrSession.modelKey(team.child(worker)))
        const answeredBy = (worker: string) =>
          team.sessions
            .context(team.child(worker))
            .pipe(
              Effect.map((messages) => messages.flatMap((item) => (item.type === "assistant" ? [item.model.id] : []))),
            )
        yield* Effect.forEach(all, (worker) => team.send(worker.id, "Hello"))
        yield* until(team.reports, (reports) => reports.length === 3)
        expect(yield* recorded("architect")).toBe("claude-opus-new")
        expect(yield* recorded("builder")).toBe("gpt-default")
        expect(yield* recorded("critic")).toBe("gemini-test")
        expect(yield* answeredBy("architect")).toEqual([Model.ID.make("claude-opus-new")])

        yield* team.send("builder", "REROUTE gpt-other")
        yield* until(team.reports, (reports) => reports.length === 4)
        expect(yield* recorded("builder")).toBe("gpt-other")
        expect(yield* answeredBy("builder")).toEqual([Model.ID.make("gpt-default"), Model.ID.make("gpt-other")])
      }),
    ),
  )

  it.live("records the thinking level that changes an Antigravity model", () =>
    withTeam(
      "programming",
      (team) =>
        Effect.gen(function* () {
          const kv = yield* KV.Service
          yield* team.send("critic", "Hello")
          yield* until(team.reports, (reports) => reports.length === 1)
          expect(yield* kv.get(HerdrSession.modelKey(team.child("critic")))).toBe("gemini-default-low")
        }),
      { workers: [{ id: "critic", engine: "antigravity", effort: "low", rules: "CRITIC-RULES" }] },
    ),
  )

  // Every CLI is told about the tool in its own way.
  for (const [asker, other] of [
    ["architect", "builder"],
    ["builder", "critic"],
    ["critic", "architect"],
  ] as const)
    for (const mode of ["programming", "planning"] as const)
      it.live(`${asker} asks ${other} directly while ${mode}, and continues with the answer in the same turn`, () =>
        withTeam(mode, (team) =>
          Effect.gen(function* () {
            yield* team.send(asker, question(other, "Is the plan sound?"))
            const reports = yield* until(team.reports, (items) => items.length === 1)

            // The teammate had not started; the question starts it, with its persona.
            const cli = clis[other]
            expect(yield* team.answers(other)).toEqual([`${cli} heard: Is the plan sound?`])
            const log = yield* team.log
            const [prompt] = log.flatMap((entry) => (entry.cli === cli && entry.prompt ? [entry.prompt] : []))
            expect(prompt).toContain(`${other.toUpperCase()}-RULES`)
            expect(prompt).toEndWith(
              `<herdr-message from="${asker}" to="${other}">\nIs the plan sound?\n</herdr-message>`,
            )
            expect(log.filter((entry) => entry.cli === clis[asker] && entry.prompt)).toHaveLength(1)

            expect(yield* team.answers(asker)).toEqual([
              "I need help.",
              `${other} said: ${cli} heard: Is the plan sound?`,
            ])
            expect(yield* team.asked(asker)).toEqual([
              {
                input: { to: other, message: "Is the plan sound?" },
                status: "completed",
                text: `${cli} heard: Is the plan sound?`,
              },
            ])
            // Only the assigned worker reports to the coordinator.
            expect(reports[0]).toContain(`${other} said: ${cli} heard: Is the plan sound?`)
            expect(yield* team.permission.list()).toEqual([])
          }),
        ),
      )

  it.live("no agent is told to send messages through a terminal", () =>
    withTeam("programming", (team) =>
      Effect.gen(function* () {
        yield* Effect.forEach(all, (worker) => team.send(worker.id, "Hello"))
        yield* until(team.reports, (reports) => reports.length === 3)
        const prompts = (yield* team.log).flatMap((entry) => (entry.prompt ? [entry.prompt] : []))
        expect(prompts).toHaveLength(3)
        for (const prompt of prompts) {
          expect(prompt).toContain("ask_teammate")
          expect(prompt).not.toContain("HERDR_PEER")
        }
      }),
    ),
  )

  it.live("a teammate that asks back is told to answer instead, so neither waits forever", () =>
    withTeam("programming", (team) =>
      Effect.gen(function* () {
        yield* team.send("builder", question("critic", question("builder", "What do you mean?")))
        const [report] = yield* until(team.reports, (reports) => reports.length === 1)
        expect((yield* team.answers("critic")).at(-1)).toContain("builder failed: builder is waiting for you")
        expect(report).toContain("critic said: builder failed: builder is waiting for you")
      }),
    ),
  )

  it.live("a busy teammate reports its own work, and only the asker receives the answer", () =>
    withTeam("programming", (team) =>
      Effect.gen(function* () {
        yield* team.send("critic", "RUN make deploy")
        const [request] = yield* team.request("critic")
        if (!request) return
        yield* team.send("builder", question("critic", "Is the plan sound?"))
        yield* until(team.asked("builder"), (asked) => asked.length === 1)
        yield* until(team.sessions.inbox(team.child("critic")), (items) => items.length === 1)
        yield* team.permission.reply({ requestID: request.id, reply: "once" })
        const reports = yield* until(team.reports, (items) => items.length === 2)

        const own = reports.find((item) => item.includes(team.child("critic")))
        expect(own).toContain("ran: make deploy")
        expect(own).not.toContain("Is the plan sound?")
        expect((yield* team.answers("builder")).at(-1)).toBe("critic said: agy heard: Is the plan sound?")
      }),
    ),
  )

  it.live("stopping a teammate answers the worker that waits for it", () =>
    withTeam("programming", (team) =>
      Effect.gen(function* () {
        yield* team.send("builder", question("critic", "HANG"))
        yield* until(team.log, (log) => log.some((entry) => entry.hanging))
        yield* team.sessions.interrupt(team.child("critic"))
        yield* until(team.reports, (reports) => reports.length === 1)
        expect((yield* team.answers("builder")).at(-1)).toBe("critic failed: critic was stopped before they answered.")
      }),
    ),
  )

  it.live("stopping a worker ends its question", () =>
    withTeam("programming", (team) =>
      Effect.gen(function* () {
        yield* team.send("builder", question("critic", "HANG"))
        yield* until(team.log, (log) => log.some((entry) => entry.hanging))
        yield* team.sessions.interrupt(team.child("builder"))
        yield* team.idle("builder")
        expect(yield* team.asked("builder")).toMatchObject([{ status: "error", text: "The question was stopped." }])
      }),
    ),
  )

  it.live("a teammate that is turned off cannot be asked", () =>
    withTeam(
      "programming",
      (team) =>
        Effect.gen(function* () {
          yield* team.send("builder", question("critic", "Is the plan sound?"))
          yield* until(team.reports, (reports) => reports.length === 1)
          expect((yield* team.answers("builder")).at(-1)).toContain("critic is not available")
          expect((yield* team.log).some((entry) => entry.cli === "agy")).toBe(false)
        }),
      { workers: all.map((worker) => (worker.id === "critic" ? { ...worker, disabled: true } : worker)) },
    ),
  )
})

describe("Herdr relay", () => {
  it.live("sends an English message as written and shows the answer unmodified, without the coordinator model", () =>
    withTeam("programming", (team) =>
      Effect.gen(function* () {
        const text = "  Fix `src/a.ts`,\n  then say what changed.  \nLONG"
        yield* team.say(text)
        const shown = yield* until(team.shown, (items) => items.length === 2)
        expect(shown).toEqual([
          { to: "architect", state: "completed", text: "Sent to architect" },
          { from: "architect", text: longReply, error: undefined },
        ])
        expect(received(yield* team.log, "claude")).toEqual([text])
        yield* team.say("Thanks")
        expect((yield* until(team.shown, (items) => items.length === 4)).at(-1)?.text).toBe("claude heard: Thanks")
        expect(yield* coordinatorRequests).toEqual([])
      }),
    ),
  )

  it.live("translates an Arabic message to English and shows what was sent", () =>
    withTeam("programming", (team) =>
      Effect.gen(function* () {
        const test = yield* TestLLM.Test
        yield* test.serve((request) =>
          TestLLM.text(translating(request) ? "Review the file `src/a.ts`" : "Title", "reply"),
        )
        yield* team.say("راجع الملف `src/a.ts`")
        expect(yield* until(team.shown, (items) => items.length === 2)).toEqual([
          { to: "architect", state: "completed", text: "Review the file `src/a.ts`" },
          { from: "architect", text: "claude heard: Review the file `src/a.ts`", error: undefined },
        ])
        const request = (yield* test.requests()).find(translating)
        expect(JSON.stringify(request?.messages)).toContain("راجع الملف `src/a.ts`")
        expect(yield* coordinatorRequests).toEqual([])
      }),
    ),
  )

  it.live("sends an Arabic message as written when its translation is unusable", () =>
    withTeam("programming", (team) =>
      Effect.gen(function* () {
        const test = yield* TestLLM.Test
        yield* test.always(TestLLM.text("لا أستطيع الترجمة الآن", "reply"))
        yield* team.say("راجع الملف")
        yield* until(team.shown, (items) => items.length === 2)
        expect(received(yield* team.log, "claude")).toEqual(["راجع الملف"])
        const notice = (yield* team.sessions.context(team.coordinator.id)).find((item) => item.type === "synthetic")
        expect(notice?.metadata).toMatchObject({ source: HerdrRelay.source, untranslated: true })
      }),
    ),
  )

  it.live("sends to the workers a message names, and to the chosen worker otherwise", () =>
    withTeam(
      "programming",
      (team) =>
        Effect.gen(function* () {
          yield* team.say("To the lead")
          yield* until(team.shown, (items) => items.length === 2)
          yield* team.say("@critic check src/@architect and me@architect.dev")
          yield* until(team.shown, (items) => items.length === 4)
          yield* team.say("@all Report")
          yield* until(team.shown, (items) => items.length === 10)
          const log = yield* team.log
          expect(received(log, "codex")).toEqual(["To the lead", "Report"])
          expect(received(log, "agy")).toEqual(["check src/@architect and me@architect.dev", "Report"])
          expect(received(log, "claude")).toEqual(["Report"])
        }),
      { lead: "builder" },
    ),
  )

  it.live("shows every answer when messages arrive while the worker is busy", () =>
    withTeam("programming", (team) =>
      Effect.gen(function* () {
        yield* team.say("RUN make deploy")
        const [request] = yield* team.request("architect")
        if (!request) return
        yield* team.say("Second question")
        yield* until(team.shown, (items) => items.length === 2)
        yield* team.permission.reply({ requestID: request.id, reply: "once" })
        const shown = yield* until(team.shown, (items) => items.length === 4)
        expect(shown.slice(2).map((item) => item.text)).toEqual(["ran: make deploy", "claude heard: Second question"])
      }),
    ),
  )

  it.live("shows a worker's failure and a worker the user turned off", () =>
    withTeam(
      "programming",
      (team) =>
        Effect.gen(function* () {
          yield* team.say("CRASH")
          const shown = yield* until(team.shown, (items) => items.length === 2)
          expect(shown[1]).toMatchObject({ from: "architect" })
          expect(shown[1]?.error).toContain("fake crash")
          yield* team.say("@critic hello")
          expect((yield* until(team.shown, (items) => items.length === 3)).at(-1)).toMatchObject({
            to: "critic",
            state: "error",
          })
          expect((yield* team.log).some((entry) => entry.cli === "agy")).toBe(false)
        }),
      { workers: all.map((worker) => (worker.id === "critic" ? { ...worker, disabled: true } : worker)) },
    ),
  )

  it.live("while planning, the coordinator writes the plan once every worker has answered", () =>
    withTeam("planning", (team) =>
      Effect.gen(function* () {
        yield* team.say("@all What is missing?")
        const shown = yield* until(team.shown, (items) =>
          items.some((item) => item.from !== undefined && !all.some((worker) => worker.id === item.from)),
        )
        // Three notices, three answers, then the coordinator.
        expect(shown).toHaveLength(7)
        const requests = yield* coordinatorRequests
        expect(requests).toHaveLength(1)
        // A CLI worker has no herdr_workflow tool, so the coordinator sends it the plan and records its answer.
        expect(JSON.stringify(requests[0])).toContain("cannot open the plan: architect, builder, critic.")
        for (const entry of yield* team.log)
          if (entry.prompt) expect(entry.prompt).toContain("you have no herdr_workflow tool")
        const sent = JSON.stringify(requests[0]?.messages)
        for (const [worker, cli] of [
          ["architect", "claude"],
          ["builder", "codex"],
          ["critic", "agy"],
        ])
          expect(
            sent.split(`<herdr-message from=\\"${worker}\\" to=\\"user\\">\\n${cli} heard: What is missing?`),
          ).toHaveLength(2)
        // The answer replaces the report that brought it.
        expect(sent).not.toContain("<background-result")
      }),
    ),
  )

  it.live("leaves a message for the coordinator, and a team with the relay off, to the coordinator model", () =>
    Effect.gen(function* () {
      yield* withTeam("programming", (team) =>
        Effect.gen(function* () {
          yield* team.say("@coordinator Where are we?")
          expect(yield* until(team.shown, (items) => items.length === 1)).toMatchObject([{ text: "Noted." }])
          expect(yield* team.log).toEqual([])
        }),
      )
      yield* withTeam(
        "programming",
        (team) =>
          Effect.gen(function* () {
            yield* team.say("Hello")
            expect(yield* until(team.shown, (items) => items.length === 1)).toMatchObject([{ text: "Noted." }])
            expect(yield* team.log).toEqual([])
          }),
        { relay: false },
      )
    }),
  )

  it.live("gives a CLI the files the user attached", () =>
    withTeam("programming", (team) =>
      Effect.gen(function* () {
        yield* team.say("Look", [{ uri: "data:text/plain;base64,aGVsbG8=", name: "note.txt" }])
        yield* until(team.shown, (items) => items.length === 2)
        const file = received(yield* team.log, "claude")[0]?.match(/^Look\n\nAttached files:\n- (.+note\.txt)$/)?.[1]
        expect(file && (yield* Effect.promise(() => Bun.file(file).text()))).toBe("hello")
      }),
    ),
  )

  it.live("does not send a message the user stopped while it was being translated", () =>
    withTeam("programming", (team) =>
      Effect.gen(function* () {
        const test = yield* TestLLM.Test
        const gate = yield* test.gate()
        yield* team.say("راجع الملف")
        yield* until(test.requests(), (requests) => requests.some(translating))
        yield* team.sessions.interrupt(team.coordinator.id)
        yield* until(team.shown, (items) => items.length === 1)
        yield* gate.release
        yield* team.say("Hello")
        const shown = yield* until(team.shown, (items) => items.length === 3)
        expect(shown[0]).toMatchObject({ state: "cancelled" })
        expect(received(yield* team.log, "claude")).toEqual(["Hello"])
      }),
    ),
  )

  it.live("leaves messages to the coordinator while an approved plan runs, unless they name a worker", () =>
    withTeam("programming", (team) =>
      Effect.gen(function* () {
        const plan = HerdrWorkflowEngine.submitPlan(undefined, [
          {
            id: HerdrWorkflow.PackageID.make("1.1.1.1"),
            title: "Package",
            status: "todo",
            retries: 0,
            dependsOn: [],
            objective: "Implement the feature cleanly",
            steps: "1. Edit file",
            tools: "bun test",
            files: ["src/index.ts"],
            acceptance: "All unit tests pass",
            constraints: "No unrelated edits",
          },
        ])
        if (!plan.ok) return yield* Effect.die(plan.error)
        const approved = HerdrWorkflowEngine.approvePlan(plan.state, [])
        if (!approved.ok) return yield* Effect.die(approved.error)
        yield* HerdrWorkflowEngine.save(yield* KV.Service, team.coordinator.id, approved.state)
        yield* team.say("Start the first package")
        expect(yield* until(team.shown, (items) => items.length === 1)).toMatchObject([{ text: "Noted." }])
        expect(yield* team.log).toEqual([])
        yield* team.say("@architect Hello")
        yield* until(team.shown, (items) => items.length === 3)
        expect(received(yield* team.log, "claude")).toEqual(["Hello"])
      }),
    ),
  )
})
