import { describe, expect } from "bun:test"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { AssistantMessage, LanguageModel, Usage, type LLMRequest } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/internal/protocols"
import { TestAI } from "@opencode/ai/testing"
import { eq } from "drizzle-orm"
import { Effect, FileSystem, Layer, Schema, Stream } from "effect"
import { Herdr } from "@opencode/schema/herdr"
import { Money } from "@opencode/schema/money"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { aiClient } from "@opencode/core/effect/app-node-platform"
import { Flag } from "@opencode/core/flag"
import { Instance } from "@opencode/core/instance/service"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { InstructionBuiltIns } from "@opencode/core/instructions/builtins"
import { HerdrInstructions } from "@opencode/core/instructions/herdr"
import { Instructions } from "@opencode/core/instructions/index"
import { Location } from "@opencode/core/location"
import { McpInstructions } from "@opencode/core/mcp/instructions"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { ReferenceInstructions } from "@opencode/core/reference/instructions"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionContext } from "@opencode/core/session/context"
import { SessionGenerate } from "@opencode/core/session/generate"
import { SessionHistory } from "@opencode/core/session/history"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionSchema } from "@opencode/core/session/schema"
import { InstructionStateTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SkillInstructions } from "@opencode/core/skill/instructions"
import { Tool } from "@opencode/core/tool"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "./fixture/global"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, LayerNodePlatform.filesystem, Bus.node, SessionProjector.node]),
    [Bus.node.replace(Bus.configured({ persist: true }))],
  ),
)
const decodeText = Schema.decodeUnknownSync(Schema.String)
const decodeSettings = Schema.decodeUnknownSync(Herdr.Settings)
const decodeMembership = Schema.decodeUnknownSync(Herdr.Membership)
const decodePersona = Schema.decodeUnknownSync(Herdr.Persona)
const decodeJson = Schema.decodeUnknownSync(Schema.Json)
const herdrKey = Instructions.Key.make("core/herdr/team")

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

// Two manifests of about 40 KiB each, imported before skills recorded `bytes`: only reading them shows the overflow.
const oversizedSkills = (fs: FileSystem.FileSystem, data: string) =>
  Effect.forEach(
    [
      { name: "first", content: sizedManifest("First skill", 40 * 1024) },
      { name: "second", content: sizedManifest("Second skill", 40 * 1024) },
    ],
    (skill) => importSkill(fs, data, skill.content).pipe(Effect.map((imported) => ({ ...skill, ...imported }))),
  )

// The UTF-8 size of the persona HerdrInstructions.persona assembles from these rules and fully embedded manifests.
const personaBytes = (
  rules: string,
  skills: ReadonlyArray<{ readonly name: string; readonly directory: string; readonly content: string }>,
) =>
  new TextEncoder().encode(
    [
      `Rules:\n${rules}`,
      ...skills.map((skill) =>
        [
          `Imported skill ${JSON.stringify(skill.name)}`,
          `Base directory for this skill: ${skill.directory}`,
          "Resolve the skill's relative paths from this directory.",
          skill.content,
        ].join("\n"),
      ),
    ].join("\n\n"),
  ).byteLength

const expectRefused = (error: unknown, agent: string, bytes: number) => {
  expect(error).toBeInstanceOf(Instructions.InitializationBlocked)
  if (!(error instanceof Instructions.InitializationBlocked)) return
  expect(error.keys).toEqual([herdrKey])
  expect(error.message).toContain("Herdr Settings")
  expect(error.message).toContain(`"${agent}"`)
  expect(error.message).toContain(`is ${bytes} bytes of UTF-8 text`)
  expect(error.message).toContain("65536")
}

const createSession = (db: Database.Interface["db"], sessionID: SessionSchema.ID) =>
  Effect.gen(function* () {
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: sessionID,
        directory: "/project",
        title: "Herdr persona",
        version: "test",
      })
      .run()
      .pipe(Effect.orDie)
  })

const storedState = (db: Database.Interface["db"], sessionID: SessionSchema.ID) =>
  db
    .select()
    .from(InstructionStateTable)
    .where(eq(InstructionStateTable.session_id, sessionID))
    .get()
    .pipe(Effect.orDie)

