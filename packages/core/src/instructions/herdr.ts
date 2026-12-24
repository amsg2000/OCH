export * as HerdrInstructions from "./herdr.js"

import { createHash } from "node:crypto"
import { Herdr } from "@opencode/schema/herdr"
import { Deferred, Effect, Exit, FileSystem, PlatformError, Schema } from "effect"
import path from "node:path"
import { HerdrSession } from "../session/herdr.js"
import { Instructions } from "./index.js"

const key = Instructions.Key.make("core/herdr/team")

type Storage = { fs: FileSystem.FileSystem; data: string }

export class PersonaBudgetError extends Schema.TaggedError<PersonaBudgetError>()(
  "HerdrInstructions.PersonaBudgetError",
  {
    agent: Schema.String,
    bytes: Schema.Int,
    limit: Schema.Int,
  },
) {
  override get message() {
    return `Herdr Settings: the persona of agent "${this.agent}" is ${this.bytes} bytes of UTF-8 text, over the ${this.limit}-byte limit. Shorten its rules, skills or imported skills in Herdr Settings.`
  }
}

class ManifestRejected extends Schema.TaggedError<ManifestRejected>()("HerdrInstructions.ManifestRejected", {}) {}

// Imported copies under <data>/herdr-skills/<uuid>/ are immutable, so one read serves the whole process.
// Concurrent callers share the in-flight read; a failed read is forgotten so a later step may retry it.
const manifests = new Map<string, Deferred.Deferred<string, PlatformError.PlatformError | ManifestRejected>>()

export function clearSkillCacheForTest() {
  manifests.clear()
}

// Waiters share the first caller's read, so registering it and completing it cannot be interrupted
// in between; otherwise an interrupted caller would leave the waiters hanging. The file is at most 64 KiB.
const manifest = (storage: Storage, skill: Herdr.ImportedSkill, file: string) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.suspend(() => {
      const id = `${storage.data}\0${skill.id}`
      const existing = manifests.get(id)
      if (existing) return restore(Deferred.await(existing))
      const pending = Deferred.makeUnsafe<string, PlatformError.PlatformError | ManifestRejected>()
      manifests.set(id, pending)
      return Effect.gen(function* () {
        const info = yield* storage.fs.stat(file)
        if (info.type !== "File" || info.size > Herdr.maxSkillManifestBytes) return yield* new ManifestRejected()
        // Kept verbatim: leading indentation and the final newline are significant in Markdown.
        return yield* storage.fs.readFileString(file)
      }).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.isFailure(exit)) manifests.delete(id)
            Deferred.doneUnsafe(pending, exit)
          }),
        ),
      )
    }),
  )

export const persona = Effect.fn("HerdrInstructions.persona")(function* (
  input: Herdr.Instructions & { readonly id?: string },
  storage?: Storage,
) {
  const imported = storage
    ? yield* Effect.forEach(input.importedSkills ?? [], (skill) => {
        const directory = path.join(storage.data, Herdr.importedSkillsFolder, skill.id)
        return manifest(storage, skill, path.join(directory, "SKILL.md")).pipe(
          Effect.map((content) =>
            content.trim()
              ? [
                  `Imported skill ${JSON.stringify(skill.name)}`,
                  `Base directory for this skill: ${directory}`,
                  "Resolve the skill's relative paths from this directory.",
                  content,
                ].join("\n")
              : undefined,
          ),
          Effect.orElseSucceed(() => undefined),
          Effect.map((result) => result ?? `Imported skill ${JSON.stringify(skill.name)} is unavailable.`),
        )
      })
    : []

  const text = [
    // Trim only to detect blank fields: indentation and trailing whitespace are significant, as in manifests.
    input.rules?.trim() && `Rules:\n${input.rules}`,
    input.skills?.trim() && `Skills:\n${input.skills}`,
    ...imported,
  ]
    .filter(Boolean)
    .join("\n\n")
  const bytes = Herdr.personaBytes(text)
  // Never truncate or drop a manifest to fit: an over-budget persona is refused as a whole.
  if (bytes > Herdr.maxPersonaBytes)
    return yield* new PersonaBudgetError({ agent: input.id ?? "coordinator", bytes, limit: Herdr.maxPersonaBytes })
  return text
})

/**
 * Identifies the frozen persona inputs without reading files or task text, so a caller can tell
 * whether a primed CLI session still matches before it builds the prompt.
 */
export function personaRevision(input: Herdr.Instructions) {
  return createHash("sha256")
    .update(
      JSON.stringify([input.rules ?? "", input.skills ?? "", input.importedSkills?.map((skill) => skill.id) ?? []]),
    )
    .digest("hex")
    .slice(0, 16)
}

