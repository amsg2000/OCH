import { describe, expect } from "bun:test"
import { HerdrActivity } from "@opencode/core/herdr/activity"
import { HerdrWorkflowEngine } from "@opencode/core/herdr/workflow"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { Session } from "@opencode/core/session"
import { HerdrSession } from "@opencode/core/session/herdr"
import type { WorkerStatus } from "@opencode/protocol/groups/herdr"
import { Agent } from "@opencode/schema/agent"
import type { Herdr } from "@opencode/schema/herdr"
import { HerdrWorkflow } from "@opencode/schema/herdr-workflow"
import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { SessionMessage } from "@opencode/schema/session-message"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { DateTime, Deferred, Effect, Fiber, Layer } from "effect"
import { Flag } from "@opencode/core/flag"
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { withEnv } from "../../core/test/fixture/env"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"
import { makeHerdr } from "../src/handlers/herdr"

const pkg = (id: string, objective = "Implement the feature cleanly"): HerdrWorkflow.WorkPackage => ({
  id: HerdrWorkflow.PackageID.make(id),
  title: `Package ${id}`,
  status: "todo",
  retries: 0,
  dependsOn: [],
  objective,
  steps: "1. Edit file\n2. Run tests",
  tools: "bun test",
  files: ["src/index.ts"],
  acceptance: "All unit tests pass",
  acceptanceCommand: "echo ok",
  constraints: "No unrelated edits",
})

// The default programming profile without saved settings: implementer and reviewer must both agree.
const peers = ["implementer", "reviewer"]

function submitted(previous: HerdrWorkflow.State | undefined, packages: HerdrWorkflow.WorkPackage[]) {
  const result = HerdrWorkflowEngine.submitPlan(previous, packages)
  if (!result.ok) throw new Error(result.error)
  return result.state
}

const agreed = (state: HerdrWorkflow.State, workers = peers) =>
  workers.reduce((next, worker) => HerdrWorkflowEngine.recordAgreement(next, worker, 1), state)

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")

const closedRun = (packageID: string): HerdrWorkflow.PackageRun => ({
  packageID: HerdrWorkflow.PackageID.make(packageID),
  executorReport: "Implemented the change.",
  reviewerReport: "VERDICT: PASS",
  verdict: "PASS",
  findings: [],
  revisionHash: "a".repeat(64),
  closedAt: 1_700_000_000_000,
})

const info = (input: {
  id: string
  metadata?: Session.Info["metadata"]
  parentID?: Session.ID
  projectID?: Project.ID
  directory?: string
  updated?: number
  idle?: number
  outcome?: Session.Info["outcome"]
}) =>
  Session.Info.make({
    id: Session.ID.make(input.id),
    parentID: input.parentID,
    projectID: input.projectID ?? Project.ID.global,
    title: `Session ${input.id}`,
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: {
      created: DateTime.makeUnsafe(0),
      updated: DateTime.makeUnsafe(input.updated ?? 0),
      idle: input.idle === undefined ? undefined : DateTime.makeUnsafe(input.idle),
    },
    outcome: input.outcome,
    location: Location.Ref.make({ directory: AbsolutePath.make(input.directory ?? "/project") }),
    metadata: input.metadata,
  })

const reply = (id: string, text: string) =>
  SessionMessage.Assistant.make({
    id: SessionMessage.ID.make(id),
    type: "assistant",
    agent: Agent.ID.make("build"),
    model: { providerID: Provider.ID.make("test"), id: Model.ID.make("model") },
    content: [{ type: "text", text }],
    finish: "stop",
    time: { created: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(1) },
  })

const coordinatorInfo = (id: string, extra: Omit<Parameters<typeof info>[0], "id" | "metadata"> = {}) =>
  info({ id, metadata: { herdr: { settings: {} } }, ...extra })

