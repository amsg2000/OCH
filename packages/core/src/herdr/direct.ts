export * as HerdrDirect from "./direct.js"

import { Herdr } from "@opencode/schema/herdr"
import type { AppProcess } from "@opencode/util/process"
import type { Global } from "@opencode/util/global"
import { isRecord } from "@opencode/util/record"
import { type Cause, Deferred, Effect, Fiber, FiberMap, Option, Queue, Schema, type Scope, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { randomUUID } from "node:crypto"
import { existsSync, realpathSync } from "node:fs"
import path from "node:path"
import { which } from "../util/which.js"
import { HerdrTeamServer } from "./team-server.js"
import { HerdrUserDirs } from "./user-dirs.js"

const executable: Record<Herdr.BuiltInCli, string> = {
  claude: "claude",
  antigravity: "agy",
  codex: "codex",
}
const CLOSE_GRACE = "3 seconds"
const STDERR_TAIL = 1_200
const SANDBOX = "/usr/bin/sandbox-exec"
const TEAM_TOKEN = "OCH_TEAM_TOKEN"

/** `missing` marks a conversation the CLI no longer has, so the caller can start a new one. */
export class DirectError extends Schema.TaggedError<DirectError>()("HerdrDirect.Error", {
  detail: Schema.String,
  missing: Schema.optional(Schema.Boolean),
}) {
  override get message() {
    return this.detail
  }
}

/** Something the CLI wants to do that needs an approval. */
export interface Approval {
  readonly tool: string
  /** The command, path or URL it concerns; undefined when only `input` describes it. */
  readonly target?: string
  readonly input: Readonly<Record<string, unknown>>
}

export type Decision = { readonly allow: true } | { readonly allow: false; readonly reason: string }

export interface TurnInput {
  readonly worker: Herdr.Persona & { readonly engine: Herdr.BuiltInCli }
  readonly mode: Herdr.Mode
  readonly directory: string
  /** The CLI's own ID for the conversation to continue; undefined starts a new one. */
  readonly conversation: string | undefined
  readonly prompt: string
  readonly global: Global.Interface
  readonly processes: AppProcess.Interface
  /** The teammates the agent can ask during the turn; undefined when it has none. */
  readonly team: HerdrTeamServer.Team | undefined
  /** Runs once the conversation's ID is known, before the prompt is sent. */
  readonly started: (conversation: string) => Effect.Effect<void>
  /** Receives each message the agent writes, complete and unmodified, in order. */
  readonly say: (text: string) => Effect.Effect<void>
  readonly approve: (request: Approval) => Effect.Effect<Decision>
}

interface Command {
  readonly bin: string
  readonly args: readonly string[]
}

type Message = Record<string, unknown>

const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))

/**
 * Runs one turn of a worker's conversation over the CLI's own programmatic protocol: Claude's stream-json, Codex's
 * app-server and Antigravity's ACP. The process lives for the turn; the conversation lives in the CLI and is resumed by
 * the next turn. Interrupting the effect interrupts the agent, then closes its process.
 */
export const turn = Effect.fn("HerdrDirect.turn")(function* (input: TurnInput) {
  const name = executable[input.worker.engine]
  const bin = which(name, undefined, path.join(input.global.home, ".local", "bin"))
  if (!bin) return yield* new DirectError({ detail: `Herdr could not find ${name} on the OpenCode server's PATH.` })
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const team = input.team && (yield* HerdrTeamServer.serve(input.team))
      yield* engines[input.worker.engine](input, bin, team)
    }),
  )
})

const engines = { claude, codex, antigravity }

