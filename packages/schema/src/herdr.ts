export * as Herdr from "./herdr.js"

import { Schema } from "effect"
import { Model } from "./model.js"
import { SessionMessage } from "./session-message.js"

export const Mode = Schema.Literals(["planning", "programming"])
export type Mode = typeof Mode.Type
const PersonaID = Schema.String.check(Schema.isPattern(/^persona-[a-z0-9-]{1,24}$/))
export const Selection = Schema.Union([Mode, PersonaID])
export type Selection = typeof Selection.Type

export const BuiltInCli = Schema.Literals(["claude", "antigravity", "codex"])
export type BuiltInCli = typeof BuiltInCli.Type
export const Engine = Schema.Literals(["opencode", ...BuiltInCli.literals, "custom"])
export type Engine = typeof Engine.Type
export const Effort = Schema.Literals(["low", "medium", "high", "xhigh", "max"])
export type Effort = typeof Effort.Type

/** What a CLI worker is doing. `target` is the file, command, search or tool it concerns. */
export const Activity = Schema.Struct({
  kind: Schema.Literals(["thinking", "writing", "reading", "editing", "searching", "running", "browsing", "tool"]),
  target: Schema.optional(Schema.String),
}).annotate({ identifier: "Herdr.Activity" })
export type Activity = typeof Activity.Type

export const Worker = Schema.String.check(Schema.isPattern(/^(?!coordinator$)[a-z][a-z0-9-]{0,31}$/))
export type Worker = typeof Worker.Type

export const maxWorkers = 8
export const maxPersonas = 24
export const maxInstructionLength = 8000
export const maxModelLength = 120
export const maxCliTools = 32
export const maxCliModels = 64

const CliModel = Schema.String.check(Schema.isMaxLength(maxModelLength))

export const Cli = Schema.Struct({
  id: Worker,
  name: Schema.optional(Schema.String.check(Schema.isMaxLength(80))),
  executable: Schema.optional(Schema.String.check(Schema.isMaxLength(1024))),
  args: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  models: Schema.Array(CliModel).check(Schema.isMaxLength(maxCliModels)),
  defaultModel: Schema.optional(CliModel),
})
export type Cli = typeof Cli.Type

export const maxImportedSkills = 12
export const maxSkillManifestBytes = 64 * 1024
export const importedSkillsFolder = "herdr-skills"
export const ImportedSkill = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  // Only the manifest's UTF-8 size is stored; its text stays in the imported copy, out of Session.metadata.
  bytes: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
})
export type ImportedSkill = typeof ImportedSkill.Type

export const SkillImport = Schema.Union([
  Schema.Struct({ status: Schema.Literal("imported"), skill: ImportedSkill }),
  Schema.Struct({ status: Schema.Literals(["invalid", "too-large", "failed"]) }),
])
export type SkillImport = typeof SkillImport.Type

export const Instructions = Schema.Struct({
  rules: Schema.optional(Schema.String.check(Schema.isMaxLength(maxInstructionLength))),
  skills: Schema.optional(Schema.String.check(Schema.isMaxLength(maxInstructionLength))),
  importedSkills: Schema.optional(Schema.Array(ImportedSkill).check(Schema.isMaxLength(maxImportedSkills))),
})
export type Instructions = typeof Instructions.Type

// The persona travels as one positional `hc send` argument, so it stays well under argv limits plus engine overhead.
export const maxPersonaBytes = 64 * 1024

export function personaBytes(text: string) {
  return new TextEncoder().encode(text).byteLength
}

/** Imported skills recorded before `bytes` existed count as 0, so this is a lower bound. */
export function estimatedPersonaBytes(instructions: Instructions) {
  return (
    personaBytes(instructions.rules ?? "") +
    personaBytes(instructions.skills ?? "") +
    (instructions.importedSkills ?? []).reduce((total, skill) => total + (skill.bytes ?? 0), 0)
  )
}

export const Persona = Schema.Struct({
  ...Instructions.fields,
  id: Worker,
  name: Schema.optional(Schema.String.check(Schema.isMaxLength(80))),
  engine: Engine,
  cliID: Schema.optional(Worker),
  model: Schema.optional(Model.Ref),
  cliModel: Schema.optional(CliModel),
  effort: Schema.optional(Effort),
  // Claude only: run in its "auto" permission mode, which decides by itself which commands may run. Unset, Claude asks
  // the user about each command it does not already allow.
  autoApprove: Schema.optional(Schema.Boolean),
  // Turned off by the user, for example while its subscription is out of usage. The team keeps its settings, but the
  // coordinator neither assigns it work nor waits for its agreement. Unlike the rest of a worker's settings, this
  // reaches teams that are already running.
  disabled: Schema.optional(Schema.Boolean),
})
export type Persona = typeof Persona.Type