// In-memory Session and KV services. `active` lists the sessions reported as running.
function fixture(
  sessionList: Session.Info[],
  options: {
    active?: Session.ID[]
    environment?: { global: Global.Interface }
    messages?: (sessionID: Session.ID) => SessionMessage.Info[]
  } = {},
) {
  const sessions = new Map(sessionList.map((item) => [item.id, item]))
  const values = new Map<string, KV.Value>()
  const writes: string[] = []
  const kv = KV.Service.of({
    get: (key) =>
      Effect.sync(() => {
        const value = values.get(key)
        return value === undefined ? undefined : structuredClone(value)
      }),
    set: (key, value) =>
      Effect.sync(() => {
        writes.push(key)
        values.set(key, structuredClone(value))
      }),
    remove: () => Effect.die("unused KV.remove"),
    scan: () => Effect.die("unused KV.scan"),
  })
  const base = Layer.mergeAll(
    Layer.succeed(KV.Service, kv),
    Layer.mock(Session.Service, {
      get: (sessionID) => {
        const session = sessions.get(sessionID)
        return session ? Effect.succeed(session) : Effect.fail(new Session.NotFoundError({ sessionID }))
      },
      list: (input) =>
        Effect.succeed({
          data: [...sessions.values()].filter(
            (session) =>
              (input?.project === undefined || session.projectID === input.project) &&
              (input?.parentID !== null || session.parentID === undefined),
          ),
          cursor: {},
        }),
      active: Effect.sync(() => new Set(options.active ?? [])),
      context: (sessionID) => Effect.sync(() => options.messages?.(sessionID) ?? []),
      // Layer.mock requires nested service objects; these handlers never revert.
      revert: {
        stage: () => Effect.die("unused Session.revert.stage"),
        clear: () => Effect.die("unused Session.revert.clear"),
        commit: () => Effect.die("unused Session.revert.commit"),
      },
    }),
  )
  const environment = options.environment
  const layer = environment
    ? Layer.mergeAll(
        base,
        Layer.succeed(Global.Service, environment.global),
        // No hc socket exists under the private state directory, so no process is ever started.
        Layer.mock(AppProcess.Service, {}),
      )
    : base
  return {
    kv,
    writes,
    // Writes the raw value, so legacy records without newer optional fields can be stored.
    seedRaw: (coordinatorID: Session.ID, value: KV.Value) =>
      Effect.sync(() => values.set(`herdr:workflow:${coordinatorID}`, structuredClone(value))),
    seed: (coordinatorID: Session.ID, state: HerdrWorkflow.State) => HerdrWorkflowEngine.save(kv, coordinatorID, state),
    herdr: makeHerdr.pipe(Effect.provide(layer)),
  }
}

// Holds coordinatorID's shared permit until `release` completes.
const hold = Effect.fn(function* (coordinatorID: string) {
  const held = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  const fiber = yield* HerdrWorkflowEngine.withCoordinatorLock(
    coordinatorID,
    Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
  ).pipe(Effect.forkChild({ startImmediately: true }))
  yield* Deferred.await(held)
  return { release: Deferred.succeed(release, undefined).pipe(Effect.andThen(Fiber.join(fiber))) }
})