function claude(input: TurnInput, bin: string, team: HerdrTeamServer.Endpoint | undefined) {
  return Effect.gen(function* () {
    const planning = input.mode === "planning"
    const conversation = input.conversation ?? randomUUID()
    const done = yield* Deferred.make<void, DirectError>()
    const approvals = yield* FiberMap.make<string>()
    const model = input.worker.cliModel?.trim()
    let last: string | undefined

    const channel: Channel = yield* open({
      ...input,
      ...readOnly(input, {
        bin,
        args: [
          "--print",
          "--input-format=stream-json",
          "--output-format=stream-json",
          "--verbose",
          "--permission-prompt-tool=stdio",
          `--permission-mode=${planning ? "default" : input.worker.autoApprove ? "auto" : "acceptEdits"}`,
          // Questions come back as text, which the coordinator can relay.
          `--disallowedTools=${["AskUserQuestion", "EnterPlanMode", "ExitPlanMode", ...(planning ? ["Edit", "Write", "NotebookEdit"] : [])].join(",")}`,
          ...(model ? [`--model=${model}`] : []),
          ...(input.worker.effort ? [`--effort=${input.worker.effort}`] : []),
          input.conversation ? `--resume=${conversation}` : `--session-id=${conversation}`,
          ...(team
            ? [
                `--mcp-config=${JSON.stringify({
                  mcpServers: {
                    // Claude reads the token from its environment; other users can see arguments.
                    [HerdrTeamServer.name]: {
                      type: "http",
                      url: team.url,
                      headers: { Authorization: `Bearer \${${TEAM_TOKEN}}` },
                    },
                  },
                })}`,
                `--allowedTools=${[HerdrTeamServer.askTool, HerdrTeamServer.waitTool].map((tool) => `mcp__${HerdrTeamServer.name}__${tool}`).join(",")}`,
              ]
            : []),
        ],
      }),
      env: team && { [TEAM_TOKEN]: team.token },
      receive: (message) =>
        Effect.gen(function* () {
          // A message with a parent belongs to one of Claude's own subagents.
          if (message.type === "assistant" && !message.parent_tool_use_id) {
            const content = isRecord(message.message) ? message.message.content : undefined
            for (const block of Array.isArray(content) ? content : []) {
              if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue
              if (block.text.trim() === "") continue
              last = block.text
              yield* input.say(block.text)
            }
            return
          }
          if (message.type === "control_request" && typeof message.request_id === "string") {
            const id = message.request_id
            const request = isRecord(message.request) ? message.request : {}
            const respond = (response: Message) => channel.send({ type: "control_response", response })
            if (request.subtype !== "can_use_tool")
              return yield* respond({ subtype: "error", request_id: id, error: "Unsupported request" })
            const args = isRecord(request.input) ? request.input : {}
            yield* FiberMap.run(
              approvals,
              id,
              input.approve({ tool: text(request.tool_name) ?? "tool", target: target(args), input: args }).pipe(
                Effect.flatMap((decision) =>
                  respond({
                    subtype: "success",
                    request_id: id,
                    response: decision.allow
                      ? { behavior: "allow", updatedInput: args }
                      : { behavior: "deny", message: decision.reason },
                  }),
                ),
              ),
            )
            return
          }
          if (message.type === "control_cancel_request" && typeof message.request_id === "string")
            return yield* FiberMap.remove(approvals, message.request_id)
          if (message.type !== "result") return
          const errors = Array.isArray(message.errors) ? message.errors.filter((item) => typeof item === "string") : []
          if (message.is_error) {
            const detail = text(message.result) || errors.join("\n") || "Claude reported an unknown error"
            yield* Deferred.fail(
              done,
              new DirectError({
                detail,
                missing: input.conversation !== undefined && /no conversation found/i.test(detail),
              }),
            )
            return
          }
          const result = text(message.result)
          if (result?.trim() && result !== last) yield* input.say(result)
          yield* Deferred.succeed(done, undefined)
        }),
    })

    yield* input.started(conversation)
    yield* channel.send({ type: "user", message: { role: "user", content: input.prompt } })
    yield* settle(
      channel,
      done,
      channel.send({ type: "control_request", request_id: randomUUID(), request: { subtype: "interrupt" } }),
    )
  })
}

