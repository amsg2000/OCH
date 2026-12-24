export * as HerdrRunner from "./herdr.js"

import { Agent } from "@opencode/schema/agent"
import { Herdr } from "@opencode/schema/herdr"
import { Money } from "@opencode/schema/money"
import { AppProcess } from "@opencode/util/process"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Cause, Clock, Effect, Exit, Option, Schema } from "effect"
import { Bus } from "../../bus.js"
import { Database } from "../../database/database.js"
import { Environment } from "../../environment/index.js"
import { HerdrActivity } from "../../herdr/activity.js"
import type { HerdrDirect } from "../../herdr/direct.js"
import { HerdrPeers } from "../../herdr/peers.js"
import type { HerdrTeamServer } from "../../herdr/team-server.js"
import { HerdrWorkers } from "../../herdr/workers.js"
import { HerdrInstructions } from "../../instructions/herdr.js"
import { KV } from "../../kv.js"
import { LocationLifecycle } from "../../location-lifecycle.js"
import { Model } from "../../model.js"
import { Permission } from "../../permission.js"
import { Plugin } from "../../plugin.js"
import { Provider } from "../../provider.js"
import { StepFailedError } from "../error.js"
import { SessionEvent } from "../event.js"
import { HerdrSession } from "../herdr.js"
import { SessionInbox } from "../inbox.js"
import { SessionMessage } from "../message.js"
import type { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"
import { SessionSynthetic } from "../synthetic.js"
import { DrainResult, reach, type Interface } from "./index.js"

/** The permission action for what a CLI worker asks to do. */
export const action = "herdr_cli"

const general = Agent.ID.make("general")
const interrupted = { type: "aborted", message: "Step interrupted" } as const

/** Milliseconds between the updates of a message being written. */
const WRITE_INTERVAL = 100

/** The CLI's conversation ID, and the last message of this Session it received. */
const Conversation = Schema.Struct({ id: Schema.String, last: SessionMessage.ID })
const decodeConversation = Schema.decodeUnknownOption(Conversation)
const conversationKey = (sessionID: SessionSchema.ID) => `herdr:conversation:${sessionID}`

type Worker = Herdr.Persona & { readonly engine: Herdr.BuiltInCli }

type DrainInput = Parameters<Interface["drain"]>[0] & {
  readonly session: SessionSchema.Info
  readonly member: Herdr.Membership
  readonly worker: Worker
}

/** One turn of the worker. `model` is what the CLI last said it is using, or else what the team's settings name. */
type TurnInput = DrainInput & { readonly model: { id: string } }

/**
 * Runs the Session of a subscription CLI worker. Its inbox, messages, permission requests, interruption and restart
 * recovery are the ones every Session has; the CLI takes the place of the model. Messages reach the CLI as written, and
 * what the agent writes is recorded unmodified.
 */
export const make = Effect.gen(function* () {
  const bus = yield* Bus.Service
  const db = (yield* Database.Service).db
  const inbox = yield* SessionInbox.Service
  const store = yield* SessionStore.Service
  const kv = yield* KV.Service
  const lifecycle = yield* LocationLifecycle.Service
  const plugins = yield* Plugin.Service
  const permission = yield* Permission.Service
  const environment = yield* Environment.Service
  const processes = yield* AppProcess.Service
  const workers = yield* HerdrWorkers.Service
  const fs = yield* FSUtil.Service
  const global = yield* Global.Service

  const drain = Effect.fn("HerdrRunner.drain")(function* (input: DrainInput) {
    const sessionID = input.sessionID
    const promotable = input.promotable ?? "input"
    const at = input.at ?? { _tag: "Fresh", forced: false }
    if (at._tag === "Fresh" && !at.forced) {
      const pending = yield* SessionInbox.boundary(db, sessionID, reach(at, true, promotable))
      if (pending._tag === "Empty" || pending._tag === "Parked") return DrainResult.Complete()
    }
    // The agent's permission rules come from plugins.
    yield* plugins.awaitActivation
    let entering = true

    while (true) {
      if (lifecycle.isClosed()) return DrainResult.Reloaded({ at: entering ? at : { _tag: "BetweenTurns" } })
      const promoted = yield* inbox.promote(sessionID, entering && at._tag === "Continue" ? "steer" : promotable)
      if (promoted === undefined) {
        const next = yield* SessionInbox.boundary(db, sessionID, "control")
        if (next._tag !== "Control") continue
        if (next.item.type === "move") {
          yield* bus.publishAll([
            [SessionEvent.InboxDelivered, { sessionID, inboxID: next.item.id }],
            [SessionEvent.Moved, { sessionID, ...next.item.payload }],
          ])
          return DrainResult.Moved({ at: { _tag: "BetweenTurns" } })
        }
        yield* bus.publishAll([
          [SessionEvent.InboxDelivered, { sessionID, inboxID: next.item.id }],
          [SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID: next.item.id }],
          [
            SessionEvent.Compaction.Failed,
            {
              sessionID,
              reason: "manual",
              inputID: next.item.id,
              error: { type: "compaction.failed", message: `${input.worker.engine} compacts its own conversation` },
            },
          ],
        ])
        continue
      }
      entering = false

      const messages = yield* store.context(sessionID)
      const saved = Option.getOrUndefined(decodeConversation(yield* kv.get(conversationKey(sessionID))))
      const incoming = messages.filter((message) => message.type === "user" || message.type === "synthetic")
      const received = saved ? incoming.findIndex((message) => message.id === saved.last) : -1
      const unsent = incoming.slice(received + 1)
      const last = unsent.at(-1)
      if (!last) return DrainResult.Complete()

      yield* runTurn(input, { conversation: saved?.id, unsent, incoming, last: last.id })
    }
  })

  const attachments = path.join(global.tmp, "herdr-attachments")

  /** What the CLI receives. It reads attached files itself, so those without a path of their own are written out. */
  const messageText = Effect.fnUntraced(function* (message: Incoming) {
    if (message.type !== "user") return message.text
    const files = yield* Effect.forEach(message.files ?? [], (file, index) => {
      const url = file.source.type === "uri" ? URL.parse(file.source.uri) : undefined
      if (url?.protocol === "file:") return Effect.succeed(fileURLToPath(url))
      const name = path.basename(file.name ?? "") || `attachment${path.extname(file.name ?? "")}`
      const target = path.join(attachments, message.id, `${index + 1}-${name}`)
      return fs.writeWithDirs(target, Buffer.from(file.data, "base64")).pipe(
        Effect.as(target),
        Effect.catch((error) =>
          Effect.logWarning("Failed to write a Herdr attachment", { error }).pipe(
            Effect.as(`${name} (could not be read)`),
          ),
        ),
      )
    })
    return [
      ...(message.skills ?? []).flatMap((skill) => skill.text ?? []),
      message.text,
      ...(files.length > 0 ? [`Attached files:\n${files.map((file) => `- ${file}`).join("\n")}`] : []),
    ].join("\n\n")
  })

  /** Sends the messages the CLI has not received and records what it says. */
  const runTurn = Effect.fn("HerdrRunner.turn")(function* (
    drain: DrainInput,
    pending: {
      readonly conversation: string | undefined
      readonly unsent: readonly Incoming[]
      readonly incoming: readonly Incoming[]
      readonly last: SessionMessage.ID
    },
  ) {
    const input: TurnInput = { ...drain, model: { id: drain.worker.cliModel?.trim() || "default" } }
    const sessionID = input.sessionID
    const { HerdrDirect } = yield* Effect.promise(() => import("../../herdr/direct.js"))
    const teammates = yield* team(input)
    const transcript = record(input)

    const attempt = Effect.fnUntraced(function* (conversation: string | undefined) {
      if (!environment.local)
        return yield* new HerdrDirect.DirectError({
          detail: "Subscription CLI workers require a local server workspace",
        })
      const prompt = conversation
        ? yield* Effect.forEach(pending.unsent, messageText)
        : [yield* introduction(input), ...(yield* Effect.forEach(pending.incoming, messageText))]
      yield* HerdrDirect.turn({
        worker: input.worker,
        mode: HerdrSession.behavior(input.member),
        directory: input.session.location.directory,
        conversation,
        prompt: prompt.join("\n\n"),
        global,
        processes,
        team: teammates.length > 0 ? { teammates, ask: (question) => ask(input, question) } : undefined,
        started: (id) => kv.set(conversationKey(sessionID), { id, last: pending.last }),
        using: (model) =>
          Effect.suspend(() => {
            input.model.id = model
            return kv.set(HerdrSession.modelKey(sessionID), model)
          }),
        doing: (activity) => Effect.sync(() => HerdrActivity.set(sessionID, activity)),
        write: transcript.write,
        say: transcript.say,
        stopping: transcript.abandon(interrupted).pipe(Effect.asVoid),
        approve: (request) => approve(input, request),
      })
    })

    yield* attempt(pending.conversation).pipe(
      Effect.catchIf(
        (error) => error._tag === "HerdrDirect.Error" && error.missing === true,
        () => attempt(undefined),
      ),
      Effect.catch((error) =>
        Effect.gen(function* () {
          const failure = { type: "herdr.cli", message: `${input.worker.id}: ${error.message}` }
          if (!(yield* transcript.abandon(failure))) {
            const assistantMessageID = SessionMessage.ID.create()
            yield* bus.publishAll([
              [SessionEvent.Step.Started, yield* step(input, assistantMessageID)],
              [SessionEvent.Step.Failed, { sessionID, assistantMessageID, error: failure }],
            ])
          }
          return yield* new StepFailedError({ error: failure })
        }),
      ),
      Effect.onInterrupt(() => transcript.abandon(interrupted)),
      Effect.ensuring(Effect.sync(() => HerdrActivity.clear(sessionID))),
    )
  })

  const step = Effect.fnUntraced(function* (input: TurnInput, assistantMessageID: SessionMessage.ID) {
    return {
      sessionID: input.sessionID,
      assistantMessageID,
      agent: input.session.agent ?? general,
      model: Model.Ref.make({
        id: Model.ID.make(input.model.id),
        providerID: Provider.ID.make(input.worker.engine),
      }),
      started: yield* Clock.currentTimeMillis,
    }
  })

  /**
   * Records what the CLI writes during one turn. Each message is a step of its own, so the last one is the answer the
   * coordinator receives. It opens with its first words, so the user can read it while it is written.
   */
  const record = (input: TurnInput) => {
    const sessionID = input.sessionID
    const draft = { id: undefined as SessionMessage.ID | undefined, text: "", published: 0, at: 0 }
    let over = false
    const begin = Effect.fnUntraced(function* () {
      const assistantMessageID = SessionMessage.ID.create()
      const started = yield* step(input, assistantMessageID)
      yield* bus.publishAll([
        [SessionEvent.Step.Started, started],
        [SessionEvent.Text.Started, { sessionID, assistantMessageID, ordinal: 0 }],
      ])
      draft.id = assistantMessageID
      return assistantMessageID
    })
    const reset = () => Object.assign(draft, { id: undefined, text: "", published: 0, at: 0 })
    return {
      write: Effect.fnUntraced(function* (fragment: string) {
        if (over) return
        draft.text += fragment
        // A CLI can send blank text that never becomes a message.
        if (draft.text.trim() === "") return
        const now = yield* Clock.currentTimeMillis
        // CLIs send a few letters at a time; what waits here goes out with the next fragment or the whole message.
        if (now - draft.at < WRITE_INTERVAL) return
        const assistantMessageID = draft.id ?? (yield* begin())
        yield* bus.publish(SessionEvent.Text.Delta, {
          sessionID,
          assistantMessageID,
          ordinal: 0,
          delta: draft.text.slice(draft.published),
        })
        draft.published = draft.text.length
        draft.at = now
      }, Effect.uninterruptible),
      say: Effect.fnUntraced(function* (text: string) {
        if (over) return
        const assistantMessageID = draft.id ?? (yield* begin())
        yield* bus.publishAll([
          [SessionEvent.Text.Ended, { sessionID, assistantMessageID, ordinal: 0, text }],
          [SessionEvent.Step.Ended, ended(input, assistantMessageID, "stop")],
        ])
        reset()
      }, Effect.uninterruptible),
      /**
       * Ends the record. A message the CLI did not finish fails, so its text is never taken for an answer; false
       * without one.
       */
      abandon: Effect.fnUntraced(function* (error: { readonly type: string; readonly message: string }) {
        over = true
        if (!draft.id) return false
        yield* bus.publishAll([
          [SessionEvent.Text.Ended, { sessionID, assistantMessageID: draft.id, ordinal: 0, text: draft.text }],
          [SessionEvent.Step.Failed, { sessionID, assistantMessageID: draft.id, error }],
        ])
        reset()
        return true
      }, Effect.uninterruptible),
    }
  }

  const ended = (input: DrainInput, assistantMessageID: SessionMessage.ID, finish: "stop" | "tool-calls") => ({
    sessionID: input.sessionID,
    assistantMessageID,
    finish,
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  })

  const approve = Effect.fnUntraced(function* (
    input: DrainInput,
    request: HerdrDirect.Approval,
  ): Effect.fn.Return<HerdrDirect.Decision> {
    // The user attached these files to a message for this worker.
    if (request.tool === "Read" && request.target && FSUtil.contains(attachments, path.resolve(request.target)))
      return { allow: true }
    if (HerdrSession.behavior(input.member) === "planning")
      return { allow: false, reason: "Planning is read-only. Continue with reading and analysis." }
    const resource = `${input.worker.engine}: ${request.target ?? request.tool}`
    const exit = yield* permission
      .assert({
        action,
        resources: [resource],
        // Saved resources are patterns, so one with a wildcard would allow more than the user saw.
        save: /[*?]/.test(resource) ? [] : [resource],
        sessionID: input.sessionID,
        confirm: true,
        metadata: {
          input: {
            worker: input.worker.name?.trim() || input.worker.id,
            tool: request.tool,
            // An argument named like one of the two above must not replace what the user reads.
            ...("worker" in request.input || "tool" in request.input ? { arguments: request.input } : request.input),
          },
        },
      })
      .pipe(Effect.exit)
    if (Exit.isSuccess(exit)) return { allow: true }
    if (Cause.hasInterrupts(exit.cause)) return yield* Effect.interrupt
    const error = Cause.squash(exit.cause)
    if (error instanceof Permission.CorrectedError || error instanceof Permission.BlockedError)
      return { allow: false, reason: error.message }
    // Reloading a project's settings closes its open requests before the user can answer.
    if (lifecycle.isClosed())
      return { allow: false, reason: "The request was closed before the user answered. Report this action as pending." }
    return { allow: false, reason: "The user declined this action." }
  })

  const introduction = Effect.fnUntraced(function* (input: DrainInput) {
    const worker = input.worker
    const mode = HerdrSession.behavior(input.member)
    const teammates = (yield* team(input)).map((item) => item.id)
    return [
      `You are worker ${worker.id}${worker.name ? ` (${JSON.stringify(worker.name)})` : ""} for the active Herdr persona ${JSON.stringify(HerdrSession.label(input.member))}. Work on this assignment only.`,
      mode === "planning" && "Analyze and review plans. Leave implementation to a separate Programming session.",
      // Rules often tell a worker to record its agreement, as native workers do. A CLI worker has no tool for it.
      mode === "planning" &&
        "You cannot open the plan or record a decision on it: you have no herdr_workflow tool, whatever your rules say. The request to review a plan carries its fingerprint and packages; ask the coordinator for what is missing. End such a review with one line, `AGREE <fingerprint>` or `OBJECT <fingerprint>`, the latter followed by the exact changes you require. The coordinator records it.",
      mode === "programming" &&
        "If implementation is blocked by a design or requirement decision, report the blocker, attempted work and exact question to the coordinator, then stop.",
      "A message without a herdr-message tag comes from the user, who reads your answer as you wrote it. The coordinator writes the plan and assigns its work.",
      "Your last message is delivered as you wrote it, so make it complete, with any blockers. If the user's decision is needed, return the exact question and stop.",
      teammates.length > 0 &&
        `When the assignment needs a teammate's input (${teammates.join(", ")}), ask them directly with the och_team tool ask_teammate, which returns their answer. Never use terminal commands to reach them. A herdr-message from a teammate is their question: your last message goes back to them as the answer.`,
      yield* HerdrInstructions.persona(worker, { fs, data: global.data }),
    ]
      .filter(Boolean)
      .join("\n\n")
  })

  /** The active teammates this worker can message. A consultation's workers answer only its coordinator. */
  const team = Effect.fnUntraced(function* (input: DrainInput) {
    const coordinator = input.session.parentID && (yield* store.get(input.session.parentID))
    const member = coordinator && HerdrSession.membership(coordinator)
    if (!member || member.consultation) return []
    return HerdrSession.profile(member).workers.filter(
      (item) => item.id !== input.worker.id && HerdrSession.hasSession(item),
    )
  })

  /** Asks a teammate for the CLI, which waits for the answer, and records the exchange as a tool call. */
  const ask = (input: TurnInput, question: HerdrTeamServer.Question) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const assistantMessageID = SessionMessage.ID.create()
        const call = { sessionID: input.sessionID, assistantMessageID, id: `call_${assistantMessageID}` }
        yield* bus.publishAll([
          [SessionEvent.Step.Started, yield* step(input, assistantMessageID)],
          [SessionEvent.Tool.Input.Started, { ...call, name: HerdrSession.tool }],
          [SessionEvent.Tool.Input.Ended, { ...call, text: JSON.stringify(question) }],
          [SessionEvent.Tool.Called, { ...call, input: { ...question }, executed: true }],
        ])
        const exit = yield* restore(deliver(input, question)).pipe(Effect.exit)
        const answer = Exit.isSuccess(exit) ? exit.value : { text: "The question was stopped.", failed: true }
        yield* bus.publishAll([
          answer.failed
            ? [
                SessionEvent.Tool.Failed,
                { ...call, error: { type: "tool.execution", message: answer.text }, executed: true },
              ]
            : [SessionEvent.Tool.Success, { ...call, content: [{ type: "text", text: answer.text }], executed: true }],
          [SessionEvent.Step.Ended, ended(input, assistantMessageID, "tool-calls")],
        ])
        return yield* exit
      }),
    )

  const deliver = Effect.fnUntraced(
    function* (input: DrainInput, question: HerdrTeamServer.Question) {
      const refuse = (text: string): HerdrTeamServer.Answer => ({ text, failed: true })
      const coordinator = input.session.parentID && (yield* store.get(input.session.parentID))
      const teammates = yield* team(input)
      const target = teammates.find((item) => item.id === question.to)
      if (!target || !coordinator || !input.execution)
        return refuse(
          `${question.to} is not available. Your teammates: ${teammates.map((item) => item.id).join(", ") || "none"}.`,
        )
      if (!HerdrPeers.take(coordinator.id))
        return refuse(
          `The team reached its limit of ${HerdrPeers.maxMessages} messages between workers. Report your current result or blocker.`,
        )
      const allowed = yield* permission
        .assert({
          action: HerdrSession.tool,
          resources: [target.id],
          save: [target.id],
          sessionID: input.sessionID,
        })
        .pipe(Effect.exit)
      if (Exit.isFailure(allowed)) {
        if (Cause.hasInterrupts(allowed.cause)) return yield* Effect.interrupt
        return refuse("The user declined this message. Continue without it.")
      }
      const child = yield* (yield* workers.current).open(coordinator, target)
      const release = HerdrPeers.wait(input.sessionID, child.id)
      if (!release) return refuse(`${target.id} is waiting for you. Answer them in your last message instead.`)
      const id = SessionMessage.ID.create()
      const exit = yield* SessionSynthetic.make(
        store,
        inbox,
        input.execution.wake,
      )({
        id,
        sessionID: child.id,
        text: `<herdr-message from="${input.worker.id}" to="${target.id}">\n${question.message}\n</herdr-message>`,
        description: `Herdr message from ${input.worker.id}`,
        metadata: { herdr: { from: input.worker.id, to: target.id, sessionID: input.sessionID, question: true } },
        resume: false,
      }).pipe(
        Effect.andThen(
          input.execution.resume(child.id).pipe(
            Effect.andThen(store.context(child.id)),
            // Joining work that was just ending can return before the question was read.
            Effect.repeat({ until: (messages) => messages.some((message) => message.id === id), times: 2 }),
          ),
        ),
        Effect.ensuring(Effect.sync(release)),
        // The teammate's own interruption arrives here as a failure; this worker's ends the fiber.
        Effect.exit,
      )
      const answer = HerdrSession.answerTo(yield* store.context(child.id), id)
      if (answer) return { text: answer }
      if (Exit.isSuccess(exit)) return refuse(`${target.id} did not answer.`)
      if (Cause.hasInterrupts(exit.cause)) return refuse(`${target.id} was stopped before they answered.`)
      const error = Cause.squash(exit.cause)
      return refuse(error instanceof Error ? error.message : `${target.id} could not answer.`)
    },
    Effect.catch((error) => Effect.succeed<HerdrTeamServer.Answer>({ text: error.message, failed: true })),
  )

  return { drain }
})

type Incoming = SessionMessage.User | SessionMessage.Synthetic