describe("Herdr project workflows", () => {
  it.live("lists only the root coordinators of the requested project or global directory", () =>
    Effect.gen(function* () {
      const projectA = Project.ID.make("prj_herdr_a")
      const projectB = Project.ID.make("prj_herdr_b")
      const a1 = coordinatorInfo("ses_herdr_proj_a1", { projectID: projectA, directory: "/repo/a", updated: 5 })
      const a2 = coordinatorInfo("ses_herdr_proj_a2", { projectID: projectA, directory: "/repo/a-worktree" })
      const b1 = coordinatorInfo("ses_herdr_proj_b1", { projectID: projectB, directory: "/repo/b" })
      const g1 = coordinatorInfo("ses_herdr_proj_g1", { directory: "/tmp/notes-one" })
      const g2 = coordinatorInfo("ses_herdr_proj_g2", { directory: "/tmp/notes-two" })
      // A trailing space is part of a folder name.
      const g3 = coordinatorInfo("ses_herdr_proj_g3", { directory: "/tmp/notes-one " })
      // Neither a plain root session nor a Herdr worker child is a coordinator.
      const plain = info({ id: "ses_herdr_proj_plain", projectID: projectA, directory: "/repo/a" })
      const worker = info({
        id: HerdrSession.workerID(a1.id, "reviewer"),
        metadata: { herdr: { settings: {}, worker: "reviewer" } },
        parentID: a1.id,
        projectID: projectA,
        directory: "/repo/a",
      })
      const test = fixture([a1, a2, b1, g1, g2, g3, plain, worker])
      const herdr = yield* test.herdr
      const plan = agreed(submitted(undefined, [pkg("1.1.1.1"), pkg("1.1.1.2")]))
      const approved = HerdrWorkflowEngine.approvePlan(plan, peers)
      if (!approved.ok) throw new Error(approved.error)
      const noted = HerdrWorkflowEngine.saveNote(
        {
          ...approved.state,
          packages: approved.state.packages.map((item) =>
            item.id === "1.1.1.1" ? { ...item, status: "done" as const } : item,
          ),
          history: [closedRun("1.1.1.1")],
        },
        { title: "Decision", content: "Keep the API small.", now: 1_800_000_000_000 },
      )
      if (!noted.ok) throw new Error(noted.error)
      yield* test.seed(a1.id, noted.state)

      const listedA = yield* herdr.projectWorkflows({ projectID: projectA })
      expect(listedA.items.map((item) => item.sessionID).toSorted()).toEqual([a1.id, a2.id].toSorted())
      expect(listedA.items.find((item) => item.sessionID === a1.id)).toEqual({
        sessionID: a1.id,
        title: a1.title,
        directory: "/repo/a",
        hasPlan: true,
        fingerprint: plan.fingerprint,
        approved: true,
        packagesDone: 1,
        packagesTotal: 2,
        reportCount: 1,
        noteCount: 1,
        updatedAt: 1_800_000_000_000,
      })
      expect(listedA.items.find((item) => item.sessionID === a2.id)).toMatchObject({
        hasPlan: false,
        approved: false,
        packagesTotal: 0,
        reportCount: 0,
        noteCount: 0,
      })

      const listedB = yield* herdr.projectWorkflows({ projectID: projectB })
      expect(listedB.items.map((item) => item.sessionID)).toEqual([b1.id])

      // Separate non-Git folders share the global project but never each other's workflows.
      const one = yield* herdr.projectWorkflows({ projectID: Project.ID.global, directory: "/tmp/notes-one" })
      expect(one.items.map((item) => item.sessionID)).toEqual([g1.id])
      const two = yield* herdr.projectWorkflows({ projectID: Project.ID.global, directory: "/tmp/notes-two/" })
      expect(two.items.map((item) => item.sessionID)).toEqual([g2.id])
      const spaced = yield* herdr.projectWorkflows({ projectID: Project.ID.global, directory: "/tmp/notes-one " })
      expect(spaced.items.map((item) => item.sessionID)).toEqual([g3.id])
      const other = yield* herdr.projectWorkflows({ projectID: Project.ID.global, directory: "/tmp/notes-three" })
      expect(other.items).toEqual([])

      const missing = yield* herdr.projectWorkflows({ projectID: Project.ID.global }).pipe(Effect.flip)
      expect(missing._tag).toBe("InvalidRequestError")
      const blank = yield* herdr.projectWorkflows({ projectID: Project.ID.global, directory: "  " }).pipe(Effect.flip)
      expect(blank._tag).toBe("InvalidRequestError")
    }),
  )
})