function codex(input: TurnInput, bin: string, team: HerdrTeamServer.Endpoint | undefined) {
  return Effect.gen(function* () {
    const planning = input.mode === "planning"
    const done = yield* Deferred.make<void, DirectError>()
    let thread = input.conversation
    const rpc: Rpc = yield* connect({
      ...input,
      bin,
      args: ["app-server"],
      request: (method, params) => {
        if (method === "item/commandExecution/requestApproval")
          return input
            .approve({
              tool: "command",
              target: text(params.command),
              input: pick(params, ["cwd", "reason", "networkApprovalContext", "additionalPermissions"]),
            })
            .pipe(Effect.map((decision) => ({ decision: decision.allow ? "accept" : "decline" })))
        if (method === "item/fileChange/requestApproval")
          return input
            .approve({ tool: "file change", target: text(params.grantRoot), input: pick(params, ["reason"]) })
            .pipe(Effect.map((decision) => ({ decision: decision.allow ? "accept" : "decline" })))
        return undefined
      },
      notify: (method, params) =>
        Effect.gen(function* () {
          // Codex can run other threads, such as its own subagents, over the same connection.
          if (params.threadId !== thread) return
          if (method === "item/completed" && isRecord(params.item) && params.item.type === "agentMessage") {
            const message = text(params.item.text)
            if (message?.trim()) yield* input.say(message)
            return
          }
          if (method !== "turn/completed" || !isRecord(params.turn)) return
          if (params.turn.status === "completed") return yield* Deferred.succeed(done, undefined)
          const error = isRecord(params.turn.error) ? text(params.turn.error.message) : undefined
          yield* Deferred.fail(done, new DirectError({ detail: error ?? `Codex turn ${String(params.turn.status)}` }))
        }),
    })

    yield* rpc.call("initialize", { clientInfo: { name: "och", title: "OCH", version: "1" } })
    yield* rpc.notify("initialized")
    const model = input.worker.cliModel?.trim()
    const options = {
      cwd: input.directory,
      approvalPolicy: planning ? "never" : "on-request",
      sandbox: planning ? "read-only" : "workspace-write",
      ...(model && { model }),
      ...(team && {
        config: {
          [`mcp_servers.${HerdrTeamServer.name}`]: {
            url: team.url,
            http_headers: { Authorization: `Bearer ${team.token}` },
            // Longer than one call waits; the default is a minute.
            tool_timeout_sec: 300,
            default_tools_approval_mode: "approve",
          },
        },
      }),
    }
    const opened = yield* thread
      ? rpc.call("thread/resume", { threadId: thread, excludeTurns: true, ...options }).pipe(Effect.mapError(missing))
      : rpc.call("thread/start", options)
    const id = isRecord(opened.thread) ? text(opened.thread.id) : undefined
    if (!id) return yield* new DirectError({ detail: "Codex did not open a conversation" })
    thread = id
    yield* input.started(id)
    const started = yield* rpc.call("turn/start", {
      threadId: id,
      input: [{ type: "text", text: input.prompt, text_elements: [] }],
      ...(input.worker.effort && { effort: input.worker.effort }),
    })
    yield* settle(
      rpc,
      done,
      rpc
        .call("turn/interrupt", { threadId: id, turnId: isRecord(started.turn) ? started.turn.id : undefined })
        .pipe(Effect.ignore),
    )
  })
}

function antigravity(input: TurnInput, bin: string, team: HerdrTeamServer.Endpoint | undefined) {
  return Effect.gen(function* () {
    const planning = input.mode === "planning"
    const message = { id: undefined as unknown, text: "" }
    // Text arrives in fragments; a new message ID, a tool call or the end of the turn completes the message.
    const flush = Effect.suspend(() => {
      const complete = message.text
      message.text = ""
      return complete.trim() === "" ? Effect.void : input.say(complete)
    })
    // Resuming can replay the conversation's earlier messages, which were already said.
    let live = false
    const command = readOnly(input, { bin, args: ["acp"] })
    const rpc: Rpc = yield* connect({
      ...input,
      ...command,
      request: (method, params) => {
        if (method !== "session/request_permission") return undefined
        const call = isRecord(params.toolCall) ? params.toolCall : {}
        const args = isRecord(call.rawInput) ? call.rawInput : {}
        const options = (Array.isArray(params.options) ? params.options : []).filter(isRecord)
        return input
          .approve({ tool: text(call.kind) ?? "tool", target: target(args) ?? text(call.title), input: args })
          .pipe(
            Effect.map((decision) => {
              const option = options.find((item) => item.kind === (decision.allow ? "allow_once" : "reject_once"))
              return {
                outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" },
              }
            }),
          )
      },
      notify: (method, params) =>
        Effect.gen(function* () {
          if (!live || method !== "session/update" || !isRecord(params.update)) return
          const update = params.update
          if (update.sessionUpdate === "tool_call") return yield* flush
          if (update.sessionUpdate !== "agent_message_chunk" || !isRecord(update.content)) return
          if (update.messageId !== message.id) yield* flush
          message.id = update.messageId
          message.text += text(update.content.text) ?? ""
        }),
    })

    yield* rpc.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
    const location = {
      cwd: input.directory,
      mcpServers: team
        ? [
            {
              type: "http",
              name: HerdrTeamServer.name,
              url: team.url,
              headers: [{ name: "Authorization", value: `Bearer ${team.token}` }],
            },
          ]
        : [],
    }
    const opened = yield* input.conversation
      ? rpc.call("session/resume", { sessionId: input.conversation, ...location }).pipe(Effect.mapError(missing))
      : rpc.call("session/new", location)
    const sessionId = input.conversation ?? text(opened.sessionId)
    if (!sessionId) return yield* new DirectError({ detail: "Antigravity did not open a conversation" })
    // Plan mode writes its plan to a file and answers with a link, so it is only the fallback without a write block.
    const modeId = !planning ? "auto" : command.bin === SANDBOX ? "default" : "plan"
    yield* rpc.call("session/set_mode", { sessionId, modeId })
    const model = input.worker.cliModel?.trim()
    if (model) yield* rpc.call("session/set_model", { sessionId, modelId: model })
    if (input.worker.effort)
      yield* rpc
        .call("session/set_config_option", { sessionId, configId: "thought_level", value: input.worker.effort })
        // Models offer different levels; an unavailable one keeps the model's own.
        .pipe(Effect.ignore)
    yield* input.started(sessionId)
    live = true
    const done = yield* Deferred.make<void, DirectError>()
    yield* rpc.call("session/prompt", { sessionId, prompt: [{ type: "text", text: input.prompt }] }).pipe(
      Effect.tap(() => flush),
      Effect.flatMap((result) =>
        result.stopReason === "end_turn"
          ? Effect.void
          : Effect.fail(new DirectError({ detail: `Antigravity stopped: ${String(result.stopReason)}` })),
      ),
      Effect.exit,
      Effect.flatMap((exit) => Deferred.done(done, exit)),
      Effect.forkScoped,
    )
    yield* settle(rpc, done, rpc.notify("session/cancel", { sessionId }))
  })
}

