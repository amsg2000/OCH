import { describe, expect } from "bun:test"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { Effect, FileSystem, Schema } from "effect"
import { Herdr } from "@opencode/schema/herdr"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { HerdrInstructions } from "@opencode/core/instructions/herdr"
import { Instructions } from "@opencode/core/instructions/index"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { SessionSchema } from "@opencode/core/session/schema"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, LayerNodePlatform.filesystem])))
const decodeText = Schema.decodeUnknownSync(Schema.String)
const decodeSettings = Schema.decodeUnknownSync(Herdr.Settings)
const decodeMembership = Schema.decodeUnknownSync(Herdr.Membership)

// Counts manifest reads through the real filesystem, so the cache is observed without mocking it.
const storage = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const data = yield* fs.makeTempDirectoryScoped()
  const reads: string[] = []
  const counted: FileSystem.FileSystem = {
    ...fs,
    readFileString: (file, encoding) => {
      reads.push(file)
      return fs.readFileString(file, encoding)
    },
  }
  HerdrInstructions.clearSkillCacheForTest()
  return { fs, data, reads, storage: { fs: counted, data } }
})

const importSkill = (fs: FileSystem.FileSystem, data: string, content: string, files: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const id = randomUUID()
    const directory = path.join(data, Herdr.importedSkillsFolder, id)
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(path.join(directory, "SKILL.md"), content)
    for (const [name, text] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(directory, name)), { recursive: true })
      yield* fs.writeFileString(path.join(directory, name), text)
    }
    return { id, directory, manifest: path.join(directory, "SKILL.md") }
  })

const team = (input: {
  coordinator?: Herdr.Instructions
  alpha?: Herdr.Instructions
  beta?: Herdr.Instructions
}): Herdr.Settings => ({
  programming: {
    ...input.coordinator,
    workers: [
      { id: "alpha", engine: "opencode", ...input.alpha },
      { id: "beta", engine: "opencode", ...input.beta },
    ],
  },
})

const read = (member: Herdr.Membership, files?: { fs: FileSystem.FileSystem; data: string }) =>
  Instructions.read(HerdrInstructions.make(member, files)).pipe(Effect.map((entries) => decodeText(entries[0]?.value)))

const sizedManifest = (title: string, bytes: number) => {
  const line = `${title}: keep the checks short and specific ✓\n`
  return `# ${title}\n${line.repeat(Math.ceil(bytes / Herdr.personaBytes(line)))}`
}

