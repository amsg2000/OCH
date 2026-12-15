import { describe, expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { Agent } from "@opencode/core/agent"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Flag } from "@opencode/core/flag"
import { HerdrWorkflowEngine } from "@opencode/core/herdr/workflow"
import { Instance } from "@opencode/core/instance/service"
import { KV } from "@opencode/core/kv"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { Money } from "@opencode/schema/money"
import { Global } from "@opencode/util/global"
import { Context, Effect, Layer, Stream } from "effect"
import path from "node:path"
import { TestAI, TestLLM } from "../../ai/src/testing"
import { tempGlobalLayer } from "../../core/test/fixture/global"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const opencode = Provider.ID.opencode
const usd = Money.USDPerMillionTokens.make
const price = (value: number) => ({
  input: usd(value),
  output: usd(value),
  cache: { read: usd(0), write: usd(0) },
})

const plan = `##### 1.1.1.1 First
- Status: done
- Objective: One
- Steps: Edit it

##### 1.1.1.2 Second
- Status: todo
- Objective: Two
- Steps: Edit it too
`

// The production router over a real folder and ripgrep, with a deterministic AI transport.
const serve = Effect.fn(function* (
  files: Record<string, string>,
  options: { flags?: string; answer?: (model: string, prompt: string) => string } = {},
) {
  const config = yield* tmpdirScoped("opencode-herdr-import-config-")
  const project = yield* tmpdirScoped("opencode-herdr-import-")
  yield* Effect.promise(() =>
    Promise.all(Object.entries(files).map(([file, text]) => Bun.write(path.join(project.path, file), text))),
  )
  const asked: string[] = []
  const transport = TestAI.layer({
    stream: (request) => {
      const model = String(request.model.id)
      asked.push(model)
      return Stream.fromIterable(
        TestLLM.text(options.answer?.(model, JSON.stringify(request.messages)) ?? "no answer", "answer"),
      )
    },
    // The import reads through agent sessions, never through bare generation.
    generate: () => Effect.die(new Error("unexpected generate")),
  })
  const { handler, context } = yield* ServerFetch.makeWithContext(
    {
      app: { version: "test" },
      database: { path: ":memory:" },
      config: { directory: config.path, content: "{}", project: false },
      models: { fetch: false },
      fs: { filewatcher: false },
    },
    {
      overrides: [
        LayerNodePlatform.aiClient.replace(transport),
        PluginSupervisor.node.replace(Layer.empty),
        Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.void })),
        Global.node.replace(tempGlobalLayer),
      ],
    },
  ).pipe(Effect.provideService(Flag.Overrides, options.flags ?? "herdr"))
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
      preconnect: fetch.preconnect,
    }),
  })
  const sessions = Context.get(context, Session.Service)
  const instances = Context.get(context, Instance.Service)
  // Loads two free models and a paid one in the folder's Location.
  const load = Effect.gen(function* () {
    const created = yield* Effect.promise(() => api.session.create({ location: { directory: project.path } }))
    const session = yield* sessions.get(Session.ID.make(created.id))
    yield* Effect.gen(function* () {
      const agents = yield* Agent.Service
      yield* agents.transform((editor) =>
        editor.update(Agent.ID.make("explore"), (agent) => {
          agent.system = "Explore"
        }),
      )
      const providers = yield* Provider.Service
      yield* providers.transform((editor) => {
        editor.update(opencode, (provider) => {
          provider.package = "@opencode/ai/providers/openai"
          provider.activation = "enabled"
          provider.settings = { ...provider.settings, apiKey: "test" }
        })
        for (const id of ["free-a", "free-b", "paid"])
          editor.models.update(opencode, Model.ID.make(id), (candidate) => {
            candidate.cost = [price(id === "paid" ? 3 : 0)]
          })
      })
    }).pipe(instances.provide(session))
  })
  const send = (directory = project.path, model?: { providerID: string; id: string }) =>
    Effect.promise(async () => {
      const response = await handler(
        new Request("http://opencode.local/api/experimental/herdr/project/import", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            directory,
            model,
            membership: {
              mode: "programming",
              settings: { programming: { workers: [{ id: "implementer", engine: "opencode" }] } },
            },
          }),
        }),
      )
      return { status: response.status, body: await response.json() }
    })
  const titles = Effect.promise(() => api.session.list()).pipe(
    Effect.map((page) =>
      page.data.map((item) => item.title).filter((title) => /^(Imported plan|Reading the old plan)/.test(title ?? "")),
    ),
  )
  return { api, asked, load, send, titles, project: project.path, kv: Context.get(context, KV.Service) }
})