describe("Herdr notes", () => {
  it.live("saves notes before any plan without implying a plan, and refuses approval", () =>
    Effect.gen(function* () {
      const coordinator = coordinatorInfo("ses_herdr_notes_first")
      const test = fixture([coordinator])
      const herdr = yield* test.herdr

      const saved = yield* herdr.saveNote({ sessionID: coordinator.id, title: "Idea", content: "Try the cache." })
      expect(saved.hasPlan).toBe(false)
      expect(saved.state?.packages).toEqual([])
      expect(saved.artifacts.plan).toBeUndefined()
      expect(saved.artifacts.reports).toEqual([])
      const note = saved.state?.notes?.[0]
      if (!note) throw new Error("note was not saved")
      expect(saved.artifacts.notes).toEqual([
        {
          id: note.id,
          title: "Idea",
          updatedAt: note.updatedAt,
          markdown: HerdrWorkflowEngine.renderNoteMarkdown(note),
          contentHash: sha256(HerdrWorkflowEngine.renderNoteMarkdown(note)),
        },
      ])

      const writes = test.writes.length
      const refused = yield* herdr.approve(coordinator.id).pipe(Effect.flip)
      expect(refused._tag).toBe("InvalidRequestError")
      expect(test.writes.length).toBe(writes)

      const edited = yield* herdr.saveNote({
        sessionID: coordinator.id,
        noteID: note.id,
        title: "Idea",
        content: "Try the cache first.",
      })
      expect(edited.artifacts.notes).toHaveLength(1)
      expect(edited.artifacts.notes[0]?.contentHash).not.toBe(saved.artifacts.notes[0]?.contentHash)

      const empty = yield* herdr.saveNote({ sessionID: coordinator.id, title: "Empty" }).pipe(Effect.flip)
      expect(empty._tag).toBe("InvalidRequestError")
      const unknown = yield* herdr
        .saveNote({ sessionID: coordinator.id, noteID: "N-99", delete: true })
        .pipe(Effect.flip)
      expect(unknown._tag).toBe("InvalidRequestError")

      const deleted = yield* herdr.saveNote({ sessionID: coordinator.id, noteID: note.id, delete: true })
      expect(deleted.artifacts.notes).toEqual([])
      expect(deleted.hasPlan).toBe(false)
    }),
  )

  it.live("serializes note writes and approval under the coordinator lock and keeps closed reports", () =>
    Effect.gen(function* () {
      const coordinator = coordinatorInfo("ses_herdr_notes_lock")
      const worker = info({
        id: HerdrSession.workerID(coordinator.id, "reviewer"),
        metadata: { herdr: { settings: {}, worker: "reviewer" } },
        parentID: coordinator.id,
      })
      const test = fixture([coordinator, worker])
      const herdr = yield* test.herdr
      const plan = agreed(submitted(undefined, [pkg("1.1.1.1"), pkg("1.1.1.2")]))
      yield* test.seed(coordinator.id, { ...plan, history: [closedRun("1.1.1.1")] })
      const writes = test.writes.length

      const holder = yield* hold(coordinator.id)
      const noting = yield* herdr
        .saveNote({ sessionID: worker.id, title: "Review", content: "Watch the cache invalidation." })
        .pipe(Effect.forkChild({ startImmediately: true }))
      const approving = yield* herdr.approve(coordinator.id).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.yieldNow
      expect(test.writes.length).toBe(writes)

      yield* holder.release
      const noted = yield* Fiber.join(noting)
      const approved = yield* Fiber.join(approving)
      expect(test.writes.length).toBe(writes + 2)
      const persisted = yield* HerdrWorkflowEngine.load(test.kv, coordinator.id)
      expect(persisted?.approved?.fingerprint).toBe(plan.fingerprint)
      expect(persisted?.notes?.map((item) => item.title)).toEqual(["Review"])
      expect(persisted?.history).toEqual([closedRun("1.1.1.1")])
      expect(approved.state?.approved?.fingerprint).toBe(plan.fingerprint)
      expect(noted.artifacts.notes.map((item) => item.title)).toEqual(["Review"])
      expect(approved.artifacts.reports.map((item) => [item.packageID, item.active, item.verdict])).toEqual([
        ["1.1.1.1", false, "PASS"],
      ])
    }),
  )
})