const nonHerdr = Instructions.make({
  key: Instructions.Key.make("test/context"),
  codec: Schema.String,
  read: Effect.succeed("Base context"),
  render: { initial: String, changed: (_previous, current) => current },
})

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

  it.live("renders configured rules and skills verbatim, keeping indentation and trailing whitespace", () =>
    Effect.gen(function* () {
      const rules = "    indented code\n  - α  \n"
      const skills = "\t🧰 skill  \n"

      expect(yield* HerdrInstructions.persona({ rules, skills })).toBe(
        "Rules:\n    indented code\n  - α  \n\n\nSkills:\n\t🧰 skill  \n",
      )
      expect(yield* HerdrInstructions.persona({ rules: "   \t\n  ", skills: "   \t\n  " })).toBe("")
      expect(yield* HerdrInstructions.persona({ rules: "   \t\n  ", skills })).toBe("Skills:\n\t🧰 skill  \n")
    }),
  )

  it.live("counts preserved whitespace of configured fields against the exact UTF-8 budget", () =>
    Effect.gen(function* () {
      const setup = yield* storage
      const rules = "  rule α  \n"
      const skills = "\t🧰 skill\n  "
      const skill = yield* importSkill(setup.fs, setup.data, "# Budget\n")
      // Everything before the manifest body, measured independently of Herdr.personaBytes.
      const prefix = [
        `Rules:\n${rules}`,
        `Skills:\n${skills}`,
        [
          'Imported skill "budget"',
          `Base directory for this skill: ${skill.directory}`,
          "Resolve the skill's relative paths from this directory.",
          "",
        ].join("\n"),
      ].join("\n\n")
      const body = "# Budget\n" + "x".repeat(65_536 - Buffer.byteLength(prefix, "utf8") - "# Budget\n".length)
      // Written before the first read, so the manifest cache holds this exact body.
      yield* setup.fs.writeFileString(skill.manifest, body)
      const persona = (input: { rules: string; skills: string }) =>
        HerdrInstructions.persona(
          decodePersona({
            id: "alpha",
            engine: "opencode",
            ...input,
            importedSkills: [{ id: skill.id, name: "budget" }],
          }),
          setup.storage,
        )

      const text = yield* persona({ rules, skills })
      expect(Buffer.byteLength(text, "utf8")).toBe(65_536)
      expect(text).toBe(prefix + body)

      // One more byte of preserved whitespace; trimming would have kept the persona at or under the limit.
      const error = yield* persona({ rules: ` ${rules}`, skills }).pipe(Effect.flip)
      expect(error).toBeInstanceOf(HerdrInstructions.PersonaBudgetError)
      expect(error.bytes).toBe(65_537)
      expect(error.limit).toBe(65_536)
      expect(error.agent).toBe("alpha")
      const trailing = yield* persona({ rules, skills: `${skills} ` }).pipe(Effect.flip)
      expect(trailing.bytes).toBe(65_537)
    }),
  )

  it.live("gives each agent only its own persona and keeps an active session's membership frozen", () =>
    Effect.gen(function* () {
      const configured = {
        coordinator: { rules: "    COORDINATOR-RULES\n  - keep  \n", skills: "\tCOORDINATOR-SKILLS  \n\n" },
        alpha: { rules: "  ALPHA-RULES\n    code  \n", skills: "\t- ALPHA-SKILLS \n" },
        beta: { rules: "BETA-RULES  ", skills: "   BETA-SKILLS\n" },
      }
      const settings = team(configured)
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
      // Indentation and trailing whitespace of each configured field reach the rendered instructions unchanged.
      ;[
        { text: coordinator, persona: configured.coordinator },
        { text: alpha, persona: configured.alpha },
        { text: beta, persona: configured.beta },
      ].forEach((item) => {
        expect(item.text).toContain(`Rules:\n${item.persona.rules}`)
        expect(item.text).toContain(`Skills:\n${item.persona.skills}`)
      })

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
      yield* createSession(db, sessionID)
      const blocked = yield* InstructionState.observe(
        db,
        HerdrInstructions.make(member, setup.storage),
        sessionID,
      ).pipe(Effect.flip)

      expect(blocked).toBeInstanceOf(Instructions.InitializationBlocked)
      expect(blocked.keys).toEqual([Instructions.Key.make("core/herdr/team")])
      expect(yield* InstructionState.current(db, sessionID)).toBeUndefined()

      // The refusal carries the actionable size, measured on the UTF-8 text the persona would embed.
      const bytes = personaBytes("Keep the change small.", [
        { name: "first", directory: first.directory, content: yield* setup.fs.readFileString(first.manifest) },
        { name: "second", directory: second.directory, content: yield* setup.fs.readFileString(second.manifest) },
      ])
      expect(error.bytes).toBe(bytes)
      expectRefused(blocked, "alpha", bytes)
      const previewed = yield* SessionHistory.preview(
        db,
        sessionID,
        HerdrInstructions.make(member, setup.storage),
        "latest",
      ).pipe(Effect.flip)
      expectRefused(previewed, "alpha", bytes)
      expect(yield* InstructionState.current(db, sessionID)).toBeUndefined()
      expect(yield* storedState(db, sessionID)).toBeUndefined()
    }),
  )

  it.live("refuses an oversized persona after a non-Herdr baseline and keeps the stored state", () =>
    Effect.gen(function* () {
      const setup = yield* storage
      const { db } = yield* Database.Service
      const bus = yield* Bus.Service
      const sessionID = SessionSchema.ID.make("ses_herdr_persona_after_plain")
      yield* createSession(db, sessionID)
      yield* InstructionState.prepare(db, bus, nonHerdr, sessionID)
      const before = yield* storedState(db, sessionID)
      const current = yield* InstructionState.current(db, sessionID)
      expect(current).toEqual({ "test/context": Instructions.hash("Base context") })

      const skills = yield* oversizedSkills(setup.fs, setup.data)
      const member = decodeMembership(
        decodeJson(
          JSON.parse(
            JSON.stringify({
              settings: team({
                alpha: {
                  rules: "Keep the change small.",
                  importedSkills: skills.map((skill) => ({ id: skill.id, name: skill.name })),
                },
              }),
              mode: "programming",
              worker: "alpha",
              activation: randomUUID(),
            }),
          ),
        ),
      )
      const instructions = Instructions.combine([nonHerdr, HerdrInstructions.make(member, setup.storage)])
      const bytes = personaBytes("Keep the change small.", skills)

      expectRefused(yield* InstructionState.observe(db, instructions, sessionID).pipe(Effect.flip), "alpha", bytes)
      expectRefused(
        yield* SessionHistory.preview(db, sessionID, instructions, "latest").pipe(Effect.flip),
        "alpha",
        bytes,
      )
      expect(yield* InstructionState.current(db, sessionID)).toEqual(current)
      expect(yield* storedState(db, sessionID)).toEqual(before)
    }),
  )

  it.live("refuses a new over-budget activation over a stored persona until a corrected activation", () =>
    Effect.gen(function* () {
      const setup = yield* storage
      const { db } = yield* Database.Service
      const bus = yield* Bus.Service
      const sessionID = SessionSchema.ID.make("ses_herdr_persona_reactivated")
      yield* createSession(db, sessionID)
      const activate = (alpha: Herdr.Instructions) =>
        decodeMembership(
          decodeJson(
            JSON.parse(
              JSON.stringify({
                settings: team({ alpha }),
                mode: "programming",
                worker: "alpha",
                activation: randomUUID(),
              }),
            ),
          ),
        )

      const valid = activate({ rules: "BASELINE-RULES" })
      yield* InstructionState.prepare(db, bus, HerdrInstructions.make(valid, setup.storage), sessionID)
      const before = yield* storedState(db, sessionID)
      const current = yield* InstructionState.current(db, sessionID)
      expect(current?.[herdrKey]).toBe(Instructions.hash(yield* read(valid, setup.storage)))

      const skills = yield* oversizedSkills(setup.fs, setup.data)
      const oversized = HerdrInstructions.make(
        activate({
          rules: "Keep the change small.",
          importedSkills: skills.map((skill) => ({ id: skill.id, name: skill.name })),
        }),
        setup.storage,
      )
      const bytes = personaBytes("Keep the change small.", skills)

      // The stored persona must not stand in for the refused one.
      expectRefused(yield* InstructionState.observe(db, oversized, sessionID).pipe(Effect.flip), "alpha", bytes)
      expectRefused(yield* SessionHistory.preview(db, sessionID, oversized, "latest").pipe(Effect.flip), "alpha", bytes)
      expect(yield* InstructionState.current(db, sessionID)).toEqual(current)
      expect(yield* storedState(db, sessionID)).toEqual(before)

      const small = yield* importSkill(setup.fs, setup.data, "# Small skill\nCORRECTED-SKILL")
      const corrected = activate({ rules: "CORRECTED-RULES", importedSkills: [{ id: small.id, name: "small" }] })
      const instructions = HerdrInstructions.make(corrected, setup.storage)
      const text = yield* read(corrected, setup.storage)
      expect(text).toContain("CORRECTED-RULES")
      expect(text).toContain("CORRECTED-SKILL")

      const previewed = yield* SessionHistory.preview(db, sessionID, instructions, "latest")
      expect(previewed.instructionUpdate).toBe(text)
      const observation = yield* InstructionState.observe(db, instructions, sessionID)
      expect(observation.delta).toEqual({ [herdrKey]: Instructions.hash(text) })
      yield* InstructionState.commit(db, bus, instructions, observation)
      expect(yield* InstructionState.current(db, sessionID)).toEqual({ [herdrKey]: Instructions.hash(text) })
    }),
  )
})