export function make(member: Herdr.Membership, storage?: Storage): Instructions.List {
  const profile = HerdrSession.profile(member)
  // A worker reads its own settings even when the coordinator's team has since turned it off.
  const worker = HerdrSession.configured(member).workers.find((item) => item.id === member.worker)
  const relays =
    !member.worker &&
    !member.consultation &&
    Herdr.lead(HerdrSession.configured(member), HerdrSession.hasSession) !== undefined
  const disabled = HerdrSession.disabledWorkers(member).join(", ")
  const label = JSON.stringify(HerdrSession.label(member))
  const scope =
    HerdrSession.behavior(member) === "planning"
      ? "Analyze and review plans. Leave implementation to a separate Programming session."
      : "Implement or review the assigned change within the scope the user requested."
  const roster = profile.workers
    .filter((item) => item.id !== worker?.id)
    .map((item) => `${item.id}${item.name ? ` (${JSON.stringify(item.name)})` : ""} [${item.engine}]`)
    .join(", ")
  const outside = profile.workers
    .filter((item) => item.engine !== "opencode")
    .map((item) => item.id)
    .join(", ")
  const guidance = [
    worker
      ? `You are worker "${worker.id}" for the active Herdr team ${label}. ${scope}`
      : `You coordinate the active Herdr team ${label}. ${scope}`,
    roster && `The worker IDs available to the herdr tool are: ${roster}.`,
    disabled &&
      `The user turned off these workers for now: ${disabled}. Do not contact them or wait for them; continue with the active team.`,
    worker
      ? "Use herdr to contact an active teammate, or send a concise question to coordinator when blocked. A teammate whose question you receive as a herdr-message gets your last message as the answer. When reviewing a submitted plan, inspect it with herdr_workflow (action: status, passing packageIDs to read specific packages) and record your own agree or object directly. Skip acknowledgements. Your assignment results are reported to the coordinator."
      : relays
        ? "OpenCode itself sends the user's messages to the workers, which a herdr-relay message shows, and shows the user their answers unmodified. Never answer, repeat, translate or summarize what was relayed. You are asked when the user addresses you, when you own the next step of a plan, or after the workers answered. Your job is the plan: when their answers settle or change it, write it with herdr_workflow in English, in the form your rules and skills require. When there is nothing to add to the plan, say so in one short sentence. Use the herdr tool only for the plan's own work, such as collecting agreements and running packages. Workers report asynchronously. Do not poll workers or resend work that is still running."
        : "Handle simple requests yourself. Delegate focused work only when needed. Workers run in parallel, keep their conversation between messages, can message each other directly, and report asynchronously. Only a worker on a custom CLI returns its result in the tool response. Do not poll workers or resend work that is still running.",
    worker
      ? "Write every artifact behind the coordinator in English: plans, reports, notes and peer messages, including what you send to the coordinator or a teammate. Only the coordinator's conversation with the user follows the user's language."
      : "Write and keep every artifact behind the coordinator in English: plans, reports, notes and peer messages to workers. Only your conversation with the user follows the user's language.",
    !worker &&
      "Translate questions and results into the user's language. Preserve technical identifiers. Consolidate questions, then send the answer to the worker that asked, with the relevant context. Translating an artifact for the user never changes it: the stored English artifact and its approval fingerprint stay exactly as they were, so show the translation only in the conversation.",
    !worker &&
      "Use herdr_workflow when executing structured multi-package plans: submit level-4 work packages (on edits, pass upsertPackages/removePackageIDs and send only changedPackages IDs to peers for re-agreement), collect peer agree/object on the exact fingerprint, request user approve_plan to lock the plan, then run start_package -> submit_report -> submit_review -> close_package (pass reportFromWorker on submit_report/submit_review to avoid repeating worker output, and startNext: true on batch_start/close_package to advance directly without extra turns).",
    !worker &&
      outside &&
      `These workers run outside OpenCode and cannot open the plan: ${outside}. To have one review it, send it the fingerprint and the full text of the packages it has not agreed to yet. Then record its answer with herdr_workflow (action: agree or object, worker: its ID). Never record an agreement that a worker did not give for that exact fingerprint.`,
    HerdrSession.canRequestPlanning(member) &&
      "When a design or requirements decision blocks implementation, call herdr_plan with the exact question, current work, relevant paths and the worker that needs the decision. Issue it alone. Planning's background report returns to this session automatically. Continue the original task using the decision, relaying just the relevant parts to the blocked worker. Ask the user only if the decision requires information or authorization they have not given.",
    member.consultation &&
      !worker &&
      "This is a read-only consultation for Programming. Answer the specific blocker. Prefer OpenCode workers and consult a subscription worker only when its expertise is needed. Return a concise decision, next steps and verification. If a decision requires user input, report the exact question to Programming instead of assuming an answer.",
  ]
    .filter(Boolean)
    .join("\n\n")
  return Instructions.make({
    key,
    codec: Schema.String,
    read: persona(worker ?? { ...profile, id: "coordinator" }, storage).pipe(
      Effect.map((personal) => [guidance, personal].filter(Boolean).join("\n\n")),
      // Refused blocks every observation with Instructions.InitializationBlocked before any model call, even when
      // the session already stores a persona: a new activation over budget must not run on the previous one.
      Effect.catchTag("HerdrInstructions.PersonaBudgetError", (error) =>
        Effect.logError(error.message, { agent: error.agent, bytes: error.bytes, limit: error.limit }).pipe(
          Effect.as(Instructions.refused(error.message)),
        ),
      ),
    ),
    render: {
      initial: (current) => current,
      changed: (previous, current) => (previous === current ? undefined : current),
    },
  })
}
