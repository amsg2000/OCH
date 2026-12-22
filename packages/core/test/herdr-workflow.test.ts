import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import { ChildProcess } from "effect/process"
import path from "node:path"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Agent } from "@opencode/core/agent"
import { HerdrGit } from "@opencode/core/herdr/git"
import { HerdrWorkflowEngine } from "@opencode/core/herdr/workflow"
import { Flag } from "@opencode/core/flag"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { HerdrSession } from "@opencode/core/session/herdr"
import { SessionMessage } from "@opencode/core/session/message"
import { HerdrWorkflowTool } from "@opencode/core/tool/plugin/herdr-workflow"
import { Herdr } from "@opencode/schema/herdr"
import { HerdrWorkflow } from "@opencode/schema/herdr-workflow"
import { Money } from "@opencode/schema/money"
import { Project } from "@opencode/schema/project"
import { Tool } from "@opencode/schema/tool"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { DateTime, Layer, Schema, Stream } from "effect"
import { initRepo } from "./fixture/git"
import { tempGlobalLayer } from "./fixture/global"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const pkg = (id: string, overrides: Partial<HerdrWorkflow.WorkPackage> = {}): HerdrWorkflow.WorkPackage => ({
  id: HerdrWorkflow.PackageID.make(id),
  title: `Package ${id}`,
  status: "todo",
  retries: 0,
  dependsOn: [],
  objective: "Implement the feature cleanly",
  steps: "1. Edit file\n2. Run tests",
  tools: "bun test",
  files: ["src/index.ts"],
  acceptance: "All unit tests pass",
  acceptanceCommand: "echo ok",
  constraints: "No unrelated edits",
  ...overrides,
})

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([AppProcess.node, KV.node, Global.node]), [
    Global.node.replace(tempGlobalLayer),
  ]),
)

const check = (status: "passed" | "failed", sourceHash: string): HerdrWorkflow.CheckRecord => ({
  command: "bun test",
  status,
  exitCode: status === "passed" ? 0 : 1,
  output: `check ${status}`,
  sourceHash,
  at: 1,
})

// An approved plan whose first package is started and waiting for the executor report.
function startedState(packages: HerdrWorkflow.WorkPackage[]) {
  const submitted = HerdrWorkflowEngine.submitPlan(undefined, packages)
  if (!submitted.ok) throw new Error(submitted.error)
  const approved = HerdrWorkflowEngine.approvePlan(submitted.state, [])
  if (!approved.ok) throw new Error(approved.error)
  const started = HerdrWorkflowEngine.startPackage(approved.state, packages[0].id)
  if (!started.ok) throw new Error(started.error)
  return started.state
}

function report(state: HerdrWorkflow.State, text: string, resolutions: Record<string, string> = {}) {
  const result = HerdrWorkflowEngine.submitExecutorReport(state, text, resolutions, "hash")
  if (!result.ok) throw new Error(result.error)
  return result.state
}

function review(
  state: HerdrWorkflow.State,
  verdict: HerdrWorkflow.Verdict,
  text: string,
  options: { findings?: string[]; status?: "passed" | "failed"; now?: number } = {},
) {
  const result = HerdrWorkflowEngine.submitReview(state, {
    verdict,
    report: text,
    findings: options.findings,
    postReviewSourceHash: "hash",
    check: check(options.status ?? "passed", "hash"),
    now: options.now,
  })
  if (!result.ok) throw new Error(result.error)
  return result.state
}

function close(state: HerdrWorkflow.State, now?: number) {
  const result = HerdrWorkflowEngine.closePackage(state, "hash", now)
  if (!result.ok) throw new Error(result.error)
  return result.state
}

