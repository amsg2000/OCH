import { describe, expect } from "bun:test"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { Deferred, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { HerdrTeamServer } from "@opencode/core/herdr/team-server"
import { it } from "./lib/effect"

const connect = (endpoint: HerdrTeamServer.Endpoint) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const client = new Client({ name: "test", version: "1" })
      await client.connect(
        new StreamableHTTPClientTransport(new URL(endpoint.url), {
          requestInit: { headers: { Authorization: `Bearer ${endpoint.token}` } },
        }),
      )
      return client
    }),
    (client) => Effect.promise(() => client.close()),
  )

const call = (client: Client, name: string, args: Record<string, string>) =>
  Effect.promise(() => client.callTool({ name, arguments: args }))

describe("Herdr team server", () => {
  it.effect("returns a teammate's answer unmodified and names the teammates", () =>
    Effect.gen(function* () {
      const answer = `  Leading spaces stay.\n${"A long line.\n".repeat(5_000)}`
      const endpoint = yield* HerdrTeamServer.serve({
        teammates: [{ id: "critic", name: "The Critic" }],
        ask: (question) => Effect.succeed({ text: `${question.message}\n${answer}` }),
      })
      const client = yield* connect(endpoint)
      const { tools } = yield* Effect.promise(() => client.listTools())
      expect(tools.map((tool) => tool.name)).toEqual(["ask_teammate", "wait_for_answer"])
      expect(tools[0]?.description).toContain('critic ("The Critic")')
      expect(yield* call(client, "ask_teammate", { to: "critic", message: "Ready?" })).toMatchObject({
        content: [{ type: "text", text: `Ready?\n${answer}` }],
        isError: false,
      })
    }),
  )

  it.effect("keeps a slow teammate's answer until the agent waits for it", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>()
      const answer = yield* Deferred.make<string>()
      const endpoint = yield* HerdrTeamServer.serve({
        teammates: [{ id: "critic" }],
        ask: () =>
          Deferred.succeed(asked, undefined).pipe(
            Effect.andThen(Deferred.await(answer)),
            Effect.map((text) => ({ text })),
          ),
      })
      const client = yield* connect(endpoint)
      const question = { to: "critic", message: "Is it sound?" }
      const first = yield* call(client, "ask_teammate", question).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(asked)
      yield* TestClock.adjust("150 seconds")
      expect(yield* Fiber.join(first)).toMatchObject({
        content: [{ text: "critic is still working on the answer. Call wait_for_answer for critic to receive it." }],
        isError: false,
      })
      expect(yield* call(client, "ask_teammate", question)).toMatchObject({ isError: true })

      yield* Deferred.succeed(answer, "It is sound.")
      expect(yield* call(client, "wait_for_answer", { to: "critic" })).toMatchObject({
        content: [{ text: "It is sound." }],
      })
      expect(yield* call(client, "wait_for_answer", { to: "critic" })).toMatchObject({ isError: true })
    }),
  )

  it.effect("refuses a request without the token", () =>
    Effect.gen(function* () {
      const endpoint = yield* HerdrTeamServer.serve({
        teammates: [{ id: "critic" }],
        ask: () => Effect.die("must not be asked"),
      })
      const response = yield* Effect.promise(() => fetch(endpoint.url, { method: "POST", body: "{}" }))
      expect(response.status).toBe(401)
    }),
  )
})
