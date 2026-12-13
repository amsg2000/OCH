export * as HerdrInstructions from "./herdr.js"

import { Herdr } from "@opencode/schema/herdr"
import { Effect, FileSystem, Schema } from "effect"
import path from "node:path"
import { HerdrSession } from "../session/herdr.js"
import { Instructions } from "./index.js"

const key = Instructions.Key.make("core/herdr/team")
const maxInlineSkillBytes = 4 * 1024
const maxTotalInlineSkillBytes = 16 * 1024

type Storage = { fs: FileSystem.FileSystem; data: string }

export const persona = Effect.fn("HerdrInstructions.persona")(function* (input: Herdr.Instructions, storage?: Storage) {
  let remaining = maxTotalInlineSkillBytes
  const imported = storage
    ? yield* Effect.forEach(input.importedSkills ?? [], (skill) =>
        Effect.gen(function* () {
          const directory = path.join(storage.data, Herdr.importedSkillsFolder, skill.id)
          const manifest = path.join(directory, "SKILL.md")
          const info = yield* storage.fs.stat(manifest)

          if (info.type !== "File" || info.size > Herdr.maxSkillManifestBytes) return

          const size = Number(info.size)
          if (size > maxInlineSkillBytes || size > remaining) {
            return [
              `Imported skill ${JSON.stringify(skill.name)} (${Math.ceil(size / 1024)} KB, loaded on demand)`,
              `Manifest: ${manifest}`,
              `Base directory for this skill: ${directory}`,
              "Read the manifest only when this skill is relevant to the current task.",
            ].join("\n")
          }

          const content = (yield* storage.fs.readFileString(manifest)).trim()
          if (!content) return
          remaining -= size

          return [
            `Imported skill ${JSON.stringify(skill.name)}`,
            `Base directory for this skill: ${directory}`,
            "Resolve the skill's relative paths from this directory.",
            content,
          ].join("\n")
        }).pipe(
          Effect.orElseSucceed(() => undefined),
          Effect.map((result) => result ?? `Imported skill ${JSON.stringify(skill.name)} is unavailable.`),
        ),
      )
    : []

  return [
    input.rules?.trim() && `Rules:\n${input.rules.trim()}`,
    input.skills?.trim() && `Skills:\n${input.skills.trim()}`,
    ...imported,
  ]
    .filter(Boolean)
    .join("\n\n")
})

export function make(member: Herdr.Membership, storage?: Storage): Instructions.List {
  const profile = HerdrSession.profile(member)
  const worker = profile.workers.find((item) => item.id === member.worker)
  const label = JSON.stringify(HerdrSession.label(member))
  const scope =
    HerdrSession.behavior(member) === "planning"
      ? "Analyze and review plans. Leave implementation to a separate Programming session."
      : "Implement or review the assigned change within the scope the user requested."
  const roster = profile.workers
    .filter((item) => item.id !== worker?.id)
    .map((item) => `${item.id}${item.name ? ` (${JSON.stringify(item.name)})` : ""} [${item.engine}]`)
    .join(", ")
  const guidance = [
    worker
      ? `You are worker "${worker.id}" for the active Herdr team ${label}. ${scope}`
      : `You coordinate the active Herdr team ${label}. ${scope}`,
    roster && `The worker IDs available to the herdr tool are: ${roster}.`,
    worker
      ? "Use herdr to contact an active teammate, or send a concise question to coordinator when blocked. When reviewing a submitted plan, inspect it with herdr_workflow (action: status) and record your own agree or object directly. Skip acknowledgements. Your assignment results are reported to the coordinator."
      : "Handle simple requests yourself. Delegate focused work only when needed. Native workers report asynchronously. Subscription CLI workers run as persistent sessions (and on hc can run in parallel and message each other directly) and return their result in the tool response. Do not poll native workers or resend work that is still running.",
    worker
      ? "Write every artifact behind the coordinator in English: plans, reports, notes and peer messages, including what you send to the coordinator or a teammate. Only the coordinator's conversation with the user follows the user's language."
      : "Write and keep every artifact behind the coordinator in English: plans, reports, notes and peer messages to workers. Only your conversation with the user follows the user's language.",
    !worker &&
      "Translate questions and results into the user's language. Preserve technical identifiers. Consolidate questions, then send the answer to the worker that asked, with the relevant context. Translating an artifact for the user never changes it: the stored English artifact and its approval fingerprint stay exactly as they were, so show the translation only in the conversation.",
    !worker &&
      "Use herdr_workflow when executing structured multi-package plans: submit level-4 work packages (on edits, send only changedPackages to peers for re-agreement), collect peer agree/object on the exact fingerprint, request user approve_plan to lock the plan, then run start_package -> submit_report -> submit_review -> close_package (pass startNext: true on batch_start/close_package to advance directly without extra turns).",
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
    read: persona(worker ?? profile, storage).pipe(
      Effect.map((personal) => [guidance, personal].filter(Boolean).join("\n\n")),
    ),
    render: {
      initial: (current) => current,
      changed: (previous, current) => (previous === current ? undefined : current),
    },
  })
}