// A minimal CommonMark backtick-fence reader: headings outside fences, and the body of each fenced block.
function parseFences(markdown: string) {
  return markdown.split(/\r\n|\r|\n/).reduce(
    (acc, line) => {
      if (acc.open) {
        const closing = /^ {0,3}(`+)\s*$/.exec(line)
        if (closing && closing[1].length >= acc.open.length)
          return { ...acc, open: undefined, blocks: [...acc.blocks, acc.body.join("\n")], body: [] }
        return { ...acc, body: [...acc.body, line] }
      }
      const opening = /^ {0,3}(`{3,})[^`]*$/.exec(line)
      if (opening) return { ...acc, open: opening[1] }
      if (line.startsWith("#")) return { ...acc, headings: [...acc.headings, line] }
      return acc
    },
    { headings: [] as string[], blocks: [] as string[], body: [] as string[], open: undefined as string | undefined },
  )
}

describe("HerdrWorkflowEngine deterministic gates", () => {
  test("rejects duplicate IDs, missing dependencies, self-dependencies, and cycles", () => {
    expect(HerdrWorkflowEngine.validatePlan([]).length).toBeGreaterThan(0)
    expect(HerdrWorkflowEngine.validatePlan([pkg("1.1.1.1"), pkg("1.1.1.1")]).join(" ")).toContain("duplicate")
    expect(
      HerdrWorkflowEngine.validatePlan([pkg("1.1.1.1", { dependsOn: [HerdrWorkflow.PackageID.make("1.1.1.1")] })]).join(
        " ",
      ),
    ).toContain("itself")
    expect(
      HerdrWorkflowEngine.validatePlan([pkg("1.1.1.1", { dependsOn: [HerdrWorkflow.PackageID.make("1.1.1.9")] })]).join(
        " ",
      ),
    ).toContain("not in this plan")
    expect(
      HerdrWorkflowEngine.validatePlan([
        pkg("1.1.1.1", { dependsOn: [HerdrWorkflow.PackageID.make("1.1.1.2")] }),
        pkg("1.1.1.2", { dependsOn: [HerdrWorkflow.PackageID.make("1.1.1.1")] }),
      ]).join(" "),
    ).toContain("cycle")
  })

  test("enforces peer agreements, plan lock, findings closure, reviewer read-only, acceptance override, and evidence seal", () => {
    const p1 = pkg("1.1.1.1")
    const p2 = pkg("1.1.1.2", { dependsOn: [p1.id] })
    const submitted = HerdrWorkflowEngine.submitPlan(undefined, [p1, p2])
    expect(submitted.ok).toBe(true)
    if (!submitted.ok) return

    const peers = ["architect", "critic"]
    // Cannot start before approval.
    expect(HerdrWorkflowEngine.startPackage(submitted.state, p1.id).ok).toBe(false)
    // Cannot approve while peers are missing.
    const blockedApprove = HerdrWorkflowEngine.approvePlan(submitted.state, peers)
    expect(blockedApprove.ok).toBe(false)

    // Record agreements + one objection.
    let state = HerdrWorkflowEngine.recordAgreement(submitted.state, "architect")
    state = HerdrWorkflowEngine.recordObjection(state, "critic", "Prefer narrower file scope")
    state = HerdrWorkflowEngine.recordAgreement(state, "critic")
    const approved = HerdrWorkflowEngine.approvePlan(state, peers)
    expect(approved.ok).toBe(true)
    if (!approved.ok) return
    expect(approved.objections).toHaveLength(1)
    expect(approved.objections[0]?.reason).toBe("Prefer narrower file scope")
    state = approved.state

    // Tampering with a locked field breaks verifyLock.
    const tampered: HerdrWorkflow.State = {
      ...state,
      packages: state.packages.map((item) => (item.id === p1.id ? { ...item, objective: "Drifted scope" } : item)),
    }
    expect(HerdrWorkflowEngine.verifyLock(tampered)).toContain("changed after approval")

    // Minor amendment re-locks cleanly.
    const amended = HerdrWorkflowEngine.amendPackage(state, p1.id, { files: ["src/index.ts", "src/helper.ts"] })
    expect(amended.ok).toBe(true)
    if (!amended.ok) return
    state = amended.state
    expect(HerdrWorkflowEngine.verifyLock(state)).toBeUndefined()

    // Cannot start p2 before dependency p1 is done.
    expect(HerdrWorkflowEngine.startPackage(state, p2.id).ok).toBe(false)

    // Start p1 and submit executor report.
    const started = HerdrWorkflowEngine.startPackage(state, p1.id)
    expect(started.ok).toBe(true)
    if (!started.ok) return
    state = started.state

    const reported = HerdrWorkflowEngine.submitExecutorReport(state, "Implemented feature", {}, "hash-v1")
    expect(reported.ok).toBe(true)
    if (!reported.ok) return
    state = reported.state

    // Reviewer-may-not-edit snapshot gate refuses if source hash changed during review.
    const editedByReviewer = HerdrWorkflowEngine.submitReview(state, {
      verdict: "PASS",
      report: "Looks good",
      postReviewSourceHash: "hash-mutated-by-reviewer",
      check: { command: "echo ok", status: "passed", exitCode: 0, output: "ok", sourceHash: "hash-mutated-by-reviewer", at: 1 },
    })
    expect(editedByReviewer.ok).toBe(false)

    // Acceptance failure overrides PASS to FAIL and creates numbered finding F-1.
    const overridden = HerdrWorkflowEngine.submitReview(state, {
      verdict: "PASS",
      report: "Looks good",
      postReviewSourceHash: "hash-v1",
      check: { command: "bun test", status: "failed", exitCode: 1, output: "fail", sourceHash: "hash-v1", at: 2 },
    })
    expect(overridden.ok).toBe(true)
    if (!overridden.ok) return
    expect(overridden.effectiveVerdict).toBe("FAIL")
    expect(overridden.overridden).toBe(true)
    expect(overridden.state.active?.findings[0]?.id).toBe("F-1")
    state = overridden.state

    // Executor report skipping F-1 is refused.
    expect(HerdrWorkflowEngine.submitExecutorReport(state, "Fixed", {}, "hash-v2").ok).toBe(false)

    // Executor answers F-1 -> review passes -> seal is created.
    const fixed = HerdrWorkflowEngine.submitExecutorReport(state, "Fixed F-1", { "F-1": "Fixed failing test" }, "hash-v2")
    expect(fixed.ok).toBe(true)
    if (!fixed.ok) return
    state = fixed.state

    const passed = HerdrWorkflowEngine.submitReview(state, {
      verdict: "PASS",
      report: "Verified fix",
      postReviewSourceHash: "hash-v2",
      check: { command: "bun test", status: "passed", exitCode: 0, output: "pass", sourceHash: "hash-v2", at: 3 },
    })
    expect(passed.ok).toBe(true)
    if (!passed.ok) return
    expect(passed.effectiveVerdict).toBe("PASS")
    expect(passed.state.active?.seal).toBeDefined()
    state = passed.state

    // Closing with a drifted source hash fails the evidence seal gate.
    expect(HerdrWorkflowEngine.closePackage(state, "hash-drifted-after-review").ok).toBe(false)

    // Closing with matching source hash succeeds, rotates workerEpoch, and unlocks p2.
    const closed = HerdrWorkflowEngine.closePackage(state, "hash-v2")
    expect(closed.ok).toBe(true)
    if (!closed.ok) return
    expect(closed.state.packages.find((item) => item.id === p1.id)?.status).toBe("done")
    expect(closed.state.workerEpoch).toBe(1)
    expect(HerdrWorkflowEngine.startPackage(closed.state, p2.id).ok).toBe(true)

    // Updating only p2 reports only p2 in changedPackages.
    const edited = HerdrWorkflowEngine.submitPlan(submitted.state, [p1, pkg("1.1.1.2", { dependsOn: [p1.id], objective: "Updated objective" })])
    expect(edited.ok).toBe(true)
    if (!edited.ok) return
    expect(edited.changedPackages).toEqual(["1.1.1.2"])
  })

  it.live("runs acceptance commands, strips code-span backticks, and rejects checks that mutate source files", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const processes = yield* AppProcess.Service
          yield* processes.run(ChildProcess.make("git", ["init", "-q"], { cwd: dir.path }), { timeout: "5 seconds" })
          yield* Effect.promise(() => Bun.write(path.join(dir.path, "a.txt"), "hello\n"))

          const ok = yield* HerdrWorkflowEngine.runAcceptance("`echo acceptance-ok`", dir.path, processes)
          expect(ok.status).toBe("passed")
          expect(ok.output).toContain("acceptance-ok")

          const verboseOk = yield* HerdrWorkflowEngine.runAcceptance(
            "node -e 'console.log(\"x\".repeat(2000) + \"TAIL_MARKER\")'",
            dir.path,
            processes,
          )
          expect(verboseOk.status).toBe("passed")
          expect(verboseOk.output).toContain("TAIL_MARKER")
          expect(verboseOk.output.length).toBeLessThan(600)

          const mutated = yield* HerdrWorkflowEngine.runAcceptance("echo dirty >> a.txt", dir.path, processes)
          expect(mutated.status).toBe("failed")
          expect(mutated.error).toContain("modified source files")
        }),
      ),
    ),
  )

  it.live("serializes read-modify-write mutations per coordinator without blocking other coordinators", () =>
    Effect.gen(function* () {
      const counters = new Map<string, number>()
      const events: string[] = []
      const firstEntered = yield* Deferred.make<void>()
      const releaseFirst = yield* Deferred.make<void>()
      const increment = (coordinatorID: string, name: string, gate?: Effect.Effect<void>) =>
        HerdrWorkflowEngine.withCoordinatorLock(
          coordinatorID,
          Effect.gen(function* () {
            events.push(`${name}:start`)
            const current = counters.get(coordinatorID) ?? 0
            if (gate) yield* gate
            yield* Effect.yieldNow
            counters.set(coordinatorID, current + 1)
            events.push(`${name}:end`)
          }),
        )

      const first = yield* increment(
        "coordinator-a",
        "a1",
        Deferred.succeed(firstEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseFirst))),
      ).pipe(Effect.forkChild)
      yield* Deferred.await(firstEntered)
      const second = yield* increment("coordinator-a", "a2").pipe(Effect.forkChild)
      // A different coordinator must finish while coordinator-a is still held.
      yield* increment("coordinator-b", "b1").pipe(Effect.timeout("2 seconds"))
      yield* Effect.sleep("20 millis")
      expect(events).toEqual(["a1:start", "b1:start", "b1:end"])

      yield* Deferred.succeed(releaseFirst, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      expect(events).toEqual(["a1:start", "b1:start", "b1:end", "a1:end", "a2:start", "a2:end"])
      expect(counters.get("coordinator-a")).toBe(2)
      expect(counters.get("coordinator-b")).toBe(1)

      HerdrWorkflowEngine.releaseCoordinatorLock("coordinator-a")
      yield* increment("coordinator-a", "a3")
      expect(counters.get("coordinator-a")).toBe(3)
    }),
  )

  it.live("commits only declared package files on a task branch without touching unrelated dirty files", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const processes = yield* AppProcess.Service
          const git = (args: string[]) =>
            processes.run(ChildProcess.make("git", args, { cwd: dir.path, stdin: "ignore" }), { timeout: "5 seconds" })
          yield* git(["init", "-q", "-b", "main"])
          yield* git(["config", "user.email", "test@example.com"])
          yield* git(["config", "user.name", "Test User"])
          yield* Effect.promise(() => Bun.write(path.join(dir.path, "README.md"), "init\n"))
          yield* git(["add", "README.md"])
          yield* git(["commit", "-q", "-m", "init"])

          // Write a package file (including spaces in filename) and an unrelated user file.
          yield* Effect.promise(() => Bun.write(path.join(dir.path, "my pkg.ts"), "export const x = 1\n"))
          yield* Effect.promise(() => Bun.write(path.join(dir.path, "user-wip.txt"), "keep untouched\n"))

          const res = yield* HerdrGit.commitPackage({
            directory: dir.path,
            pkg: pkg("1.1.1.1", { files: ["my pkg.ts"] }),
            processes,
          })
          expect(res.committed).toBe(true)
          if (!res.committed) return
          expect(res.branch).toBe("herdr-work")
          expect(res.files).toEqual(["my pkg.ts"])

          const log = (yield* git(["log", "-1", "--pretty=%s"])).stdout.toString("utf8").trim()
          expect(log).toBe("1.1.1.1: Package 1.1.1.1")

          // Switching back to main and committing a second package reuses herdr-work without resetting its history.
          const firstSha = res.sha
          yield* git(["checkout", "main"])
          yield* Effect.promise(() => Bun.write(path.join(dir.path, "second.ts"), "export const y = 2\n"))
          const second = yield* HerdrGit.commitPackage({
            directory: dir.path,
            pkg: pkg("1.1.1.2", { files: ["second.ts"] }),
            processes,
          })
          expect(second.committed).toBe(true)
          const ancestors = (yield* git(["log", "--oneline"])).stdout.toString("utf8")
          expect(ancestors).toContain(firstSha)

          // Unrelated user file remains untracked and untouched.
          const remaining = (yield* git(["status", "--porcelain=v1"])).stdout.toString("utf8").trim()
          expect(remaining).toBe("?? user-wip.txt")
        }),
      ),
    ),
  )

  test("supports batch ordering, single-attempt auto-replan cap, stage checks, and Plan.md export", () => {
    const p1 = pkg("1.1.1.1")
    const p2 = pkg("1.1.1.2", { dependsOn: [p1.id] })
    const submitted = HerdrWorkflowEngine.submitPlan(undefined, [p1, p2])
    expect(submitted.ok).toBe(true)
    if (!submitted.ok) return
    const agreed = HerdrWorkflowEngine.recordAgreement(submitted.state, "architect")
    const approved = HerdrWorkflowEngine.approvePlan(agreed, ["architect"])
    expect(approved.ok).toBe(true)
    if (!approved.ok) return

    const batched = HerdrWorkflowEngine.startBatch(approved.state, [p1.id, p2.id], true)
    expect(batched.ok).toBe(true)
    if (!batched.ok) return
    expect(HerdrWorkflowEngine.nextBatchPackage(batched.state)).toEqual({ kind: "ready", packageID: p1.id })

    // Auto-replan allowed once per failure signature, refused on duplicate signature or per-package cap.
    const replan1 = HerdrWorkflowEngine.recordAutoReplan(batched.state, p1.id, "missing export foo")
    expect(replan1.ok).toBe(true)
    if (!replan1.ok) return
    expect(HerdrWorkflowEngine.recordAutoReplan(replan1.state, p1.id, "missing  export  foo").ok).toBe(false)
    const replan2 = HerdrWorkflowEngine.recordAutoReplan(replan1.state, p1.id, "different failure phrasing")
    expect(replan2.ok).toBe(true)
    if (!replan2.ok) return
    const replan3 = HerdrWorkflowEngine.recordAutoReplan(replan2.state, p1.id, "third rephrased failure")
    expect(replan3.ok).toBe(false)

    // Submitting a revised plan during auto-replan preserves batch state and replanSignatures!
    const replanned = HerdrWorkflowEngine.submitPlan(replan2.state, [
      pkg("1.1.1.1", { objective: "Revised objective after replan" }),
      p2,
    ])
    expect(replanned.ok).toBe(true)
    if (!replanned.ok) return
    expect(replanned.state.batch?.replanSignatures).toHaveLength(2)
    expect(HerdrWorkflowEngine.recordAutoReplan(replanned.state, p1.id, "another failure after submitPlan").ok).toBe(
      false,
    )

    // Stage 1.1 is not complete until both p1 and p2 are done.
    const check = { command: "bun test", status: "passed" as const, exitCode: 0, output: "ok", sourceHash: "h", at: 1 }
    expect(HerdrWorkflowEngine.recordStageCheck(replan1.state, "1.1", check).ok).toBe(false)
    const allDone: HerdrWorkflow.State = {
      ...replan1.state,
      packages: replan1.state.packages.map((item) => ({ ...item, status: "done" })),
    }
    expect(HerdrWorkflowEngine.nextBatchPackage(allDone)).toEqual({ kind: "completed" })
    const staged = HerdrWorkflowEngine.recordStageCheck(allDone, "1.1", check)
    expect(staged.ok).toBe(true)

    const md = HerdrWorkflowEngine.renderPlanMarkdown(allDone)
    expect(md).toContain("##### 1.1.1.1 Package 1.1.1.1")
    expect(md).toContain("Approved & Locked")
  })

  it.live("appends the sealed PASS run to history on close and round-trips it through the KV store", () =>
    Effect.gen(function* () {
      const kv = yield* KV.Service
      const p1 = pkg("1.1.1.1")
      const passed = review(report(startedState([p1]), "Built it"), "PASS", "Verified", { now: 10 })
      expect(passed.history).toBeUndefined()

      const closed = close(passed, 20)
      expect(closed.active).toBeUndefined()
      expect(closed.history).toEqual([
        {
          ...passed.active!,
          revisionHash: HerdrWorkflowEngine.packageHash(p1),
          closedAt: 20,
        },
      ])

      yield* HerdrWorkflowEngine.save(kv, "history-pass", closed)
      expect((yield* HerdrWorkflowEngine.load(kv, "history-pass"))?.history).toEqual(closed.history)

      const markdown = HerdrWorkflowEngine.renderReportsMarkdown(closed)
      expect(markdown).toContain("## Package 1.1.1.1")
      expect(markdown).toContain(HerdrWorkflowEngine.packageHash(p1))
      expect(markdown).toContain("- Verdict: PASS")
      expect(markdown).toContain("- Timestamp: 1970-01-01T00:00:00.020Z")
      expect(markdown).toContain("Built it")
      expect(markdown).toContain("Verified")
      expect(markdown).toContain("check passed")
      expect(markdown).toContain(passed.active!.seal!.reportHash)

      const staged = HerdrWorkflowEngine.recordStageCheck(closed, "1.1", check("passed", "stage-hash"))
      expect(staged.ok).toBe(true)
      if (!staged.ok) return
      expect(HerdrWorkflowEngine.renderReportsMarkdown(staged.state)).toContain("### Stage 1.1")
    }),
  )

  test("keeps every FAIL round in history, including a PASS overridden by the acceptance check", () => {
    const failed = review(report(startedState([pkg("1.1.1.1")]), "Round one"), "FAIL", "Rejected", {
      findings: ["Missing export"],
      now: 10,
    })
    expect(failed.history).toHaveLength(1)
    expect(failed.history?.[0]).toMatchObject({
      verdict: "FAIL",
      executorReport: "Round one",
      reviewerReport: "Rejected",
      findings: [{ id: "F-1", message: "Missing export" }],
      check: { status: "passed" },
      preReviewSourceHash: "hash",
      closedAt: 10,
    })

    const overridden = review(report(failed, "Round two", { "F-1": "Added export" }), "PASS", "Looks fine", {
      status: "failed",
      now: 20,
    })
    expect(overridden.history?.map((run) => run.executorReport)).toEqual(["Round one", "Round two"])
    expect(overridden.history?.[1]?.verdict).toBe("FAIL")
    expect(overridden.history?.[1]?.check?.status).toBe("failed")
    expect(overridden.history?.[1]?.findings[0]?.message).toContain("Acceptance command failed")
    expect(HerdrWorkflowEngine.renderReportsMarkdown(overridden)).toContain("- F-1: Missing export")
  })

  test("preserves history and the old revision hash when a later plan reuses a package ID", () => {
    const original = pkg("1.1.1.1")
    const closed = close(review(report(startedState([original]), "First revision"), "PASS", "Verified"))

    const unchanged = HerdrWorkflowEngine.submitPlan(closed, closed.packages)
    expect(unchanged.ok).toBe(true)
    if (!unchanged.ok) return
    expect(unchanged.state.history).toEqual(closed.history)

    const revised = pkg("1.1.1.1", { objective: "A different objective" })
    const edited = HerdrWorkflowEngine.submitPlan(closed, [revised])
    expect(edited.ok).toBe(true)
    if (!edited.ok) return
    expect(edited.state.history).toEqual(closed.history)
    expect(edited.state.history?.[0]?.revisionHash).toBe(HerdrWorkflowEngine.packageHash(original))
    expect(edited.state.history?.[0]?.seal?.packageHash).toBe(HerdrWorkflowEngine.packageHash(original))
    expect(edited.state.history?.[0]?.revisionHash).not.toBe(HerdrWorkflowEngine.packageHash(revised))

    const second = pkg("1.1.1.2")
    const batched = HerdrWorkflowEngine.startBatch(
      close(review(report(startedState([original, second]), "First revision"), "PASS", "Verified")),
      undefined,
    )
    expect(batched.ok).toBe(true)
    if (!batched.ok) return
    const replanned = HerdrWorkflowEngine.submitPlan(batched.state, [revised, second])
    expect(replanned.ok).toBe(true)
    if (!replanned.ok) return
    expect(replanned.state.history).toEqual(batched.state.history)
  })

  it.live("decodes and closes a legacy v1 state with an oversized active report and no history", () =>
    Effect.gen(function* () {
      const kv = yield* KV.Service
      const p1 = pkg("1.1.1.1")
      const oversized = "x".repeat(HerdrWorkflowEngine.maxReportLength + 1)
      const passed = review(report(startedState([p1]), "Short"), "PASS", "Verified", { now: 10 })
      // Seals written before the length limit cover reports the engine would now reject on submission.
      yield* HerdrWorkflowEngine.save(kv, "history-legacy", {
        ...passed,
        active: {
          ...passed.active!,
          executorReport: oversized,
          seal: HerdrWorkflowEngine.computeSeal(p1, "hash", oversized, "Verified", passed.active!.check!, 10),
        },
      })

      const loaded = yield* HerdrWorkflowEngine.load(kv, "history-legacy")
      expect(loaded?.history).toBeUndefined()
      expect(loaded?.active?.executorReport).toBe(oversized)
      expect(close(loaded!).history?.[0]?.executorReport).toBe(oversized)
    }),
  )

  test("rejects newly submitted reports over the length limit", () => {
    const limit = "x".repeat(HerdrWorkflowEngine.maxReportLength)
    const started = startedState([pkg("1.1.1.1")])
    const executor = HerdrWorkflowEngine.submitExecutorReport(started, `${limit}x`, {}, "hash")
    expect(executor.ok).toBe(false)
    if (executor.ok) return
    expect(executor.error).toContain("Executor report")

    const reviewer = HerdrWorkflowEngine.submitReview(report(started, limit), {
      verdict: "PASS",
      report: `${limit}x`,
      postReviewSourceHash: "hash",
      check: check("passed", "hash"),
    })
    expect(reviewer.ok).toBe(false)
    if (reviewer.ok) return
    expect(reviewer.error).toContain("Reviewer report")
  })

  test("renders empty markdown for an empty state", () => {
    const empty: HerdrWorkflow.State = { version: 1, packages: [], fingerprint: "", agreements: [], objections: [] }
    expect(HerdrWorkflowEngine.renderPlanMarkdown(empty)).toBe("")
    expect(HerdrWorkflowEngine.renderReportsMarkdown(empty)).toBe("")
  })

  test.each([
    { name: "3-backtick", output: "before\n```js\nconst a = 1\n   ```\nafter", fence: "````" },
    { name: "7-backtick", output: "start\n```````\nmiddle `inline` ``pair``\n  ```````\ntail", fence: "````````" },
  ])("fences $name report check output beyond its longest backtick run", (fixture) => {
    const markdown = HerdrWorkflowEngine.renderReportMarkdown({
      packageID: "1.1.1.1",
      verdict: "PASS",
      findings: [],
      check: { ...check("passed", "hash"), output: fixture.output },
      seal: {
        packageID: "1.1.1.1",
        packageHash: "package-hash",
        sourceHash: "hash",
        reportHash: "report-hash",
        checkHash: "check-hash",
        at: 1,
      },
    })
    expect(markdown).toContain(
      `- Run at: 1970-01-01T00:00:00.001Z\n\n${fixture.fence}text\n${fixture.output}\n${fixture.fence}\n\n### Seal\n`,
    )
  })

  test.each([
    { name: "3-backtick", output: "before\n```js\nconst a = 1\n   ```\nafter", fence: "````" },
    { name: "7-backtick", output: "start\n```````\nmiddle\n  ```````\ntail", fence: "````````" },
  ])("fences $name stage check output and leaves empty output unfenced", (fixture) => {
    const markdown = HerdrWorkflowEngine.renderReportsMarkdown({
      version: 1,
      packages: [],
      fingerprint: "",
      agreements: [],
      objections: [],
      stageChecks: [
        { stage: "1.1", check: { ...check("failed", "stage-hash"), output: fixture.output } },
        { stage: "1.2", check: { ...check("passed", "empty-hash"), output: "" } },
      ],
    })
    expect(markdown).toContain(
      `### Stage 1.1\n\n- Command: \`bun test\`\n- Status: failed\n- Exit code: 1\n- Source hash: \`stage-hash\`\n- Run at: 1970-01-01T00:00:00.001Z\n\n${fixture.fence}text\n${fixture.output}\n${fixture.fence}\n\n### Stage 1.2\n`,
    )
    const emptySection = markdown.slice(markdown.indexOf("### Stage 1.2"))
    expect(emptySection).toBe(
      "### Stage 1.2\n\n- Command: `bun test`\n- Status: passed\n- Exit code: 0\n- Source hash: `empty-hash`\n- Run at: 1970-01-01T00:00:00.001Z\n",
    )
    expect(emptySection).not.toContain("```")
  })

  it.live("bounds the acceptance finding of an overridden PASS so the FAIL run reloads from KV", () =>
    Effect.gen(function* () {
      const kv = yield* KV.Service
      const command = `false # ${"x".repeat(1992)}`
      const result = HerdrWorkflowEngine.submitReview(report(startedState([pkg("1.1.1.1")]), "Built it"), {
        verdict: "PASS",
        report: "Looks fine",
        postReviewSourceHash: "hash",
        check: { ...check("failed", "hash"), command },
        now: 10,
      })
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.effectiveVerdict).toBe("FAIL")
      const finding = result.state.history?.[0]?.findings[0]
      expect(finding?.message.length).toBe(2000)
      expect(finding?.message.startsWith("Acceptance command failed (exit 1): false # x")).toBe(true)
      expect(result.state.history?.[0]?.check?.command).toBe(command)

      yield* HerdrWorkflowEngine.save(kv, "history-long-command", result.state)
      const loaded = yield* HerdrWorkflowEngine.load(kv, "history-long-command")
      expect(loaded?.history).toEqual(result.state.history)
      expect(loaded?.active?.findings).toEqual(result.state.active?.findings)
    }),
  )

  test("rejects findings and resolutions that would not reload", () => {
    const reviewed = report(startedState([pkg("1.1.1.1")]), "Built it")
    const submit = (findings: string[]) =>
      HerdrWorkflowEngine.submitReview(reviewed, {
        verdict: "FAIL",
        report: "Rejected",
        findings,
        postReviewSourceHash: "hash",
        check: check("passed", "hash"),
      })
    const blank = submit(["Real finding", "   "])
    expect(blank.ok).toBe(false)
    if (blank.ok) return
    expect(blank.error).toContain("Finding 2")
    const long = submit([` ${"y".repeat(2001)} `])
    expect(long.ok).toBe(false)
    expect(submit([` ${"y".repeat(2000)} `]).ok).toBe(true)

    const failed = review(reviewed, "FAIL", "Rejected", { findings: ["Missing export"] })
    const resolution = HerdrWorkflowEngine.submitExecutorReport(failed, "Fixed", { "F-1": "z".repeat(2001) }, "hash")
    expect(resolution.ok).toBe(false)
    if (resolution.ok) return
    expect(resolution.error).toContain("F-1")
  })

  test("keeps multiline and backtick commands, errors, findings and reports inside their fences", () => {
    const command = "cat <<'EOF'\n```\nactual output line\nEOF"
    const unsafeCheck = {
      ...check("failed", "hash"),
      command,
      error: "line one\n```",
      output: "```\nactual output line",
    }
    const run: HerdrWorkflow.PackageRun = {
      packageID: "1.1.1.1",
      executorReport: "## Executor\n```ts\nunclosed",
      reviewerReport: "# Review\n````",
      verdict: "FAIL",
      findings: [{ id: "F-1", message: "Broken\n```", resolution: "Uses `code`" }],
      check: unsafeCheck,
    }
    const single = parseFences(HerdrWorkflowEngine.renderReportMarkdown(run))
    expect(single.open).toBeUndefined()
    expect(single.headings).toEqual([
      "## Package 1.1.1.1",
      "### Executor report",
      "### Reviewer report",
      "### Findings",
      "### Check",
      "### Seal",
    ])
    expect(single.blocks).toEqual([
      "## Executor\n```ts\nunclosed",
      "# Review\n````",
      "Broken\n```",
      "Uses `code`",
      command,
      "line one\n```",
      "```\nactual output line",
    ])

    const stages = parseFences(
      HerdrWorkflowEngine.renderReportsMarkdown({
        version: 1,
        packages: [],
        fingerprint: "",
        agreements: [],
        objections: [],
        stageChecks: [
          { stage: "1.1", check: unsafeCheck },
          { stage: "1.2", check: check("passed", "hash") },
        ],
      }),
    )
    expect(stages.open).toBeUndefined()
    expect(stages.headings).toEqual(["# Herdr Reports", "## Stage checks", "### Stage 1.1", "### Stage 1.2"])
    expect(stages.blocks).toEqual([command, "line one\n```", "```\nactual output line", "check passed"])
  })
})