/** Waits for the turn to end. An interruption stops the agent first, so the CLI saves the conversation it can resume. */
const settle = (
  channel: Pick<Channel, "ended">,
  done: Deferred.Deferred<void, DirectError>,
  interrupt: Effect.Effect<void>,
) =>
  Effect.raceFirst(Deferred.await(done), channel.ended).pipe(
    Effect.onInterrupt(() =>
      interrupt.pipe(
        Effect.andThen(Effect.raceFirst(Deferred.await(done), channel.ended)),
        Effect.timeoutOption(CLOSE_GRACE),
        Effect.ignore,
      ),
    ),
  )

interface Channel {
  readonly send: (message: Message) => Effect.Effect<void>
  /** Fails when the process ends. */
  readonly ended: Effect.Effect<never, DirectError>
}

interface Rpc extends Pick<Channel, "ended"> {
  readonly call: (method: string, params: Message) => Effect.Effect<Message, DirectError>
  readonly notify: (method: string, params?: Message) => Effect.Effect<void>
}

type Launch = Pick<TurnInput, "directory" | "processes"> &
  Command & { readonly env?: Readonly<Record<string, string>> | undefined }

/** JSON-RPC over a CLI's stdio, for the engines that speak it. */
const connect = Effect.fnUntraced(function* (
  input: Launch & {
    /** Answers a request from the CLI; undefined refuses a method this client does not support. */
    readonly request: (method: string, params: Message) => Effect.Effect<Message> | undefined
    readonly notify: (method: string, params: Message) => Effect.Effect<unknown>
  },
): Effect.fn.Return<Rpc, DirectError, Scope.Scope> {
  const calls = new Map<unknown, Deferred.Deferred<Message, DirectError>>()
  const requests = yield* FiberMap.make<unknown>()
  let next = 0
  const channel: Channel = yield* open({
    ...input,
    receive: (message) =>
      Effect.gen(function* () {
        const params = isRecord(message.params) ? message.params : {}
        if (typeof message.method === "string" && message.id === undefined)
          return yield* input.notify(message.method, params)
        if (typeof message.method === "string") {
          const answer = input.request(message.method, params)
          if (!answer)
            return yield* channel.send({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32601, message: "Method not supported" },
            })
          // The user may take minutes to answer, while the agent's other messages keep arriving.
          return yield* FiberMap.run(
            requests,
            message.id,
            answer.pipe(Effect.flatMap((result) => channel.send({ jsonrpc: "2.0", id: message.id, result }))),
          )
        }
        const pending = calls.get(message.id)
        if (!pending) return
        calls.delete(message.id)
        if (!isRecord(message.error))
          return yield* Deferred.succeed(pending, isRecord(message.result) ? message.result : {})
        yield* Deferred.fail(pending, new DirectError({ detail: text(message.error.message) ?? "Request failed" }))
      }),
  })
  return {
    ended: channel.ended,
    notify: (method, params) => channel.send({ jsonrpc: "2.0", method, ...(params && { params }) }),
    call: Effect.fnUntraced(function* (method, params) {
      const id = ++next
      const pending = yield* Deferred.make<Message, DirectError>()
      calls.set(id, pending)
      yield* channel.send({ jsonrpc: "2.0", id, method, params })
      return yield* Effect.raceFirst(Deferred.await(pending), channel.ended)
    }),
  }
})