describe("Herdr persona", () => {
  it.live("embeds a manifest larger than 4 KiB in full", () =>
    Effect.gen(function* () {
      const setup = yield* storage
      // Starts with an indented code block and ends with a newline, both significant in Markdown.
      const content = `    npm run check -- --strict\n\n${sizedManifest("Large skill", 10 * 1024)}`
      const skill = yield* importSkill(setup.fs, setup.data, content)

      expect(Herdr.personaBytes(content)).toBeGreaterThan(10 * 1024)
      expect(content.endsWith("\n")).toBe(true)
      const text = yield* HerdrInstructions.persona(
        { importedSkills: [{ id: skill.id, name: "large-skill" }] },
        setup.storage,
      )

      expect(text).toContain(`Resolve the skill's relative paths from this directory.\n${content}`)
      expect(text.endsWith(content)).toBe(true)
      expect(text).toContain(`Base directory for this skill: ${skill.directory}`)
      expect(text).not.toContain("loaded on demand")
      expect(text).not.toContain("Read the manifest only")
    }),
  )

  it.live("reads a shared manifest once across concurrent consumers, steps and sessions", () =>
    Effect.gen(function* () {
      const setup = yield* storage
      const skill = yield* importSkill(setup.fs, setup.data, sizedManifest("Shared skill", 6 * 1024))
      const importedSkills = [{ id: skill.id, name: "shared" }]
      const settings = team({ alpha: { importedSkills }, beta: { importedSkills } })
      const alpha = { settings, mode: "programming", worker: "alpha" } as const
      const beta = { settings, mode: "programming", worker: "beta" } as const

      const [first, second] = yield* Effect.all(
        [read(alpha, setup.storage), read(beta, setup.storage)],
        { concurrency: "unbounded" },
      )
      // Later steps of the same session, and another session over the same import.
      const step = yield* read(alpha, setup.storage)
      const reopened = yield* read({ ...alpha, activation: randomUUID() }, setup.storage)

      expect(first).toContain("Shared skill")
      expect(second).toContain("Shared skill")
      expect(step).toBe(first)
      expect(reopened).toBe(first)
      expect(setup.reads.filter((file) => file === skill.manifest)).toHaveLength(1)
    }),
  )

  it.live("keeps the imported copy and its relative files after the download is deleted", () =>
    Effect.gen(function* () {
      const setup = yield* storage
      const source = path.join(setup.data, "download", "review-docs")
      const content = "# Review docs\nFollow references/checklist.md."
      yield* setup.fs.makeDirectory(path.join(source, "references"), { recursive: true })
      yield* setup.fs.writeFileString(path.join(source, "SKILL.md"), content)
      yield* setup.fs.writeFileString(path.join(source, "references", "checklist.md"), "Verify the examples.")
      const id = randomUUID()
      const directory = path.join(setup.data, Herdr.importedSkillsFolder, id)
      yield* setup.fs.makeDirectory(path.dirname(directory), { recursive: true })
      yield* setup.fs.copy(source, directory)
      yield* setup.fs.remove(path.join(setup.data, "download"), { recursive: true })

      const member = {
        settings: team({ alpha: { importedSkills: [{ id, name: "review-docs" }] } }),
        mode: "programming",
        worker: "alpha",
      } as const
      const opened = yield* read(member, setup.storage)
      const reopened = yield* read({ ...member, activation: randomUUID() }, setup.storage)
      // A new process starts with an empty cache and reads the imported copy again.
      HerdrInstructions.clearSkillCacheForTest()
      const restarted = yield* read(member, setup.storage)

      expect(yield* setup.fs.exists(source)).toBe(false)
      expect(opened).toContain(content)
      expect(opened).toContain(`Base directory for this skill: ${directory}`)
      expect(opened).not.toContain("is unavailable")
      expect(reopened).toBe(opened)
      expect(restarted).toBe(opened)
      expect(yield* setup.fs.readFileString(path.join(directory, "references", "checklist.md"))).toBe(
        "Verify the examples.",
      )
    }),
  )

  it.live("gives each agent only its own persona and keeps an active session's membership frozen", () =>
    Effect.gen(function* () {
      const settings = team({
        coordinator: { rules: "COORDINATOR-RULES", skills: "COORDINATOR-SKILLS" },
        alpha: { rules: "ALPHA-RULES", skills: "ALPHA-SKILLS" },
        beta: { rules: "BETA-RULES", skills: "BETA-SKILLS" },
      })
      const activation = randomUUID()
      // The session stores its membership as JSON when the team is activated.
      const active = decodeMembership(
        JSON.parse(JSON.stringify({ settings, mode: "programming", worker: "alpha", activation })),
      )
      const coordinator = yield* read({ settings, mode: "programming" })
      const alpha = yield* read(active)
      const beta = yield* read({ settings, mode: "programming", worker: "beta" })

      expect(coordinator).toContain("COORDINATOR-RULES")
      expect(coordinator).toContain("COORDINATOR-SKILLS")
      expect(coordinator).not.toMatch(/ALPHA-|BETA-/)
      expect(alpha).toContain("ALPHA-RULES")
      expect(alpha).toContain("ALPHA-SKILLS")
      expect(alpha).not.toMatch(/COORDINATOR-|BETA-/)
      expect(beta).toContain("BETA-RULES")
      expect(beta).toContain("BETA-SKILLS")
      expect(beta).not.toMatch(/COORDINATOR-|ALPHA-/)

      const [source] = HerdrInstructions.make(active)
      expect(source.changed(alpha, alpha)).toBeUndefined()
      expect(source.changed(alpha, beta)).toBe(beta)

      const saved = team({
        coordinator: { rules: "COORDINATOR-RULES" },
        alpha: { rules: "ALPHA-EDITED" },
        beta: { rules: "BETA-RULES" },
      })
      const unchanged = yield* read(active)
      const next = yield* read({ settings: saved, mode: "programming", worker: "alpha", activation: randomUUID() })

      expect(unchanged).toBe(alpha)
      expect(source.changed(alpha, unchanged)).toBeUndefined()
      expect(unchanged).not.toContain("ALPHA-EDITED")
      expect(next).toContain("ALPHA-EDITED")
      expect(next).not.toContain("ALPHA-RULES")
    }),
  )

  it.live("refuses an oversized legacy persona with a typed error and blocks initial instructions", () =>
    Effect.gen(function* () {
      const setup = yield* storage
      const { db } = yield* Database.Service
      const first = yield* importSkill(setup.fs, setup.data, sizedManifest("First skill", 40 * 1024))
      const second = yield* importSkill(setup.fs, setup.data, sizedManifest("Second skill", 40 * 1024))
      // Recorded before imports stored `bytes`: the estimate cannot see the manifests.
      const raw = JSON.parse(
        JSON.stringify(
          team({
            alpha: {
              rules: "Keep the change small.",
              importedSkills: [
                { id: first.id, name: "first" },
                { id: second.id, name: "second" },
              ],
            },
          }),
        ),
      )
      const settings = decodeSettings(raw)
      const member = decodeMembership({ settings: raw, mode: "programming", worker: "alpha" })
      const alpha = Herdr.profile(settings, "programming").workers.find((worker) => worker.id === "alpha")
      if (!alpha) throw new Error("alpha is missing from the decoded profile")

      expect(alpha.importedSkills?.every((skill) => skill.bytes === undefined)).toBe(true)
      expect(Herdr.estimatedPersonaBytes(alpha)).toBeLessThan(Herdr.maxPersonaBytes)

      const error = yield* HerdrInstructions.persona(alpha, setup.storage).pipe(Effect.flip)

      expect(error).toBeInstanceOf(HerdrInstructions.PersonaBudgetError)
      expect(error.agent).toBe("alpha")
      expect(error.limit).toBe(Herdr.maxPersonaBytes)
      expect(error.bytes).toBeGreaterThan(Herdr.maxPersonaBytes)
      expect(error.message).toContain("Herdr Settings")
      expect(error.message).toContain('"alpha"')

      const sessionID = SessionSchema.ID.make("ses_herdr_persona_oversized")
      const blocked = yield* InstructionState.observe(
        db,
        HerdrInstructions.make(member, setup.storage),
        sessionID,
      ).pipe(Effect.flip)

      expect(blocked).toBeInstanceOf(Instructions.InitializationBlocked)
      expect(blocked.keys).toEqual([Instructions.Key.make("core/herdr/team")])
      expect(yield* InstructionState.current(db, sessionID)).toBeUndefined()
    }),
  )
})