describe("HerdrWorkflowEngine workflow notes", () => {
  function noted(
    state: HerdrWorkflow.State | undefined,
    input: { id?: string; title: string; content: string; now?: number },
  ) {
    const result = HerdrWorkflowEngine.saveNote(state, input)
    if (!result.ok) throw new Error(result.error)
    return result
  }

  test("saves notes before any plan without creating a plan, and submitPlan preserves them", () => {
    const first = noted(undefined, { title: "  Context ", content: " Use the shared lock. ", now: 5 })
    expect(first.note).toEqual({ id: "N-1", title: "Context", content: "Use the shared lock.", updatedAt: 5 })
    expect(first.state).toEqual({
      version: 1,
      packages: [],
      fingerprint: "",
      agreements: [],
      objections: [],
      notes: [first.note],
    })
    expect(HerdrWorkflowEngine.hasPlan(undefined)).toBe(false)
    expect(HerdrWorkflowEngine.hasPlan(first.state)).toBe(false)
    expect(first.state.approved).toBeUndefined()
    expect(HerdrWorkflowEngine.approvePlan(first.state, []).ok).toBe(false)
    expect(HerdrWorkflowEngine.renderPlanMarkdown(first.state)).toBe("")

    const second = noted(first.state, { title: "Risks", content: "Generated SDK drift", now: 6 })
    expect(second.note.id).toBe("N-2")
    expect(HerdrWorkflowEngine.hasPlan(second.state)).toBe(false)

    const submitted = HerdrWorkflowEngine.submitPlan(second.state, [pkg("1.1.1.1")])
    expect(submitted.ok).toBe(true)
    if (!submitted.ok) return
    expect(HerdrWorkflowEngine.hasPlan(submitted.state)).toBe(true)
    expect(submitted.changedPackages).toEqual(["1.1.1.1"])
    expect(submitted.state.fingerprint).toBe(HerdrWorkflowEngine.planFingerprint([pkg("1.1.1.1")]))
    expect(submitted.state.notes).toEqual([first.note, second.note])

    const unchanged = HerdrWorkflowEngine.submitPlan(submitted.state, [pkg("1.1.1.1")])
    expect(unchanged.ok && unchanged.state.notes).toEqual([first.note, second.note])
    const edited = HerdrWorkflowEngine.submitPlan(submitted.state, [pkg("1.1.1.1", { objective: "Changed objective" })])
    expect(edited.ok && edited.changedPackages).toEqual(["1.1.1.1"])
    expect(edited.ok && edited.state.notes).toEqual([first.note, second.note])
    const replanned = HerdrWorkflowEngine.submitPlan(submitted.state, [pkg("1.1.2.1")])
    expect(replanned.ok && replanned.state.notes).toEqual([first.note, second.note])
  })

  test("updates notes in place and deletes them", () => {
    const created = noted(undefined, { id: "design", title: "Design", content: "v1", now: 1 })
    const updated = noted(created.state, { id: " design ", title: "Design v2", content: "v2", now: 2 })
    expect(updated.state.notes).toEqual([{ id: "design", title: "Design v2", content: "v2", updatedAt: 2 }])

    const added = noted(updated.state, { title: "Second", content: "Another note", now: 3 })
    expect(added.note.id).toBe("N-1")
    expect(added.state.notes?.map((note) => note.id)).toEqual(["design", "N-1"])

    const removed = HerdrWorkflowEngine.deleteNote(added.state, "design")
    expect(removed.ok).toBe(true)
    if (!removed.ok) return
    expect(removed.state.notes?.map((note) => note.id)).toEqual(["N-1"])

    const missing = HerdrWorkflowEngine.deleteNote(removed.state, "design")
    expect(missing.ok).toBe(false)
    if (missing.ok) return
    expect(missing.error).toContain("does not exist")
    expect(HerdrWorkflowEngine.deleteNote(undefined, "N-1").ok).toBe(false)

    const last = HerdrWorkflowEngine.deleteNote(removed.state, "N-1")
    expect(last.ok && last.state.notes).toBeUndefined()
  })

  test("generates an unused note ID whatever the explicit IDs are", () => {
    const huge = noted(undefined, { id: "N-9007199254740992", title: "Huge", content: "Explicit ID", now: 1 })
    const auto = noted(huge.state, { title: "Auto", content: "Generated ID", now: 2 })
    expect(auto.note.id).toBe("N-1")
    expect(auto.state.notes?.map((note) => note.id)).toEqual(["N-9007199254740992", "N-1"])
    expect(auto.state.notes?.[0]).toEqual(huge.note)

    const taken = noted(noted(undefined, { id: "N-1", title: "One", content: "1" }).state, {
      id: "N-2",
      title: "Two",
      content: "2",
    })
    expect(noted(taken.state, { title: "Three", content: "3" }).note.id).toBe("N-3")
  })

  test("leaves the plan fingerprint and approval locks untouched", () => {
    const submitted = HerdrWorkflowEngine.submitPlan(undefined, [pkg("1.1.1.1")])
    if (!submitted.ok) throw new Error(submitted.error)
    const approved = HerdrWorkflowEngine.approvePlan(submitted.state, [])
    if (!approved.ok) throw new Error(approved.error)

    const withNote = noted(approved.state, { title: "Decision", content: "Keep version 1", now: 7 })
    expect(withNote.state.packages).toBe(approved.state.packages)
    expect(withNote.state.fingerprint).toBe(approved.state.fingerprint)
    expect(withNote.state.approved).toEqual(approved.state.approved)
    expect(HerdrWorkflowEngine.verifyLock(withNote.state)).toBeUndefined()
    const lock = approved.state.approved
    if (!lock) throw new Error("approvePlan must set the approval lock")
    expect(HerdrWorkflowEngine.planFingerprint(withNote.state.packages)).toBe(lock.fingerprint)
    expect(HerdrWorkflowEngine.startPackage(withNote.state, HerdrWorkflow.PackageID.make("1.1.1.1")).ok).toBe(true)

    const withoutNote = HerdrWorkflowEngine.deleteNote(withNote.state, withNote.note.id)
    expect(withoutNote.ok).toBe(true)
    if (!withoutNote.ok) return
    expect(withoutNote.state.fingerprint).toBe(approved.state.fingerprint)
    expect(withoutNote.state.approved).toEqual(approved.state.approved)
    expect(HerdrWorkflowEngine.verifyLock(withoutNote.state)).toBeUndefined()

    const started = noted(startedState([pkg("1.1.1.1")]), { title: "Mid-package", content: "Still locked", now: 8 })
    expect(HerdrWorkflowEngine.submitExecutorReport(started.state, "Built it", {}, "hash").ok).toBe(true)
  })

  test("rejects empty or oversized titles, contents and IDs", () => {
    const blankTitle = HerdrWorkflowEngine.saveNote(undefined, { title: "   ", content: "Body" })
    expect(blankTitle.ok).toBe(false)
    if (blankTitle.ok) return
    expect(blankTitle.error).toContain("title")

    const blankContent = HerdrWorkflowEngine.saveNote(undefined, { title: "Title", content: "\n\t " })
    expect(blankContent.ok).toBe(false)
    if (blankContent.ok) return
    expect(blankContent.error).toContain("content")

    expect(HerdrWorkflowEngine.saveNote(undefined, { title: "t".repeat(201), content: "Body" }).ok).toBe(false)
    expect(HerdrWorkflowEngine.saveNote(undefined, { title: "Title", content: "c".repeat(16_001) }).ok).toBe(false)
    expect(HerdrWorkflowEngine.saveNote(undefined, { id: "i".repeat(65), title: "Title", content: "Body" }).ok).toBe(
      false,
    )
    expect(HerdrWorkflowEngine.saveNote(undefined, { title: "t".repeat(200), content: "c".repeat(16_000) }).ok).toBe(
      true,
    )
  })

  test("rejects timestamps outside the date range and renders any stored number", () => {
    const invalid = [Number.NaN, Infinity, -Infinity, 8_640_000_000_000_001, -8_640_000_000_000_001]
    invalid.forEach((now) => {
      const result = HerdrWorkflowEngine.saveNote(undefined, { title: "Title", content: "Body", now })
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.error).toContain("timestamp")
    })
    expect(noted(undefined, { title: "Edge", content: "Body", now: 8.64e15 }).note.updatedAt).toBe(8.64e15)

    const note = { id: "N-1", title: "Stored", content: "Body", updatedAt: 8_640_000_000_000_001 }
    expect(HerdrWorkflowEngine.renderNoteMarkdown(note)).toContain("- Updated: 8640000000000001\n")
    expect(HerdrWorkflowEngine.renderNoteMarkdown({ ...note, updatedAt: Number.NaN })).toContain("- Updated: NaN\n")
    expect(HerdrWorkflowEngine.renderNoteMarkdown({ ...note, updatedAt: 8.64e15 })).toContain(
      "- Updated: +275760-09-13T00:00:00.000Z\n",
    )
  })

  test("renders notes markdown", () => {
    const saved = noted(undefined, { title: "Design\n  choice", content: "Body line", now: 5 })
    const section = "## Design choice\n\n- ID: N-1\n- Updated: 1970-01-01T00:00:00.005Z\n\nBody line\n"
    expect(HerdrWorkflowEngine.renderNoteMarkdown(saved.note)).toBe(section)
    expect(HerdrWorkflowEngine.renderNotesMarkdown(saved.state)).toBe(`# Herdr Notes\n\n${section}`)
    expect(HerdrWorkflowEngine.renderNotesMarkdown(undefined)).toBe("")
    expect(
      HerdrWorkflowEngine.renderNotesMarkdown({
        version: 1,
        packages: [],
        fingerprint: "",
        agreements: [],
        objections: [],
      }),
    ).toBe("")
  })

  it.live("decodes legacy v1 state without notes and reloads saved notes", () =>
    Effect.gen(function* () {
      const kv = yield* KV.Service
      const legacy: HerdrWorkflow.State = {
        version: 1,
        packages: [pkg("1.1.1.1")],
        fingerprint: HerdrWorkflowEngine.planFingerprint([pkg("1.1.1.1")]),
        agreements: [],
        objections: [],
      }
      yield* HerdrWorkflowEngine.save(kv, "legacy-notes", legacy)
      const loaded = yield* HerdrWorkflowEngine.load(kv, "legacy-notes")
      expect(loaded).toEqual(legacy)
      expect(loaded?.notes).toBeUndefined()

      const saved = noted(loaded, { title: "Context", content: "Notes survive a reload", now: 9 })
      yield* HerdrWorkflowEngine.save(kv, "legacy-notes", saved.state)
      const reloaded = yield* HerdrWorkflowEngine.load(kv, "legacy-notes")
      expect(reloaded?.notes).toEqual([saved.note])
      expect(reloaded?.fingerprint).toBe(legacy.fingerprint)

      const notesOnly = noted(undefined, { title: "Before plan", content: "No plan yet", now: 10 })
      yield* HerdrWorkflowEngine.save(kv, "notes-only", notesOnly.state)
      const reloadedNotesOnly = yield* HerdrWorkflowEngine.load(kv, "notes-only")
      expect(reloadedNotesOnly).toEqual(notesOnly.state)
      expect(HerdrWorkflowEngine.hasPlan(reloadedNotesOnly)).toBe(false)
    }),
  )

  test("upsertPlan applies partial package updates and removals without resending unchanged packages", () => {
    const p1 = pkg("1.1.1.1")
    const p2 = pkg("1.1.1.2", { dependsOn: [p1.id] })
    const p3 = pkg("1.1.1.3")
    const initial = HerdrWorkflowEngine.submitPlan(undefined, [p1, p2, p3])
    expect(initial.ok).toBe(true)
    if (!initial.ok) return

    const updatedP2 = pkg("1.1.1.2", { dependsOn: [p1.id], objective: "Updated objective only" })
    const p4 = pkg("1.1.1.4", { dependsOn: [p2.id] })
    const patched = HerdrWorkflowEngine.upsertPlan(initial.state, {
      upsertPackages: [updatedP2, p4],
      removePackageIDs: [p3.id],
    })
    expect(patched.ok).toBe(true)
    if (!patched.ok) return
    expect(patched.state.packages.map((item) => item.id)).toEqual(["1.1.1.1", "1.1.1.2", "1.1.1.4"])
    expect(patched.changedPackages).toEqual(["1.1.1.2", "1.1.1.3", "1.1.1.4"])
    expect(patched.state.fingerprint).toBe(HerdrWorkflowEngine.planFingerprint([p1, updatedP2, p4]))

    expect(HerdrWorkflowEngine.upsertPlan(patched.state, {}).ok).toBe(false)
    expect(HerdrWorkflowEngine.upsertPlan(patched.state, { upsertPackages: [p1, p1] }).ok).toBe(false)
    expect(
      HerdrWorkflowEngine.upsertPlan(patched.state, { upsertPackages: [p1], removePackageIDs: [p1.id] }).ok,
    ).toBe(false)
    expect(
      HerdrWorkflowEngine.upsertPlan(patched.state, {
        removePackageIDs: [HerdrWorkflow.PackageID.make("9.9.9.9")],
      }).ok,
    ).toBe(false)
  })

  it.live(
    "reuses precheck acceptance in submit_review, filters status packages, and resolves reportFromWorker",
    () =>
      Effect.all([tmpdirScoped(), tmpdirScoped()]).pipe(
        Effect.flatMap(([repoDir, counterDir]) =>
          Effect.gen(function* () {
            const kv = yield* KV.Service
            const processes = yield* AppProcess.Service
            const global = yield* Global.Service
            yield* Effect.promise(() => initRepo(repoDir.path))
            yield* Effect.promise(() => Bun.write(path.join(repoDir.path, "src/index.ts"), "export const ok = 1\n"))

            const counterFile = path.join(counterDir.path, "runs.txt")
            const countCmd = `bun -e 'const fs = require("node:fs"); const f = ${JSON.stringify(counterFile)}; fs.appendFileSync(f, "1");'`

            const coordinatorID = Session.ID.make("ses_workflow_opt")
            const activation = "54c9f14b-7f1d-4957-8788-2896b5d1abd2"
            const team: Herdr.Membership = {
              mode: "programming",
              activation,
              settings: {
                programming: {
                  workers: [
                    { id: Herdr.Worker.make("implementer"), engine: "opencode" },
                    { id: Herdr.Worker.make("reviewer"), engine: "custom", cliID: "cli-review" },
                  ],
                },
              },
            }
            const makeSession = (id: Session.ID, metadata: Session.Info["metadata"], parentID?: Session.ID) =>
              Session.Info.make({
                id,
                parentID,
                projectID: Project.ID.global,
                title: id,
                cost: Money.USD.zero,
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
                location: Location.Ref.make({ directory: AbsolutePath.make(repoDir.path) }),
                metadata,
              })
            const coordinator = makeSession(coordinatorID, { herdr: JSON.parse(JSON.stringify(team)) })
            const implementerID = HerdrSession.workerID(coordinatorID, "implementer", activation)
            const implementer = makeSession(
              implementerID,
              { herdr: JSON.parse(JSON.stringify({ ...team, worker: "implementer" })) },
              coordinatorID,
            )

            const sessionsMap = new Map<Session.ID, Session.Info>([
              [coordinator.id, coordinator],
              [implementer.id, implementer],
            ])
            const assistantMsg = Schema.decodeUnknownSync(SessionMessage.Assistant)({
              id: SessionMessage.ID.make("msg_impl_report"),
              type: "assistant",
              agent: "general",
              model: { id: "impl-model", providerID: "opencode" },
              content: [{ type: "text", text: "Implemented `src/index.ts` cleanly." }],
              tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
              time: { created: 1, completed: 2 },
            })

            const flags = Flag.Service.of({
              current: () => ({
                ...Flag.resolve({ entries: [], channel: "local" }),
                herdr: { enabled: true, source: "config" as const },
              }),
              changes: () => Stream.never,
              all: Effect.die("unused"),
              enabled: () => Effect.succeed(true),
            })
            const sessions = yield* Session.Service.pipe(
              Effect.provide(
                Layer.mock(Session.Service, {
                  get: (id: Session.ID) => {
                    const found = sessionsMap.get(id)
                    return found ? Effect.succeed(found) : Effect.fail(new Session.NotFoundError({ sessionID: id }))
                  },
                  context: (id: Session.ID) => Effect.succeed(id === implementerID ? [assistantMsg] : []),
                  revert: {
                    stage: () => Effect.die("unused"),
                    clear: () => Effect.die("unused"),
                    commit: () => Effect.die("unused"),
                  },
                }),
              ),
            )
            const permission = yield* Permission.Service.pipe(
              Effect.provide(
                Layer.mock(Permission.Service, {
                  assert: () => Effect.void,
                }),
              ),
            )

            const runTool = HerdrWorkflowTool.makeExecute({ flags, sessions, kv, permission, processes, global })
            const ctx = (sessionID: Session.ID): Tool.Context => ({
              id: Tool.CallID.make("call_wf"),
              sessionID,
              messageID: SessionMessage.ID.make("msg_wf"),
              agent: Agent.defaultID,
              progress: () => Effect.void,
              tool: { call: () => Effect.die("unused") },
            })

            const p1 = pkg("1.1.1.1", { acceptanceCommand: countCmd })
            const p2 = pkg("1.1.1.2", { dependsOn: [p1.id] })
            yield* runTool({ action: "submit_plan", packages: [p1, p2] }, ctx(coordinatorID))

            // Partial update via upsertPackages updates only 1.1.1.2 without resending 1.1.1.1.
            const upserted = JSON.parse(
              (yield* runTool(
                {
                  action: "submit_plan",
                  upsertPackages: [pkg("1.1.1.2", { dependsOn: [p1.id], objective: "Sharpened scope" })],
                },
                ctx(coordinatorID),
              )).output,
            )
            expect(upserted.changedPackages).toEqual(["1.1.1.2"])

            // Targeted status returns selectedPackages only for the requested IDs.
            const status = JSON.parse(
              (yield* runTool({ action: "status", packageIDs: [p2.id] }, ctx(implementerID))).output,
            )
            expect(status.selectedPackages.map((item: HerdrWorkflow.WorkPackage) => item.id)).toEqual(["1.1.1.2"])
            expect(status.selectedPackages[0].objective).toBe("Sharpened scope")

            yield* runTool({ action: "agree" }, ctx(implementerID))
            yield* runTool({ action: "agree", worker: Herdr.Worker.make("reviewer") }, ctx(coordinatorID))
            yield* runTool({ action: "approve_plan" }, ctx(coordinatorID))
            yield* runTool({ action: "start_package", packageID: p1.id }, ctx(coordinatorID))

            // Record CLI reviewer output and run submit_report + submit_review via reportFromWorker.
            yield* HerdrWorkflowEngine.saveWorkerOutput(
              kv,
              coordinatorID,
              undefined,
              Herdr.Worker.make("reviewer"),
              "VERDICT: PASS - verified all edge cases.",
            )
            const reported = JSON.parse(
              (yield* runTool(
                { action: "submit_report", reportFromWorker: Herdr.Worker.make("implementer") },
                ctx(coordinatorID),
              )).output,
            )
            expect(reported.status).toBe("in_review")

            const reviewed = JSON.parse(
              (yield* runTool(
                { action: "submit_review", verdict: "PASS", reportFromWorker: Herdr.Worker.make("reviewer") },
                ctx(coordinatorID),
              )).output,
            )
            expect(reviewed.status).toBe("sealed")

            // Acceptance command ran once in submit_report and was reused in submit_review because sourceHash matched.
            const runs = yield* Effect.promise(() => Bun.file(counterFile).text())
            expect(runs).toBe("1")

            const saved = yield* HerdrWorkflowEngine.load(kv, coordinatorID)
            expect(saved?.active?.executorReport).toBe("Implemented `src/index.ts` cleanly.")
            expect(saved?.active?.reviewerReport).toBe("VERDICT: PASS - verified all edge cases.")

            const closed = JSON.parse((yield* runTool({ action: "close_package" }, ctx(coordinatorID))).output)
            expect(closed.status).toBe("done")
          }),
        ),
      ),
  )
})
