import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { ChildProcess } from "effect/process"
import path from "node:path"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { HerdrGit } from "@opencode/core/herdr/git"
import { HerdrWorkflowEngine } from "@opencode/core/herdr/workflow"
import { KV } from "@opencode/core/kv"
import { HerdrWorkflow } from "@opencode/schema/herdr-workflow"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppProcess } from "@opencode/util/process"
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

const it = testEffect(AppNodeBuilder.build(LayerNode.group([AppProcess.node, KV.node]), []))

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
})