describe("Herdr workflow artifacts", () => {
  it.live("returns a legacy v1 workflow without history or notes", () =>
    Effect.gen(function* () {
      const coordinator = coordinatorInfo("ses_herdr_legacy", { projectID: Project.ID.make("prj_herdr_legacy") })
      const test = fixture([coordinator])
      const herdr = yield* test.herdr
      const plan = submitted(undefined, [pkg("1.1.1.1")])
      const legacy = {
        version: 1,
        packages: plan.packages,
        fingerprint: plan.fingerprint,
        agreements: [],
        objections: [],
      }
      yield* test.seedRaw(coordinator.id, legacy)

      const response = yield* herdr.workflow(coordinator.id)
      expect(response.state?.history).toBeUndefined()
      expect(response.state?.notes).toBeUndefined()
      expect(response.hasPlan).toBe(true)
      expect(response.artifacts.plan?.markdown).toBe(HerdrWorkflowEngine.renderPlanMarkdown(plan))
      expect(response.artifacts.reports).toEqual([])
      expect(response.artifacts.notes).toEqual([])
      expect(response.missingAgreements).toEqual(peers)

      const listed = yield* herdr.projectWorkflows({ projectID: coordinator.projectID })
      expect(listed.items).toMatchObject([{ hasPlan: true, approved: false, reportCount: 0, noteCount: 0 }])
    }),
  )

  it.live("renders canonical plan and report markdown with SHA-256 content hashes", () =>
    Effect.gen(function* () {
      const coordinator = coordinatorInfo("ses_herdr_canonical")
      const test = fixture([coordinator])
      const herdr = yield* test.herdr
      const plan = submitted(undefined, [pkg("1.1.1.1"), pkg("1.1.1.2")])
      const active: HerdrWorkflow.PackageRun = {
        packageID: HerdrWorkflow.PackageID.make("1.1.1.2"),
        executorReport: "Work in progress.\n```ts\nconst x = 1\n```",
        findings: [],
      }
      const state = { ...plan, history: [closedRun("1.1.1.1")], active }
      yield* test.seed(coordinator.id, state)

      const response = yield* herdr.workflow(coordinator.id)
      const planMarkdown = HerdrWorkflowEngine.renderPlanMarkdown(state)
      expect(response.artifacts.plan).toEqual({ markdown: planMarkdown, contentHash: sha256(planMarkdown) })
      const closedMarkdown = HerdrWorkflowEngine.renderReportMarkdown(closedRun("1.1.1.1"))
      const activeMarkdown = HerdrWorkflowEngine.renderReportMarkdown(active)
      expect(response.artifacts.reports).toEqual([
        {
          id: "1.1.1.1#1",
          packageID: "1.1.1.1",
          revisionHash: "a".repeat(64),
          verdict: "PASS",
          active: false,
          closedAt: 1_700_000_000_000,
          markdown: closedMarkdown,
          contentHash: sha256(closedMarkdown),
        },
        {
          id: "1.1.1.2#active",
          packageID: "1.1.1.2",
          revisionHash: HerdrWorkflowEngine.packageHash(pkg("1.1.1.2")),
          active: true,
          markdown: activeMarkdown,
          contentHash: sha256(activeMarkdown),
        },
      ])

      // An open report has no verdict or close time: the keys are absent, never null on the wire.
      expect(["verdict", "closedAt"].map((key) => Object.hasOwn(response.artifacts.reports[1] ?? {}, key))).toEqual([
        false,
        false,
      ])

      // A retry changes the rendered plan, so its content hash changes while the approval fingerprint does not.
      yield* test.seed(coordinator.id, {
        ...state,
        packages: state.packages.map((item) =>
          item.id === "1.1.1.2" ? { ...item, status: "rework", retries: 1 } : item,
        ),
      })
      const retried = yield* herdr.workflow(coordinator.id)
      expect(retried.state?.fingerprint).toBe(plan.fingerprint)
      expect(retried.artifacts.plan?.contentHash).not.toBe(response.artifacts.plan?.contentHash)
    }),
  )
})

