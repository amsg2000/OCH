export * as HerdrSession from "./herdr.js"

import { createHash } from "node:crypto"
import { Herdr } from "@opencode/schema/herdr"
import { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { Option, Schema } from "effect"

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

export const canRequestPlanning = (member: Herdr.Membership) =>
  !member.worker && !member.consultation && behavior(member) === "programming"

export function planningID(coordinator: Session.ID, request?: SessionMessage.ID) {
  const hash = createHash("sha256").update(coordinator)
  if (request) hash.update("\0").update(request)
  return Session.ID.make(`ses_herdr_plan_${hash.digest("hex").slice(0, 24)}`)
}