const requests: LLMRequest[] = []
const model = LanguageModel.make({ id: "herdr-persona-model", provider: "test", route: OpenAIChat.route })
const herdrFlags = Layer.sync(Flag.Service, () => {
  const current = () => ({
    ...Flag.resolve({ entries: [], channel: "local" }),
    herdr: { enabled: true, source: "config" as const },
  })
  return Flag.Service.of({
    current,
    changes: () => Stream.never,
    all: Effect.sync(current),
    enabled: (key) => Effect.sync(() => current()[key].enabled),
  })
})
const generateIt = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      LayerNodePlatform.filesystem,
      Global.node,
      Bus.node,
      Project.node,
      SessionProjector.node,
      SessionStore.node,
      Agent.node,
      InstructionBuiltIns.node,
      SessionContext.node,
      PluginHooks.node,
      aiClient,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Global.node.replace(tempGlobalLayer),
      Flag.node.replace(herdrFlags),
      aiClient.replace(
        TestAI.layer({
          stream: () => Stream.die(new Error("unused")),
          generate: (request) =>
            Effect.sync(() => {
              requests.push(request)
              return {
                message: new AssistantMessage({ role: "assistant", content: [{ type: "text", text: "Answer" }] }),
                usage: new Usage({
                  inputTokens: 10,
                  outputTokens: 2,
                  nonCachedInputTokens: 10,
                  cacheReadInputTokens: 0,
                  cacheWriteInputTokens: 0,
                }),
                finish: { reason: "stop" as const },
              }
            }),
        }),
      ),
      SessionRunnerModel.node.replace(
        Layer.mock(SessionRunnerModel.Service)({
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: () =>
            Effect.succeed(
              SessionRunnerModel.resolved(model, {
                capabilities: { tools: true, input: ["text"], output: ["text"] },
                cost: [
                  {
                    input: Money.USDPerMillionTokens.make(0),
                    output: Money.USDPerMillionTokens.make(0),
                    cache: { read: Money.USDPerMillionTokens.make(0), write: Money.USDPerMillionTokens.make(0) },
                  },
                ],
                limit: { context: 200_000, output: 32_000 },
              }),
            ),
        }),
      ),
      InstructionBuiltIns.node.replace(
        Layer.mock(InstructionBuiltIns.Service, { load: () => Effect.succeed(Instructions.empty) }),
      ),
      InstructionDiscovery.node.replace(
        Layer.mock(InstructionDiscovery.Service, {
          project: true,
          global: true,
          claude: true,
          load: () => Effect.succeed(Instructions.empty),
        }),
      ),
      SkillInstructions.node.replace(
        Layer.mock(SkillInstructions.Service, { load: () => Effect.succeed(Instructions.empty) }),
      ),
      ReferenceInstructions.node.replace(
        Layer.mock(ReferenceInstructions.Service, { load: () => Effect.succeed(Instructions.empty) }),
      ),
      McpInstructions.node.replace(
        Layer.mock(McpInstructions.Service, { load: () => Effect.succeed(Instructions.empty) }),
      ),
      PluginSupervisor.node.replace(Layer.empty),
      Tool.node.replace(
        Layer.mock(Tool.Service, {
          snapshot: () => Effect.succeed({ definitions: [], execute: () => Effect.die(new Error("unused")) }),
          transform: () => Effect.die(new Error("unused")),
        }),
      ),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
    ],
  ),
)