describe("Herdr worker status", () => {
  const team: Herdr.Profile = {
    workers: [
      { id: "implementer", engine: "opencode" },
      { id: "tester", engine: "opencode" },
      { id: "reviewer", engine: "claude" },
      { id: "helper", engine: "custom", cliID: "helper-cli" },
    ],
  }

  it.live("reports workers with a session live, and hc workers only when hc is enabled", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped("opencode-herdr-workers-")).path
      const bin = path.join(root, "home", ".local", "bin")
      yield* Effect.promise(async () => {
        await mkdir(bin, { recursive: true })
        await writeFile(path.join(bin, "hc"), "#!/bin/sh\nexit 0\n")
        await chmod(path.join(bin, "hc"), 0o755)
      })
      const global: Global.Interface = {
        home: path.join(root, "home"),
        data: path.join(root, "data"),
        cache: path.join(root, "cache"),
        config: path.join(root, "config"),
        state: path.join(root, "state"),
        tmp: path.join(root, "tmp"),
        bin: path.join(root, "bin"),
        log: path.join(root, "log"),
        repos: path.join(root, "repos"),
      }
      const coordinator = info({
        id: "ses_herdr_workers",
        metadata: { herdr: { settings: { programming: team }, mode: "programming" } },
      })
      const epoch = 2
      const implementer = info({
        id: HerdrSession.workerID(coordinator.id, "implementer", undefined, epoch),
        metadata: { herdr: { settings: { programming: team }, worker: "implementer", epoch } },
        parentID: coordinator.id,
      })
      const reviewer = info({
        id: HerdrSession.workerID(coordinator.id, "reviewer", undefined, epoch),
        metadata: { herdr: { settings: { programming: team }, worker: "reviewer", epoch } },
        parentID: coordinator.id,
      })
      // A worker session from an earlier package epoch is not the current tester.
      const staleTester = info({
        id: HerdrSession.workerID(coordinator.id, "tester"),
        metadata: { herdr: { settings: { programming: team }, worker: "tester" } },
        parentID: coordinator.id,
      })
      const test = fixture([coordinator, implementer, reviewer, staleTester], {
        active: [implementer.id, reviewer.id, staleTester.id],
        environment: { global },
      })
      const herdr = yield* test.herdr
      yield* test.seed(coordinator.id, { ...submitted(undefined, [pkg("1.1.1.1")]), workerEpoch: epoch })

      const native: WorkerStatus[] = [
        { id: "implementer", engine: "opencode", interactive: true, status: "running", sessionID: implementer.id },
        { id: "tester", engine: "opencode", interactive: true, status: "not_started" },
      ]
      const custom: WorkerStatus = { id: "helper", engine: "custom", interactive: false, status: "one-shot" }

      const activity: Herdr.Activity = { kind: "reading", target: "src/index.ts" }
      HerdrActivity.set(reviewer.id, activity)
      // One that is not running has nothing to show.
      HerdrActivity.set(staleTester.id, activity)
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => [reviewer.id, staleTester.id].forEach((id) => HerdrActivity.clear(id))),
      )
      const disabled = yield* withEnv({ OPENCODE_HERDR_HC: undefined, PATH: "" }, () => herdr.workflow(coordinator.id))
      expect(disabled.workers).toEqual([
        ...native,
        {
          id: "reviewer",
          engine: "claude",
          interactive: true,
          status: "running",
          activity,
          sessionID: reviewer.id,
        } satisfies WorkerStatus,
        custom,
      ])

      // The same team with hc available: the built-in CLI worker gets its current-epoch terminal.
      const available = yield* withEnv({ OPENCODE_HERDR_HC: "1", PATH: "" }, () => herdr.workflow(coordinator.id))
      // HerdrDaemon needs a Unix user ID, so hc is never available on Windows.
      const terminal: WorkerStatus =
        process.getuid === undefined
          ? { id: "reviewer", engine: "claude", interactive: false, status: "one-shot" }
          : {
              id: "reviewer",
              engine: "claude",
              interactive: true,
              status: "not_started",
              terminalName: HerdrSession.terminalName(coordinator.id, "reviewer", undefined, epoch),
            }
      expect(available.workers).toEqual([...native, terminal, custom])
    }),
  )

  it.live("names how a worker's last task ended, and lists its report", () =>
    Effect.gen(function* () {
      const team: Herdr.Profile = {
        workers: [
          { id: "architect", engine: "opencode" },
          { id: "critic", engine: "opencode", name: "Critic" },
          { id: "analyst", engine: "opencode" },
          { id: "builder", engine: "opencode" },
        ],
      }
      const metadata = { herdr: { settings: { programming: team }, mode: "programming" } }
      const coordinator = info({ id: "ses_herdr_outcomes", metadata })
      const child = (id: string, extra: Partial<Parameters<typeof info>[0]>) =>
        info({ id: HerdrSession.workerID(coordinator.id, id), metadata, parentID: coordinator.id, ...extra })
      const architect = child("architect", { idle: 10, outcome: "succeeded" })
      const critic = child("critic", { idle: 20, outcome: "succeeded" })
      const analyst = child("analyst", { idle: 30, outcome: "interrupted" })
      const builder = child("builder", {})
      const report = "# Review\n\nالخطة **واضحة**"
      const reads: string[] = []
      const test = fixture([coordinator, architect, critic, analyst, builder], {
        active: [architect.id],
        messages: (sessionID) => {
          reads.push(sessionID)
          return sessionID === critic.id ? [reply("msg_herdr_critic", report)] : []
        },
      })
      const herdr = yield* test.herdr

      const response = yield* herdr.workflow(coordinator.id)
      expect(response.workers.map((worker) => [worker.id, worker.status])).toEqual([
        ["architect", "running"],
        ["critic", "done"],
        ["analyst", "stopped"],
        ["builder", "idle"],
      ])
      expect(response.artifacts.answers).toEqual([
        { worker: "critic", name: "Critic", at: 20, contentHash: sha256(report), markdown: report },
      ])

      // The app asks every few seconds; a finished worker's messages are read once.
      yield* herdr.workflow(coordinator.id)
      expect(reads.filter((id) => id === critic.id)).toHaveLength(1)
    }),
  )

  it.live("names the model each worker runs on, or the one its settings choose", () =>
    Effect.gen(function* () {
      const team: Herdr.Profile = {
        workers: [
          { id: "architect", engine: "claude", cliModel: "opus" },
          { id: "builder", engine: "codex", cliModel: "gpt-chosen" },
          { id: "critic", engine: "antigravity" },
          {
            id: "analyst",
            engine: "opencode",
            model: { providerID: Provider.ID.make("test"), id: Model.ID.make("chosen") },
          },
        ],
      }
      const metadata = { herdr: { settings: { programming: team }, mode: "programming" } }
      const coordinator = info({ id: "ses_herdr_models", metadata })
      const architect = info({
        id: HerdrSession.workerID(coordinator.id, "architect"),
        metadata,
        parentID: coordinator.id,
      })
      const test = fixture([coordinator, architect])
      yield* test.kv.set(HerdrSession.modelKey(architect.id), "claude-opus-new")
      const herdr = yield* test.herdr

      const response = yield* withEnv({ OPENCODE_HERDR_HC: undefined }, () => herdr.workflow(coordinator.id))
      expect(response.workers.map((worker) => [worker.id, worker.model])).toEqual([
        ["architect", "claude-opus-new"],
        ["builder", "gpt-chosen"],
        ["critic", undefined],
        ["analyst", "chosen"],
      ])
    }),
  )

  it.live("approves a plan without the agreement of a worker the user turned off", () =>
    Effect.gen(function* () {
      const coordinator = info({
        id: "ses_herdr_disabled_worker",
        metadata: {
          herdr: {
            mode: "programming",
            settings: {
              programming: {
                workers: [
                  { id: "implementer", engine: "opencode" },
                  { id: "reviewer", engine: "opencode", disabled: true },
                ],
              },
            },
          },
        },
      })
      const test = fixture([coordinator])
      const herdr = yield* test.herdr
      const plan = agreed(submitted(undefined, [pkg("1.1.1.1")]), ["implementer"])
      yield* test.seed(coordinator.id, plan)

      const response = yield* herdr.workflow(coordinator.id)
      expect(response.requiredPeers).toEqual(["implementer"])
      expect(response.missingAgreements).toEqual([])
      expect(response.workers.map((worker) => worker.id)).toEqual(["implementer"])

      const approved = yield* herdr.approve(coordinator.id)
      expect(approved.state?.approved?.fingerprint).toBe(plan.fingerprint)
    }),
  )
})