/** Starts the CLI and exchanges one JSON message per line. The calling scope owns the process. */
const open = Effect.fnUntraced(function* (
  input: Launch & { readonly receive: (message: Message) => Effect.Effect<unknown> },
): Effect.fn.Return<Channel, DirectError, Scope.Scope> {
  const outgoing = yield* Queue.unbounded<string, Cause.Done>()
  const ended = yield* Deferred.make<never, DirectError>()
  let stderr = ""
  const handle = yield* input.processes
    .spawn(
      ChildProcess.make(input.bin, [...input.args], {
        cwd: input.directory,
        env: { ...HerdrUserDirs.read(), ...input.env },
        extendEnv: true,
        stdin: { stream: Stream.encodeText(Stream.fromQueue(outgoing)), endOnDone: true },
        stdout: "pipe",
        stderr: "pipe",
        forceKillAfter: "2 seconds",
      }),
    )
    .pipe(Effect.mapError((error) => new DirectError({ detail: `Unable to start ${input.bin}: ${error.message}` })))
  const drained = yield* handle.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((output) => Effect.sync(() => (stderr = (stderr + output).slice(-STDERR_TAIL)))),
    Effect.ignore,
    Effect.forkScoped,
  )
  yield* handle.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) =>
      Option.match(decodeMessage(line), { onNone: () => Effect.void, onSome: (message) => input.receive(message) }),
    ),
    Effect.ignore,
    Effect.ensuring(
      Fiber.await(drained).pipe(
        Effect.timeoutOption("1 second"),
        Effect.andThen(
          Effect.suspend(() =>
            Deferred.fail(
              ended,
              new DirectError({
                detail: `${path.basename(input.args.find((arg) => path.isAbsolute(arg)) ?? input.bin)} stopped before it finished${stderr.trim() ? `: ${stderr.trim()}` : "."}`,
              }),
            ),
          ),
        ),
      ),
    ),
    Effect.forkScoped,
  )
  // Closing stdin lets the CLI finish writing its conversation before the scope kills it. Added last so it runs first,
  // while the output is still being read.
  yield* Effect.addFinalizer(() =>
    Queue.end(outgoing).pipe(Effect.andThen(handle.exitCode), Effect.timeoutOption(CLOSE_GRACE), Effect.ignore),
  )
  return {
    ended: Deferred.await(ended),
    send: (message) => Queue.offer(outgoing, JSON.stringify(message) + "\n").pipe(Effect.asVoid),
  }
})

/**
 * Planning must not change the project. Codex has a read-only sandbox of its own; for the others macOS refuses every
 * write below the project folder, whatever the CLI's own settings allow.
 */
function readOnly(input: TurnInput, command: Command): Command {
  if (input.mode !== "planning" || process.platform !== "darwin" || !existsSync(SANDBOX)) return command
  return {
    bin: SANDBOX,
    args: [
      "-p",
      '(version 1)(allow default)(deny file-write* (subpath (param "PROJECT")))',
      "-D",
      `PROJECT=${realpathSync(input.directory)}`,
      command.bin,
      ...command.args,
    ],
  }
}

const missing = (error: DirectError) => new DirectError({ detail: error.detail, missing: true })

const text = (value: unknown) => (typeof value === "string" ? value : undefined)

const target = (input: Message) =>
  ["command", "CommandLine", "file_path", "notebook_path", "path", "Path", "url"].flatMap((key) => {
    const value = text(input[key])
    return value ? [value] : []
  })[0]

const pick = (params: Message, keys: readonly string[]) =>
  Object.fromEntries(keys.flatMap((key) => (params[key] == null ? [] : [[key, params[key]]])))