const Relay = {
  // Sends the user's messages to `lead` and shows the workers' answers unmodified, without the coordinator model.
  // Unset, a team with an active subscription CLI worker relays.
  relay: Schema.optional(Schema.Boolean),
  // Unset, or while this worker is turned off, the first active subscription CLI worker leads.
  lead: Schema.optional(Worker),
}

export const Profile = Schema.Struct({
  ...Instructions.fields,
  ...Relay,
  // Older profiles stored their own coordinator model.
  coordinator: Schema.optional(Model.Ref),
  workers: Schema.Array(Persona).check(Schema.isMaxLength(maxWorkers)),
})
export type Profile = typeof Profile.Type

export const CustomPersona = Schema.Struct({
  ...Instructions.fields,
  ...Relay,
  id: PersonaID,
  name: Schema.optional(Schema.String.check(Schema.isMaxLength(80))),
  behavior: Schema.optional(Mode),
  workers: Profile.fields.workers,
})
export type CustomPersona = typeof CustomPersona.Type

export const Settings = Schema.Struct({
  coordinator: Schema.optional(Model.Ref),
  implementer: Schema.optional(Model.Ref),
  reviewer: Schema.optional(Model.Ref),
  // Translates plans, reports and notes, which only free OpenCode models do while it is unset. A Session's membership
  // holds it for relayed messages, which the coordinator model translates while it is unset.
  translator: Schema.optional(Model.Ref),
  planning: Schema.optional(Profile),
  programming: Schema.optional(Profile),
  personas: Schema.optional(Schema.Array(CustomPersona).check(Schema.isMaxLength(maxPersonas))),
  // An empty list records an explicit removal of every entry. An omitted list is an older settings record.
  catalog: Schema.optional(Schema.Array(Cli).check(Schema.isMaxLength(maxCliTools))),
})
export type Settings = typeof Settings.Type

export const Membership = Schema.Struct({
  settings: Settings,
  mode: Schema.optional(Selection),
  worker: Schema.optional(Worker),
  activation: Schema.optional(Schema.String.check(Schema.isUUID())),
  epoch: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  planning: Schema.optional(
    Schema.Struct({
      profile: Profile,
      catalog: Settings.fields.catalog,
    }),
  ),
  /** The programming coordinator message that requested this read-only consultation. */
  consultation: Schema.optional(SessionMessage.ID),
})
export type Membership = typeof Membership.Type

export const cliID = (worker: Persona) =>
  worker.engine === "custom" ? worker.cliID : worker.engine === "opencode" ? undefined : worker.engine

/** The variables an isolated Desktop profile points at its own folders. */
export const profileDirs = ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"] as const

/**
 * Carries the user's own `profileDirs` values as a JSON object from Desktop to its service. Subscription CLIs get them
 * back: with the profile's values, Claude Code for example installs its updates inside the app's data folder.
 */
export const userDirsEnv = "OPENCODE_HERDR_USER_DIRS"

export function isRelease(version: string | undefined) {
  return version !== undefined && /^\d+\.\d+\.\d+-herdr\.rc\.\d+$/.test(version)
}

export function isDevelopment(version: string | undefined) {
  return version !== undefined && /^\d+\.\d+\.\d+-herdr\.dev\.\d+$/.test(version)
}

export function coordinator(settings: Settings | undefined) {
  return settings?.coordinator ?? settings?.planning?.coordinator ?? settings?.programming?.coordinator
}

export function customPersona(settings: Settings | undefined, id: Selection | undefined) {
  return settings?.personas?.find((persona) => persona.id === id)
}

/**
 * `team` with each worker named, and turned on or off, as the worker with the same ID is in `source`. Workers `source`
 * does not have stay as they are, and one it does not name keeps its name. Returns `team` itself when nothing changes.
 */