// Through the production router: the handler's services as the server wires them, and the JSON wire format.
describe("Herdr routes", () => {
  const serve = Effect.fn(function* (root: string) {
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: path.join(root, "server.db") },
      config: { directory: path.join(root, "config"), project: false, claude: false },
      fs: { filewatcher: false },
      models: { fetch: false },
    }).pipe(Effect.provideService(Flag.Overrides, "herdr"))
    return (route: string, status: number, body?: object) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://opencode.local${route}`, {
            method: body ? "POST" : "GET",
            headers: { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        )
        const json = await response.json()
        expect({ route, status: response.status }).toEqual({ route, status })
        return json
      })
  })

  it.live("isolates global directories that differ only by a trailing space and omits absent fields", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped("opencode-herdr-routes-")).path
      const plainDirectory = path.join(root, "plain")
      const spacedDirectory = `${plainDirectory} `
      yield* Effect.promise(() => Promise.all([mkdir(plainDirectory), mkdir(spacedDirectory)]))
      const request = yield* serve(root)
      const plainID = "ses_herdr_route_plain"
      const spacedID = "ses_herdr_route_spaced"
      yield* request("/api/session", 200, {
        id: plainID,
        location: { directory: plainDirectory },
        metadata: { herdr: { settings: {} } },
      })
      yield* request("/api/session", 200, {
        id: spacedID,
        location: { directory: spacedDirectory },
        metadata: { herdr: { settings: {} } },
      })
      // New non-Git folders get their own project IDs; older sessions share the global project.
      yield* Effect.sync(() => {
        using db = new Database(path.join(root, "server.db"))
        db.query(
          "INSERT OR IGNORE INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES ('global', '/', 0, 0, '[]')",
        ).run()
        db.query("UPDATE session_v2 SET project_id = 'global' WHERE id IN (?, ?)").run(plainID, spacedID)
      })

      const list = (directory: string) =>
        request(
          `/api/experimental/herdr/project/workflows?${new URLSearchParams({ projectID: "global", directory })}`,
          200,
        )
      const ids = (body: { items: { sessionID: string }[] }) => body.items.map((item) => item.sessionID)
      expect(ids(yield* list(plainDirectory))).toEqual([plainID])
      expect(ids(yield* list(spacedDirectory))).toEqual([spacedID])
      expect(ids(yield* list(`${plainDirectory}/`))).toEqual([plainID])
      yield* request("/api/experimental/herdr/project/workflows?projectID=global", 400)

      const noted = yield* request("/api/experimental/herdr/workflow/note", 200, {
        sessionID: spacedID,
        title: "Draft",
        content: "Notes before any plan.",
      })
      expect(noted.hasPlan).toBe(false)
      expect(Object.hasOwn(noted.artifacts, "plan")).toBe(false)
      expect(noted.workers.map((worker: object) => Object.hasOwn(worker, "name"))).toEqual([false, false])
      const [item] = (yield* list(spacedDirectory)).items
      expect(item).toMatchObject({ sessionID: spacedID, hasPlan: false, noteCount: 1 })
      expect(Object.hasOwn(item, "fingerprint")).toBe(false)
      yield* request("/api/experimental/herdr/workflow/approve", 400, { sessionID: spacedID })

      // Deleting the last note clears the list: the key is absent, as in the stored state a later read returns.
      const deleted = yield* request("/api/experimental/herdr/workflow/note", 200, {
        sessionID: spacedID,
        noteID: noted.artifacts.notes[0].id,
        delete: true,
      })
      expect(Object.hasOwn(deleted.state, "notes")).toBe(false)
      expect(deleted.artifacts.notes).toEqual([])
      const reread = yield* request(`/api/experimental/herdr/workflow?sessionID=${spacedID}`, 200)
      expect(deleted.state).toEqual(reread.state)
    }).pipe(Effect.scoped),
  )

  it.live("reports a built-in CLI worker's terminal only while hc is enabled", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped("opencode-herdr-routes-hc-")).path
      const bin = path.join(root, "bin")
      yield* Effect.promise(async () => {
        await mkdir(bin)
        await writeFile(path.join(bin, "hc"), "#!/bin/sh\nexit 0\n")
        await chmod(path.join(bin, "hc"), 0o755)
      })
      const request = yield* serve(root)
      const sessionID = Session.ID.make("ses_herdr_route_hc")
      const team = { workers: [{ id: "reviewer", engine: "claude" }] }
      yield* request("/api/session", 200, {
        id: sessionID,
        location: { directory: root },
        metadata: { herdr: { settings: { programming: team }, mode: "programming" } },
      })
      const workflow = `/api/experimental/herdr/workflow?sessionID=${sessionID}`

      const available = yield* withEnv({ OPENCODE_HERDR_HC: "1", PATH: bin }, () => request(workflow, 200))
      // HerdrDaemon needs a Unix user ID, so hc is never available on Windows.
      expect(available.workers).toEqual([
        process.getuid === undefined
          ? { id: "reviewer", engine: "claude", interactive: false, status: "one-shot" }
          : {
              id: "reviewer",
              engine: "claude",
              interactive: true,
              status: "not_started",
              terminalName: HerdrSession.terminalName(sessionID, "reviewer"),
            },
      ])

      const disabled = yield* withEnv({ OPENCODE_HERDR_HC: undefined, PATH: bin }, () => request(workflow, 200))
      expect(disabled.workers).toEqual([{ id: "reviewer", engine: "claude", interactive: true, status: "not_started" }])
    }).pipe(Effect.scoped),
  )
})
