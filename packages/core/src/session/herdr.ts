export * as HerdrSession from "./herdr.js"

import { createHash } from "node:crypto"
import { Herdr } from "@opencode/schema/herdr"
import { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { Option, Schema } from "effect"
import { SubagentCompletion } from "./subagent-completion.js"

export const tool = "herdr"
export const planTool = "herdr_plan"
export const workflowTool = "herdr_workflow"
export const planningAgent = "Herdr Planning"
const decodeMembership = Schema.decodeUnknownOption(Herdr.Membership)

export function membership(session: Session.Info): Herdr.Membership | undefined {
  if (session.metadata?.herdr === undefined) return
  const value = Option.getOrUndefined(decodeMembership(session.metadata.herdr))
  if (!value) return
  if (
    value.mode &&
    !(value.mode === "planning" || value.mode === "programming"
      ? value.settings[value.mode]
      : Herdr.customPersona(value.settings, value.mode))
  )
    return
  if (!session.parentID) return value.worker || value.consultation ? undefined : value
  if (
    value.worker &&
    session.id === workerID(session.parentID, value.worker, value.activation, value.epoch) &&
    configured(value).workers.some((worker) => worker.id === value.worker)
  )
    return value
  if (
    value.consultation &&
    value.mode === "planning" &&
    (session.id === planningID(session.parentID) || session.id === planningID(session.parentID, value.consultation))
  )
    return value
}

/** The team as configured, including the workers the user turned off. */
export const configured = (member: Herdr.Membership) =>
  Herdr.customPersona(member.settings, member.mode) ?? Herdr.profile(member.settings, behavior(member))

/** The team the coordinator works with: workers the user turned off are left out. */
export function profile(member: Herdr.Membership) {
  const team = configured(member)

  return team.workers.some((worker) => worker.disabled)
    ? { ...team, workers: team.workers.filter((worker) => !worker.disabled) }
    : team
}

/** The IDs of the workers the user turned off. */
export const disabledWorkers = (member: Herdr.Membership) =>
  configured(member).workers.flatMap((worker) => (worker.disabled ? [worker.id] : []))

export function behavior(member: Herdr.Membership): Herdr.Mode {
  if (!member.mode) return "programming"
  if (member.mode === "planning" || member.mode === "programming") return member.mode
  return Herdr.customPersona(member.settings, member.mode)?.behavior ?? "planning"
}

export const label = (member: Herdr.Membership) =>
  Herdr.customPersona(member.settings, member.mode)?.name?.trim() || member.mode || "programming"

export function workerID(coordinator: Session.ID, worker: Herdr.Worker, activation?: string, epoch?: number) {
  // Reuse a worker only while the same team configuration and package epoch are active.
  const base = activation ? `${coordinator}\0${activation}` : coordinator
  const key = epoch && epoch > 0 ? `${base}\0${epoch}` : base
  return Session.ID.make(`ses_herdr_${createHash("sha256").update(key).digest("hex").slice(0, 24)}_${worker}`)
}

export function terminalName(coordinator: Session.ID, worker: Herdr.Worker, activation?: string, epoch?: number) {
  // hc names allow 1-32 chars of [a-z0-9-_] and must be unique among live terminals. The digest covers the
  // whole identity, so worker IDs sharing a prefix stay distinct; "_" never occurs in a Herdr.Worker ID.
  const digest = createHash("sha256")
    .update(JSON.stringify([coordinator, worker, activation ?? null, epoch ?? null]))
    .digest("hex")
    .slice(0, 20)
  return `${worker.slice(0, 11)}_${digest}`
}

/**
 * A subscription CLI worker OpenCode talks to over the CLI's own protocol. Its conversation is a child Session, like a
 * native worker's. OPENCODE_HERDR_HC=1 keeps the older hc terminals instead.
 */
export const isDirect = (worker: Herdr.Persona): worker is Herdr.Persona & { readonly engine: Herdr.BuiltInCli } =>
  worker.engine !== "opencode" && worker.engine !== "custom" && process.env.OPENCODE_HERDR_HC !== "1"

/** Whether the worker's conversation is a child Session of the coordinator. */
export const hasSession = (worker: Herdr.Persona) => worker.engine === "opencode" || isDirect(worker)

/** Where a direct CLI worker's Session keeps the model its CLI last reported. */
export const modelKey = (sessionID: Session.ID) => `herdr:model:${sessionID}`

/** The direct CLI worker whose conversation this Session is. */
export function directWorker(session: Session.Info) {
  const member = membership(session)
  if (!member?.worker) return
  const worker = configured(member).workers.find((item) => item.id === member.worker)
  return worker && isDirect(worker) ? { member, worker } : undefined
}

/** Where a coordinator Session's user messages go, or undefined when its model answers them. */
export function relay(session: Session.Info) {
  const member = membership(session)
  if (!member || member.worker || member.consultation) return
  const team = configured(member)
  const lead = Herdr.lead(team, hasSession)
  return lead && { member, team, lead }
}

const decodeSender = Schema.decodeUnknownOption(
  Schema.Struct({ herdr: Schema.Struct({ from: Schema.String, question: Schema.optional(Schema.Boolean) }) }),
)

/** What a worker did for the messages it received together. */
export interface Turn {
  /** Who they came from: `user`, `coordinator` or the teammate that asked. */
  readonly from: readonly string[]
  readonly messages: readonly SessionMessage.ID[]
  /** The last thing the worker wrote for them, and its index. */
  readonly answer?: { readonly message: SessionMessage.Assistant; readonly index: number }
  /** The index of its last message. */
  readonly last: number
}

/**
 * The turns of a worker's Session. A message from the user or the coordinator, or a teammate's question, starts one;
 * one that arrives while the worker is still busy joins its turn. Other messages, such as background results, continue
 * the turn.
 */
export function turns(messages: readonly SessionMessage.Info[]) {
  const result: (Turn & { readonly ended: boolean })[] = []
  messages.forEach((message, index) => {
    const turn = result.at(-1)
    if (message.type === "assistant") {
      if (!turn) return
      const wrote = !message.error && SubagentCompletion.text(message) !== SubagentCompletion.NO_TEXT
      result[result.length - 1] = {
        ...turn,
        last: index,
        ended: message.finish !== "tool-calls",
        ...(wrote && { answer: { message, index } }),
      }
      return
    }
    if (message.type !== "user" && message.type !== "synthetic") return
    const sender = Option.getOrUndefined(decodeSender(message.metadata))?.herdr
    if (!sender || (sender.from !== "user" && sender.from !== "coordinator" && !sender.question)) return
    if (!turn || turn.ended) {
      result.push({ from: [sender.from], messages: [message.id], last: index, ended: false })
      return
    }
    result[result.length - 1] = {
      ...turn,
      from: [...turn.from, sender.from],
      messages: [...turn.messages, message.id],
      last: index,
    }
  })
  return result as readonly Turn[]
}

/** Whether a turn only answered teammates, who received the answer themselves. */
export const forTeammates = (turn: Turn) => !turn.from.includes("user") && !turn.from.includes("coordinator")

/** What a worker last wrote for the user or the coordinator. */
export function lastReport(messages: readonly SessionMessage.Info[]) {
  const all = turns(messages)
  if (all.length === 0) return messages.findLast((message) => message.type === "assistant")
  return all.findLast((turn) => !forTeammates(turn))?.answer?.message
}

/** The text of a worker's last report, empty when it has none. */
export function reportText(messages: readonly SessionMessage.Info[]) {
  const text = SubagentCompletion.text(lastReport(messages))
  return text === SubagentCompletion.NO_TEXT ? "" : text
}

/** What a worker answered to one message. */
export function answerTo(messages: readonly SessionMessage.Info[], id: SessionMessage.ID) {
  const answer = turns(messages).find((turn) => turn.messages.includes(id))?.answer
  return answer && SubagentCompletion.text(answer.message)
}

/** Prefix of the messages that show the user what the workers answered in the report `report`. */
export const answerPrefix = (report: SessionMessage.ID) => `msg_herdr_answer_${report.slice("msg_".length)}_`

export const isAnswer = (id: SessionMessage.ID) => id.startsWith("msg_herdr_answer_")

/** Without the reports whose answers follow them in `messages`: a model needs each answer once. */
export function withoutAnsweredReports(messages: readonly SessionMessage.Info[]) {
  const answers = messages.flatMap((message) =>
    message.type === "assistant" && !message.error && isAnswer(message.id) ? [message.id] : [],
  )
  if (answers.length === 0) return messages
  return messages.filter((message) => !answers.some((id) => id.startsWith(answerPrefix(message.id))))
}

export const canRequestPlanning = (member: Herdr.Membership) =>
  !member.worker && !member.consultation && behavior(member) === "programming"

export function planningID(coordinator: Session.ID, request?: SessionMessage.ID) {
  const hash = createHash("sha256").update(coordinator)
  if (request) hash.update("\0").update(request)
  return Session.ID.make(`ses_herdr_plan_${hash.digest("hex").slice(0, 24)}`)
}
