import { expect } from "bun:test"
import { SessionExecution } from "@opencode/core/session/execution"
import { Session } from "@opencode/schema/session"
import { Effect, Layer, Ref, Schema } from "effect"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const SessionResponse = Schema.Struct({ data: Schema.toEncoded(Session.Info) })
const SessionsResponse = Schema.Struct({ data: Schema.Array(Schema.toEncoded(Session.Info)) })

const makeRequest = Effect.fn(function* (boot?: Parameters<typeof ServerFetch.make>[1]) {
  const handler = yield* ServerFetch.make(
    {
      app: { version: "test" },
      database: { path: ":memory:" },
      fs: { filewatcher: false },
      models: { fetch: false },
    },
    boot,
  )
  return (path: string, method: string, body?: unknown, expectedStatus = method === "PATCH" ? 204 : 200) =>
    Effect.promise(async () => {
      const response = await handler(
        new Request(`http://opencode.local${path}`, {
          method,
          headers: { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )
      expect(response.status).toBe(expectedStatus)
      return response.status === 204 ? undefined : response.json()
    })
})

it.live("rejects a Herdr team change while the session or a worker is active", () =>
  Effect.gen(function* () {
    const active = yield* Ref.make<ReadonlySet<Session.ID>>(new Set())
    const execution = Layer.effect(
      SessionExecution.Service,
      SessionExecution.Service.pipe(Effect.map((service) => ({ ...service, active: Ref.get(active) }))),
    ).pipe(Layer.provide(SessionExecution.noopLayer))
    const request = yield* makeRequest({ overrides: [SessionExecution.node.replace(execution)] })
    const session = Schema.decodeUnknownSync(SessionResponse)(yield* request("/api/session", "POST", {})).data
    const worker = Schema.decodeUnknownSync(SessionResponse)(
      yield* request("/api/session", "POST", { parentID: session.id }),
    ).data
    const route = `/api/session/${session.id}`
    const metadata = { herdr: { mode: "planning", settings: { planning: { workers: [] } } } }

    for (const id of [session.id, worker.id]) {
      yield* Ref.set(active, new Set([Session.ID.make(id)]))
      expect(yield* request(route, "PATCH", { metadata }, 409)).toMatchObject({
        _tag: "SessionBusyError",
        sessionID: session.id,
      })
    }
    expect(Schema.decodeUnknownSync(SessionResponse)(yield* request(route, "GET")).data.metadata).toBeUndefined()

    yield* Ref.set(active, new Set())
    yield* request(route, "PATCH", { metadata })
    expect(Schema.decodeUnknownSync(SessionResponse)(yield* request(route, "GET")).data.metadata).toEqual(metadata)
  }).pipe(Effect.scoped),
)

it.live("updates session metadata through PATCH", () =>
  Effect.gen(function* () {
    const request = yield* makeRequest()
    const created = Schema.decodeUnknownSync(SessionResponse)(
      yield* request("/api/session", "POST", { metadata: { source: "create", stale: true } }),
    )
    yield* request(`/api/session/${created.data.id}`, "PATCH", { metadata: { source: "patch" } })
    const updated = Schema.decodeUnknownSync(SessionResponse)(yield* request(`/api/session/${created.data.id}`, "GET"))

    expect(updated.data.metadata).toEqual({ source: "patch" })
  }).pipe(Effect.scoped),
)

it.live("archives and unarchives a session through PATCH", () =>
  Effect.gen(function* () {
    const request = yield* makeRequest()
    const created = Schema.decodeUnknownSync(SessionResponse)(yield* request("/api/session", "POST", {}))
    const get = () =>
      request(`/api/session/${created.data.id}`, "GET").pipe(
        Effect.map((body) => Schema.decodeUnknownSync(SessionResponse)(body).data),
      )
    const listed = (archived: boolean) =>
      request(`/api/session?archived=${archived}`, "GET").pipe(
        Effect.map((body) => Schema.decodeUnknownSync(SessionsResponse)(body).data.map((item) => item.id)),
      )

    yield* request(`/api/session/${created.data.id}`, "PATCH", { archived: true })
    expect((yield* get()).time.archived).toBeNumber()
    expect(yield* listed(true)).toContain(created.data.id)
    expect(yield* listed(false)).not.toContain(created.data.id)

    yield* request(`/api/session/${created.data.id}`, "PATCH", { archived: false })
    expect((yield* get()).time.archived).toBeUndefined()
    expect(yield* listed(false)).toContain(created.data.id)
  }).pipe(Effect.scoped),
)