describe("Herdr project import", () => {
  it.live("imports an ignored agent folder without a model, once, and leaves the files alone", () =>
    Effect.gen(function* () {
      const files = {
        ".ignore": "agent/\n",
        "README.md": "# Readme\n",
        "node_modules/x/Plan.md": plan.repeat(3),
        "agent/Plan.md": plan,
        "agent/reports/1.1.1.1.md": "VERDICT: PASS",
        "agent/reports/1.1.1.md": "Feature report",
        "agent/reports/1.1.1.1-summary.md": "Not a report",
      }
      const server = yield* serve(files)
      const first = yield* server.send()

      expect(first.body).toMatchObject({ plan: "agent/Plan.md", packages: 2, reports: 1, notes: 1, existing: false })
      expect(first.status).toBe(200)
      expect(server.asked).toEqual([])

      const state = yield* HerdrWorkflowEngine.load(server.kv, Session.ID.make(first.body.sessionID))
      expect(state?.approved).toBeUndefined()
      expect(state?.imported?.plan).toBe("agent/Plan.md")

      const second = yield* server.send()
      expect(second.body).toMatchObject({ sessionID: first.body.sessionID, existing: true })
      expect(yield* server.titles).toHaveLength(1)

      for (const [file, text] of Object.entries(files))
        expect(yield* Effect.promise(() => Bun.file(path.join(server.project, file)).text())).toBe(text)
    }).pipe(Effect.scoped),
  )

  it.live("lets the next free model read another format when the first one fails", () =>
    Effect.gen(function* () {
      const server = yield* serve(
        { "docs/roadmap.md": "# Roadmap\n- [x] Login page\n- [ ] Search\n", "docs/status.md": "Login is done." },
        {
          answer: (model, prompt) => {
            if (model !== "free-b") return "I cannot do that."
            if (prompt.includes("docs/status.md"))
              return '```json\n{"plan":"docs/roadmap.md","reports":["docs/status.md","../outside.md"]}\n```'
            const task = { objective: "", steps: "", files: [], acceptance: "" }
            return JSON.stringify({
              packages: [
                { ...task, title: "Login page", done: true },
                { ...task, title: "Search", done: false },
              ],
            })
          },
        },
      )
      yield* server.load
      const result = yield* server.send()

      expect(result.body).toMatchObject({
        plan: "docs/roadmap.md",
        packages: 2,
        reports: 0,
        notes: 1,
        model: { providerID: "opencode", id: "free-b" },
      })
      // The model that answered is asked first the next time, and a paid model never is.
      expect(server.asked).toEqual(["free-a", "free-b", "free-b"])
      const state = yield* HerdrWorkflowEngine.load(server.kv, Session.ID.make(result.body.sessionID))
      // The reading sessions are gone, and the coordinator was not started.
      expect(yield* server.titles).toHaveLength(1)
      const messages = yield* Effect.promise(() => server.api.message.list({ sessionID: result.body.sessionID }))
      expect(messages.data).toEqual([])
      expect(state?.packages.map((pkg) => [String(pkg.id), pkg.title, pkg.status])).toEqual([
        ["1.1.1.1", "Login page", "done"],
        ["1.1.1.2", "Search", "todo"],
      ])
    }).pipe(Effect.scoped),
  )

  it.live("says why an import failed and leaves no session behind", () =>
    Effect.gen(function* () {
      const server = yield* serve({ "notes.md": "# Ideas\n" })
      const unloaded = yield* server.send()
      expect(unloaded.status).toBe(503)
      expect(unloaded.body).toMatchObject({ service: "herdr models" })

      yield* server.load
      const silent = yield* server.send()
      expect(silent.status).toBe(503)
      expect(silent.body.message).toContain("No usable answer from free-a, free-b")
      expect(server.asked).toEqual(["free-a", "free-b"])

      expect((yield* server.send(path.join(server.project, "missing"))).status).toBe(400)
      expect(yield* server.titles).toEqual([])
    }).pipe(Effect.scoped),
  )

  it.live("asks only the model the user chose", () =>
    Effect.gen(function* () {
      const server = yield* serve(
        { "tasks.txt": "Build search" },
        {
          answer: (model, prompt) => {
            if (model !== "paid") return "no"
            if (prompt.includes("`reports` are files")) return '{"plan":"tasks.txt","reports":[]}'
            return '{"packages":[{"title":"Build search","objective":"","steps":"","files":[],"acceptance":"","done":false}]}'
          },
        },
      )
      yield* server.load
      const paid = { providerID: "opencode", id: "paid" }
      const result = yield* server.send(undefined, paid)
      expect(result.body).toMatchObject({ plan: "tasks.txt", packages: 1, model: paid })
      expect(server.asked).toEqual(["paid", "paid"])

      // A chosen model that cannot answer is not replaced by another.
      const failed = yield* server.send(undefined, { providerID: "opencode", id: "free-b" })
      expect(failed.status).toBe(503)
      expect(server.asked).toEqual(["paid", "paid", "free-b"])

      const missing = yield* server.send(undefined, { providerID: "opencode", id: "gone" })
      expect(missing.body).toMatchObject({ service: "herdr models" })
      expect(server.asked).toHaveLength(3)
    }).pipe(Effect.scoped),
  )

  it.live("needs the herdr flag", () =>
    Effect.gen(function* () {
      const server = yield* serve({ "agent/Plan.md": plan }, { flags: "-herdr" })
      const rejected = yield* server.send()
      expect(rejected.status).toBe(400)
      expect(rejected.body).toMatchObject({ message: "Herdr is not enabled." })
      expect(yield* server.titles).toEqual([])
    }).pipe(Effect.scoped),
  )
})