describe("Herdr persona generation", () => {
  generateIt.live("dispatches nothing for an over-budget activation and the corrected persona after reactivation", () =>
    Effect.gen(function* () {
      requests.length = 0
      HerdrInstructions.clearSkillCacheForTest()
      const { db } = yield* Database.Service
      const bus = yield* Bus.Service
      const fs = yield* FileSystem.FileSystem
      const data = (yield* Global.Service).data
      const projects = yield* Project.Service
      const store = yield* SessionStore.Service
      const agents = yield* Agent.Service
      const context = yield* SessionContext.Service
      const instances = Instance.Service.of({
        provide: () =>
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(SessionContext.Service, context),
              Layer.mock(Plugin.Service, { awaitActivation: Effect.die(new Error("generation awaited plugins")) }),
            ) as Layer.Layer<Instance.Services>,
          ),
      })
      yield* agents.transform((editor) =>
        editor.update(Agent.ID.make("build"), (agent) => {
          agent.mode = "primary"
        }),
      )
      // The coordinator's membership as a Herdr activation stores it in the session's metadata.
      const activation = (coordinator: Herdr.Instructions) =>
        decodeJson(
          JSON.parse(
            JSON.stringify({
              settings: { programming: { ...coordinator, workers: [] } },
              mode: "programming",
              activation: randomUUID(),
            }),
          ),
        )
      const sessionID = SessionSchema.ID.make("ses_herdr_persona_generate")
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: (yield* projects.resolve(AbsolutePath.make("/project"))).id,
          slug: "herdr-persona-generate",
          directory: "/project",
          title: "Herdr persona generate",
          version: "test",
          agent: Agent.ID.make("build"),
          metadata: { herdr: activation({ rules: "BASELINE-RULES" }) },
        })
        .run()
        .pipe(Effect.orDie)
      const activate = (coordinator: Herdr.Instructions) =>
        Effect.gen(function* () {
          yield* db
            .update(SessionTable)
            .set({ metadata: { herdr: activation(coordinator) } })
            .where(eq(SessionTable.id, sessionID))
            .run()
            .pipe(Effect.orDie)
          const session = yield* store.get(sessionID)
          if (!session) return yield* Effect.die(new Error("Session fixture missing"))
          return session
        })
      const generate = (session: SessionSchema.Info) =>
        SessionGenerate.generate({ session, prompt: "Summarize privately", history: true, awaitPlugins: false }).pipe(
          Effect.provideService(Instance.Service, instances),
        )

      // The session already has instruction state with a valid Herdr persona.
      const baseline = yield* context.select(sessionID)
      yield* InstructionState.prepare(db, bus, baseline.instructions, sessionID)
      expect((yield* InstructionState.current(db, sessionID))?.[herdrKey]).toBeDefined()
      const before = yield* storedState(db, sessionID)

      const skills = yield* oversizedSkills(fs, data)
      const oversized = yield* activate({
        rules: "Keep the change small.",
        importedSkills: skills.map((skill) => ({ id: skill.id, name: skill.name })),
      })
      expectRefused(
        yield* generate(oversized).pipe(Effect.flip),
        "coordinator",
        personaBytes("Keep the change small.", skills),
      )
      expect(requests).toHaveLength(0)
      expect(yield* storedState(db, sessionID)).toEqual(before)

      const small = yield* importSkill(fs, data, "# Small skill\nCORRECTED-SKILL")
      const corrected = yield* activate({
        rules: "CORRECTED-RULES",
        importedSkills: [{ id: small.id, name: "small" }],
      })
      expect((yield* generate(corrected)).text).toBe("Answer")
      expect(requests).toHaveLength(1)
      const sent = JSON.stringify({ system: requests[0]?.system, messages: requests[0]?.messages })
      expect(sent).toContain("CORRECTED-RULES")
      expect(sent).toContain("CORRECTED-SKILL")
      expect(sent).not.toContain("First skill")
    }),
  )
})