export function withWorkerStates<T extends Profile>(team: T, source: Profile | undefined): T {
  const workers = team.workers.map((worker) => {
    const match = source?.workers.find((item) => item.id === worker.id)

    if (!match) return worker

    const name = match.name?.trim() ? match.name : worker.name

    if (!match.disabled === !worker.disabled && name === worker.name) return worker

    return { ...worker, ...(name !== undefined && { name }), disabled: match.disabled || undefined }
  })

  return workers.every((worker, index) => worker === team.workers[index]) ? team : { ...team, workers }
}

const everyone = ["all", "الكل", "الجميع"]
const coordinatorNames = ["coordinator", "المنسق", "المنسّق"]

/** An `@` that starts a name, rather than one inside an email address, a package or a path. */
const mentionStart = /(?<![\p{Script=Latin}\p{N}@/._-])@/gu
/** What cannot follow a name: more of a longer word, or the rest of a path. */
const mentionRest = /^(?:[\p{L}\p{M}\p{N}/\\@_-]|\.[\p{L}\p{N}])/u

/** `text` with its code blanked: a name in it addresses nobody, and its language says nothing about the text's. */
export const prose = (text: string) =>
  text.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, (code) => " ".repeat(code.length))

/** A place in a message that names who it is for. */
export interface Mention {
  readonly start: number
  readonly end: number
  readonly workers: readonly Persona[]
  readonly coordinator: boolean
}

/**
 * Who `text` names with `@`: workers by name, with its spaces or with `-` for them, or by ID; everyone; or the
 * coordinator. The longest name wins, so "Implementer (Opus)" is not taken for the worker `implementer`, and a name wins
 * over an ID, which the user does not see.
 */
export function mentions(team: Profile, text: string): Mention[] {
  const names = team.workers.flatMap((worker) => {
    const name = worker.name?.trim().replace(/\s+/g, " ")

    return name ? [{ worker, name }] : []
  })

  const targets = [
    ...everyone.map((name) => ({
      name,
      workers: team.workers.filter((worker) => !worker.disabled),
      coordinator: false,
    })),
    ...coordinatorNames.map((name) => ({ name, workers: [], coordinator: true })),
    ...[
      ...names,
      ...names.map((item) => ({ ...item, name: item.name.replaceAll(" ", "-") })),
      ...team.workers.map((worker) => ({ worker, name: worker.id })),
    ].map((item) => ({ name: item.name, workers: [item.worker], coordinator: false })),
  ].toSorted((a, b) => b.name.length - a.name.length)

  const words = prose(text)

  return [...words.matchAll(mentionStart)].flatMap((match) => {
    const rest = words.slice(match.index + 1)

    const target = targets.find(
      (item) =>
        rest.slice(0, item.name.length).toLowerCase() === item.name.toLowerCase() &&
        !mentionRest.test(rest.slice(item.name.length)),
    )

    if (!target) return []

    return [
      {
        start: match.index,
        end: match.index + 1 + target.name.length,
        workers: target.workers,
        coordinator: target.coordinator,
      },
    ]
  })
}

/** What to write after `@` for a message to `worker`: its name, or its ID when the name reaches someone else. */
export function mentionName(team: Profile, worker: Persona) {
  const name = worker.name?.trim().replace(/\s+/g, " ")

  if (!name) return worker.id

  const [found] = mentions(team, `@${name}`)

  return found?.workers.length === 1 && found.workers[0]?.id === worker.id && found.end === name.length + 1
    ? name
    : worker.id
}

/** The worker the user's messages go to, or undefined for a team whose coordinator model answers them. */
export function lead(team: Profile, relays: (worker: Persona) => boolean = (worker) => worker.engine !== "custom") {
  if (team.relay === false) return

  const workers = team.workers.filter((worker) => !worker.disabled && relays(worker))
  const cli = workers.find((worker) => worker.engine !== "opencode")

  if (!cli && !team.relay) return

  return workers.find((worker) => worker.id === team.lead) ?? cli ?? workers[0]
}

export function profile(settings: Settings | undefined, mode: Mode): Profile {
  const saved = settings?.[mode]
  if (saved) return saved
  if (mode === "planning")
    return {
      workers: [
        { id: "architect", engine: "opencode" },
        { id: "analyst", engine: "opencode" },
        { id: "critic", engine: "opencode" },
      ],
    }
  return {
    workers: [
      { id: "implementer", engine: "opencode", model: settings?.implementer },
      { id: "reviewer", engine: "opencode", model: settings?.reviewer },
    ],
  }
}
