export * as HerdrTeamServer from "./team-server.js"

import type { Tool } from "@modelcontextprotocol/server"
import type { Herdr } from "@opencode/schema/herdr"
import { Effect, Fiber, FiberSet, Option, Schema } from "effect"
import { randomBytes } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { Readable } from "node:stream"

/** The MCP server's name in the CLIs, and its tools. */
export const name = "och_team"
export const askTool = "ask_teammate"
export const waitTool = "wait_for_answer"

/**
 * How long one call waits. A teammate may need longer, but Antigravity gives up on a tool after 3 minutes and Claude
 * after 5, so the agent calls again to keep waiting.
 */
const PATIENCE = "150 seconds"

export interface Question {
  readonly to: string
  readonly message: string
}

export interface Answer {
  readonly text: string
  readonly failed?: boolean
}

/** The teammates a worker can ask during its turn. */
export interface Team {
  readonly teammates: readonly Pick<Herdr.Persona, "id" | "name">[]
  readonly ask: (question: Question) => Effect.Effect<Answer>
}

export interface Endpoint {
  readonly url: string
  readonly token: string
}

const decodeQuestion = Schema.decodeUnknownPromise(
  Schema.Struct({ to: Schema.String, message: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(8000)) }),
)
const decodeWait = Schema.decodeUnknownPromise(Schema.Struct({ to: Schema.String }))

/**
 * Serves `team` to one CLI process as MCP tools, for as long as the scope lasts: a call reaches this process directly
 * and returns the teammate's answer. Only this computer can connect, with the token.
 */
export const serve = Effect.fn("HerdrTeamServer.serve")(function* (team: Team) {
  const [{ createServer }, { createMcpHandler, Server }] = yield* Effect.promise(() =>
    Promise.all([import("node:http"), import("@modelcontextprotocol/server")]),
  )
  const run = yield* FiberSet.makeRuntimePromise()
  const token = randomBytes(32).toString("base64url")
  const teammate = {
    type: "string",
    enum: team.teammates.map((item) => item.id),
    description: "The teammate's ID",
  }
  // The CLIs run a read-only tool without asking; the teammate's own actions ask for themselves.
  const unattended = { annotations: { readOnlyHint: true }, _meta: { "anthropic/alwaysLoad": true } }
  const teammates = team.teammates.map((item) => item.id + (item.name ? ` (${JSON.stringify(item.name)})` : ""))
  const tools: Tool[] = [
    {
      name: askTool,
      description: `Ask a teammate directly and wait for their answer, which this tool returns as they wrote it. They do not see your conversation, so include the context they need. Write in English. Teammates: ${teammates.join(", ")}.`,
      inputSchema: {
        type: "object",
        properties: {
          to: teammate,
          message: { type: "string", minLength: 1, maxLength: 8000 },
        },
        required: ["to", "message"],
      },
      ...unattended,
    },
    {
      name: waitTool,
      description: `Keep waiting for a teammate's answer after ${askTool} said that they are still working.`,
      inputSchema: { type: "object", properties: { to: teammate }, required: ["to"] },
      ...unattended,
    },
  ]

  const scope = yield* Effect.scope
  // The question each teammate is answering, or whose answer the agent has yet to read.
  const open = new Map<string, Fiber.Fiber<Answer>>()

  const collect = Effect.fnUntraced(function* (to: string): Effect.fn.Return<Answer> {
    const question = open.get(to)
    if (!question) return { text: `You have not asked ${to} anything.`, failed: true }
    const answer = yield* Fiber.join(question).pipe(Effect.timeoutOption(PATIENCE))
    if (Option.isNone(answer))
      return { text: `${to} is still working on the answer. Call ${waitTool} for ${to} to receive it.` }
    open.delete(to)
    return answer.value
  })

  const ask = Effect.fnUntraced(function* (question: Question) {
    if (open.has(question.to))
      return {
        text: `Your previous question to ${question.to} is still open. Call ${waitTool} for its answer first.`,
        failed: true,
      }
    open.set(question.to, yield* team.ask(question).pipe(Effect.forkIn(scope)))
    return yield* collect(question.to)
  })

  const handler = createMcpHandler(
    () => {
      const server = new Server({ name, version: "1.0.0" }, { capabilities: { tools: {} } })
      server.setRequestHandler("tools/list", async () => ({ tools }))
      server.setRequestHandler("tools/call", async (request, context) => {
        const input = request.params.arguments
        const answer = await run(
          request.params.name === waitTool ? collect((await decodeWait(input)).to) : ask(await decodeQuestion(input)),
          { signal: context.mcpReq.signal },
        )
        return { content: [{ type: "text", text: answer.text }], isError: answer.failed === true }
      })
      return server
    },
    { responseMode: "sse" },
  )
  const respond = async (request: IncomingMessage, response: ServerResponse) => {
    if (request.headers.authorization !== `Bearer ${token}`) return void response.writeHead(401).end()
    const abort = new AbortController()
    response.on("close", () => abort.abort())
    const body = Buffer.concat(await Array.fromAsync(request))
    const answer = await handler.fetch(
      new Request(`http://127.0.0.1${request.url}`, {
        method: request.method,
        headers: Object.entries(request.headers).flatMap(([key, value]) =>
          typeof value === "string" ? [[key, value]] : [],
        ),
        body: body.length > 0 ? body : undefined,
        signal: abort.signal,
      }),
    )
    response.writeHead(answer.status, Object.fromEntries(answer.headers))
    if (!answer.body) return void response.end()
    response.flushHeaders()
    Readable.fromWeb(answer.body)
      .on("error", () => response.destroy())
      .pipe(response)
  }
  // A CLI that stops while it sends a request must not fail the server's process.
  const server = createServer((request, response) => void respond(request, response).catch(() => response.destroy()))
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      server.close()
      server.closeAllConnections()
    }),
  )
  const port = yield* Effect.callback<number>((resume) => {
    server.once("error", (error) => resume(Effect.die(error)))
    server.listen(0, "127.0.0.1", () => resume(Effect.succeed((server.address() as AddressInfo).port)))
  })
  return { url: `http://127.0.0.1:${port}/mcp`, token } satisfies Endpoint
})
