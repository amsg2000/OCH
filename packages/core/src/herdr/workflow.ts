export * as HerdrWorkflowEngine from "./workflow.js"

import { Herdr } from "@opencode/schema/herdr"
import { HerdrWorkflow } from "@opencode/schema/herdr-workflow"
import { AppProcess } from "@opencode/util/process"
import { createHash } from "node:crypto"
import { Effect, Option, Schema } from "effect"
import { ChildProcess } from "effect/process"
import { KV } from "../kv.js"

export const maxRetries = 3
export const maxAutoReplansPerPackage = 2
const kvPrefix = "herdr:workflow:"
const passOutputLimit = 500
const failOutputLimit = 4000
const decodeState = Schema.decodeUnknownOption(HerdrWorkflow.State)

export class WorkflowError extends Schema.TaggedError<WorkflowError>()("HerdrWorkflow.Error", {
  message: Schema.String,
}) {}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")
const normalize = (value: string) => value.trim().split(/\s+/).join(" ")

export function packageHash(pkg: HerdrWorkflow.WorkPackage): string {
  // Status, retries and notes stay unlocked after approval; all other fields are locked.
  const parts = [
    pkg.id,
    normalize(pkg.title),
    `dependsOn=${[...pkg.dependsOn].sort().join(",")}`,
    `objective=${normalize(pkg.objective)}`,
    `steps=${normalize(pkg.steps)}`,
    `tools=${normalize(pkg.tools)}`,
    `files=${[...pkg.files].map((file) => file.trim()).sort().join(",")}`,
    `acceptance=${normalize(pkg.acceptance)}`,
    `acceptanceCommand=${normalize(pkg.acceptanceCommand ?? "")}`,
    `constraints=${normalize(pkg.constraints)}`,
  ]
  return sha256(parts.join("\x1f"))
}

export function planFingerprint(packages: readonly HerdrWorkflow.WorkPackage[]): string {
  const ordered = [...packages].sort((a, b) => a.id.localeCompare(b.id))
  return sha256(ordered.map((pkg) => `${pkg.id}:${packageHash(pkg)}`).join("\n"))
}

export function validatePlan(packages: readonly HerdrWorkflow.WorkPackage[]): string[] {
  if (packages.length === 0) return ["Plan must contain at least one level-4 work package"]
  const errors: string[] = []
  const byID = new Map<string, HerdrWorkflow.WorkPackage>()
  for (const pkg of packages) {
    if (byID.has(pkg.id)) errors.push(`${pkg.id}: duplicate work package ID`)
    byID.set(pkg.id, pkg)
    if (pkg.files.length === 0) errors.push(`${pkg.id}: files must list at least one path`)
    if (!Number.isInteger(pkg.retries) || pkg.retries < 0) errors.push(`${pkg.id}: retries must be a non-negative integer`)
  }
  for (const pkg of packages) {
    for (const dep of pkg.dependsOn) {
      if (dep === pkg.id) errors.push(`${pkg.id}: depends on itself`)
      if (dep !== pkg.id && !byID.has(dep)) errors.push(`${pkg.id}: dependsOn ${dep} is not in this plan`)
    }
  }
  for (const start of byID.keys()) {
    const stack = [start]
    const visited = new Set<string>()
    while (stack.length > 0) {
      const current = stack.pop()!
      const pkg = byID.get(current)
      if (!pkg) continue
      for (const dep of pkg.dependsOn) {
        if (dep === start) {
          errors.push(`${start}: dependency cycle`)
          stack.length = 0
          break
        }
        if (!visited.has(dep)) {
          visited.add(dep)
          stack.push(dep)
        }
      }
    }
  }
  return errors
}

export function verifyLock(state: HerdrWorkflow.State): string | undefined {
  if (!state.approved) return "The plan is not approved yet. Collect peer agreements and run approve_plan first."
  const current = planFingerprint(state.packages)
  if (state.approved.fingerprint !== current)
    return "The plan content changed after approval. Obtain fresh peer agreements and user approval."
  for (const pkg of state.packages) {
    const expected = state.approved.locks[pkg.id]
    if (!expected) return `Work package ${pkg.id} was added after approval.`
    if (expected !== packageHash(pkg)) return `Work package ${pkg.id} changed after approval.`
  }
  const currentIDs = new Set(state.packages.map((pkg) => pkg.id))
  for (const lockedID of Object.keys(state.approved.locks)) {
    if (!currentIDs.has(lockedID)) return `Work package ${lockedID} was removed after approval.`
  }
}

export function missingAgreements(state: HerdrWorkflow.State, requiredPeers: readonly Herdr.Worker[]): Herdr.Worker[] {
  const agreed = new Set(
    state.agreements.filter((item) => item.fingerprint === state.fingerprint).map((item) => item.worker),
  )
  return requiredPeers.filter((peer) => !agreed.has(peer))
}

export function currentObjections(state: HerdrWorkflow.State): HerdrWorkflow.Objection[] {
  return state.objections.filter((item) => item.fingerprint === state.fingerprint)
}

export function submitPlan(
  previous: HerdrWorkflow.State | undefined,
  packages: readonly HerdrWorkflow.WorkPackage[],
): { ok: true; state: HerdrWorkflow.State; changedPackages: readonly string[] } | { ok: false; error: string } {
  const errors = validatePlan(packages)
  if (errors.length > 0) return { ok: false, error: errors.join("; ") }
  const fingerprint = planFingerprint(packages)
  const unchanged = previous?.fingerprint === fingerprint
  const changedPackages = unchanged
    ? []
    : previous
      ? diffPackages(previous.packages, packages)
      : packages.map((pkg) => pkg.id)
  return {
    ok: true,
    changedPackages,
    state: {
      version: 1,
      packages,
      fingerprint,
      approved: unchanged ? previous.approved : undefined,
      agreements: unchanged ? previous.agreements : [],
      objections: unchanged ? previous.objections : [],
      active: unchanged ? previous.active : undefined,
      workerEpoch: previous?.workerEpoch,
    },
  }
}

function diffPackages(
  before: readonly HerdrWorkflow.WorkPackage[],
  after: readonly HerdrWorkflow.WorkPackage[],
): string[] {
  const prev = new Map(before.map((pkg) => [pkg.id, packageHash(pkg)]))
  const next = new Map(after.map((pkg) => [pkg.id, packageHash(pkg)]))
  const changed = new Set<string>()
  for (const [id, hash] of next) {
    if (prev.get(id) !== hash) changed.add(id)
  }
  for (const id of prev.keys()) {
    if (!next.has(id)) changed.add(id)
  }
  return [...changed].sort()
}

export function recordAgreement(state: HerdrWorkflow.State, worker: Herdr.Worker, now = Date.now()): HerdrWorkflow.State {
  const others = state.agreements.filter(
    (item) => !(item.worker === worker && item.fingerprint === state.fingerprint),
  )
  return {
    ...state,
    agreements: [...others, { worker, fingerprint: state.fingerprint, at: now }],
  }
}

export function recordObjection(
  state: HerdrWorkflow.State,
  worker: Herdr.Worker,
  reason: string,
  now = Date.now(),
): HerdrWorkflow.State {
  return {
    ...state,
    objections: [...state.objections, { worker, fingerprint: state.fingerprint, reason, at: now }],
  }
}

export function approvePlan(
  state: HerdrWorkflow.State,
  requiredPeers: readonly Herdr.Worker[],
  now = Date.now(),
): { ok: true; state: HerdrWorkflow.State; objections: HerdrWorkflow.Objection[] } | { ok: false; error: string } {
  const errors = validatePlan(state.packages)
  if (errors.length > 0) return { ok: false, error: errors.join("; ") }
  const missing = missingAgreements(state, requiredPeers)
  if (missing.length > 0)
    return {
      ok: false,
      error: `Cannot approve plan until all active peers agree to fingerprint ${state.fingerprint.slice(0, 12)}: missing ${missing.join(", ")}`,
    }
  const locks = Object.fromEntries(state.packages.map((pkg) => [pkg.id, packageHash(pkg)]))
  return {
    ok: true,
    objections: currentObjections(state),
    state: {
      ...state,
      approved: {
        fingerprint: state.fingerprint,
        locks,
        approvedAt: now,
      },
    },
  }
}

export type MinorAmendment = Partial<
  Pick<HerdrWorkflow.WorkPackage, "objective" | "steps" | "tools" | "constraints" | "files" | "notes">
>

export function amendPackage(
  state: HerdrWorkflow.State,
  packageID: HerdrWorkflow.PackageID,
  patch: MinorAmendment,
  now = Date.now(),
): { ok: true; state: HerdrWorkflow.State } | { ok: false; error: string } {
  const lockError = verifyLock(state)
  if (lockError) return { ok: false, error: lockError }
  const target = state.packages.find((pkg) => pkg.id === packageID)
  if (!target) return { ok: false, error: `Work package ${packageID} is not in the plan` }
  const updated = state.packages.map((pkg) => (pkg.id === packageID ? { ...pkg, ...patch } : pkg))
  const errors = validatePlan(updated)
  if (errors.length > 0) return { ok: false, error: errors.join("; ") }
  const fingerprint = planFingerprint(updated)
  const locks = Object.fromEntries(updated.map((pkg) => [pkg.id, packageHash(pkg)]))
  return {
    ok: true,
    state: {
      ...state,
      packages: updated,
      fingerprint,
      approved: { fingerprint, locks, approvedAt: now },
    },
  }
}

export function startPackage(
  state: HerdrWorkflow.State,
  packageID: HerdrWorkflow.PackageID,
): { ok: true; state: HerdrWorkflow.State } | { ok: false; error: string } {
  const lockError = verifyLock(state)
  if (lockError) return { ok: false, error: lockError }
  if (state.active && state.active.packageID !== packageID)
    return { ok: false, error: `Work package ${state.active.packageID} is already active; close or block it first.` }
  const pkg = state.packages.find((item) => item.id === packageID)
  if (!pkg) return { ok: false, error: `Work package ${packageID} is not in the plan` }
  if (pkg.status === "done") return { ok: false, error: `Work package ${packageID} is already done` }
  const unfinished = pkg.dependsOn.filter(
    (dep) => state.packages.find((item) => item.id === dep)?.status !== "done",
  )
  if (unfinished.length > 0)
    return { ok: false, error: `Work package ${packageID} is waiting on unfinished dependencies: ${unfinished.join(", ")}` }
  const nextStatus = pkg.status === "rework" ? "rework" : "doing"
  return {
    ok: true,
    state: {
      ...state,
      packages: state.packages.map((item) => (item.id === packageID ? { ...item, status: nextStatus } : item)),
      active: state.active ?? { packageID, findings: [] },
    },
  }
}

export function submitExecutorReport(
  state: HerdrWorkflow.State,
  report: string,
  resolutions: Readonly<Record<string, string>>,
  sourceHash: string,
): { ok: true; state: HerdrWorkflow.State } | { ok: false; error: string } {
  const lockError = verifyLock(state)
  if (lockError) return { ok: false, error: lockError }
  const active = state.active
  if (!active) return { ok: false, error: "No active work package. Call start_package first." }
  const pkg = state.packages.find((item) => item.id === active.packageID)
  if (!pkg || (pkg.status !== "doing" && pkg.status !== "rework"))
    return { ok: false, error: `Work package ${active.packageID} is in status "${pkg?.status ?? "missing"}", not doing/rework.` }
  const missing = active.findings.filter((finding) => !resolutions[finding.id]?.trim()).map((finding) => finding.id)
  if (missing.length > 0)
    return { ok: false, error: `Executor report skipped required findings: ${missing.join(", ")}` }
  const resolvedFindings = active.findings.map((finding) => ({
    ...finding,
    resolution: resolutions[finding.id]?.trim() || finding.resolution,
  }))
  return {
    ok: true,
    state: {
      ...state,
      packages: state.packages.map((item) => (item.id === pkg.id ? { ...item, status: "review" } : item)),
      active: {
        ...active,
        executorReport: report,
        findings: resolvedFindings,
        preReviewSourceHash: sourceHash,
        seal: undefined,
      },
    },
  }
}

export function computeSeal(
  pkg: HerdrWorkflow.WorkPackage,
  sourceHash: string,
  executorReport: string,
  reviewerReport: string,
  check: HerdrWorkflow.CheckRecord,
  now: number,
): HerdrWorkflow.ReviewSeal {
  return {
    packageID: pkg.id,
    packageHash: packageHash(pkg),
    sourceHash,
    reportHash: sha256(`${executorReport}\x1f${reviewerReport}`),
    checkHash: sha256(`${check.command}\x1f${check.status}\x1f${check.exitCode ?? ""}\x1f${check.sourceHash}`),
    at: now,
  }
}

export function submitReview(
  state: HerdrWorkflow.State,
  input: {
    verdict: HerdrWorkflow.Verdict
    report: string
    findings?: readonly string[]
    postReviewSourceHash: string
    check: HerdrWorkflow.CheckRecord
    now?: number
  },
): { ok: true; state: HerdrWorkflow.State; effectiveVerdict: HerdrWorkflow.Verdict; overridden: boolean } | { ok: false; error: string } {
  const lockError = verifyLock(state)
  if (lockError) return { ok: false, error: lockError }
  const active = state.active
  if (!active) return { ok: false, error: "No active work package." }
  const pkg = state.packages.find((item) => item.id === active.packageID)
  if (!pkg || pkg.status !== "review")
    return { ok: false, error: `Work package ${active.packageID} is not in review (status: ${pkg?.status ?? "missing"}).` }
  if (active.preReviewSourceHash && input.postReviewSourceHash !== active.preReviewSourceHash)
    return {
      ok: false,
      error: "Reviewer modified source files during review. Revert reviewer edits and re-review.",
    }

  const now = input.now ?? Date.now()
  const overridden = input.verdict === "PASS" && input.check.status === "failed"
  const effectiveVerdict: HerdrWorkflow.Verdict = overridden ? "FAIL" : input.verdict

  if (effectiveVerdict === "FAIL") {
    const rawFindings = [...(input.findings ?? [])]
    if (overridden) {
      rawFindings.push(
        `Acceptance command failed (${input.check.error ?? `exit ${input.check.exitCode ?? "unknown"}`}): ${input.check.command}`,
      )
    }
    if (rawFindings.length === 0)
      return { ok: false, error: "A FAIL verdict must include at least one numbered finding." }
    const numbered = rawFindings.map((message, index) => ({
      id: `F-${index + 1}`,
      message: message.trim(),
    }))
    const retries = pkg.retries + 1
    const nextStatus = retries >= maxRetries ? "blocked" : "rework"
    return {
      ok: true,
      effectiveVerdict,
      overridden,
      state: {
        ...state,
        packages: state.packages.map((item) =>
          item.id === pkg.id ? { ...item, retries, status: nextStatus } : item,
        ),
        active: {
          ...active,
          reviewerReport: input.report,
          verdict: "FAIL",
          findings: numbered,
          check: input.check,
          seal: undefined,
        },
      },
    }
  }

  const seal = computeSeal(pkg, input.postReviewSourceHash, active.executorReport ?? "", input.report, input.check, now)
  return {
    ok: true,
    effectiveVerdict: "PASS",
    overridden: false,
    state: {
      ...state,
      active: {
        ...active,
        reviewerReport: input.report,
        verdict: "PASS",
        check: input.check,
        seal,
      },
    },
  }
}

export function closePackage(
  state: HerdrWorkflow.State,
  currentSourceHash: string,
): { ok: true; state: HerdrWorkflow.State } | { ok: false; error: string } {
  const lockError = verifyLock(state)
  if (lockError) return { ok: false, error: lockError }
  const active = state.active
  if (!active || !active.seal || !active.check)
    return { ok: false, error: "Cannot close package without a valid PASS review seal." }
  const pkg = state.packages.find((item) => item.id === active.packageID)
  if (!pkg) return { ok: false, error: `Work package ${active.packageID} is not in the plan.` }
  const expected = computeSeal(
    pkg,
    currentSourceHash,
    active.executorReport ?? "",
    active.reviewerReport ?? "",
    active.check,
    active.seal.at,
  )
  const valid =
    active.seal.packageID === expected.packageID &&
    active.seal.packageHash === expected.packageHash &&
    active.seal.sourceHash === expected.sourceHash &&
    active.seal.reportHash === expected.reportHash &&
    active.seal.checkHash === expected.checkHash
  if (!valid)
    return {
      ok: false,
      error: "Evidence seal is invalid: source files, report, or package changed after review. Re-run review.",
    }
  return {
    ok: true,
    state: {
      ...state,
      packages: state.packages.map((item) => (item.id === pkg.id ? { ...item, status: "done" } : item)),
      active: undefined,
      workerEpoch: (state.workerEpoch ?? 0) + 1,
    },
  }
}

export function startBatch(
  state: HerdrWorkflow.State,
  packageIDs: readonly HerdrWorkflow.PackageID[] | undefined,
  autoCommit = true,
): { ok: true; state: HerdrWorkflow.State } | { ok: false; error: string } {
  const lockError = verifyLock(state)
  if (lockError) return { ok: false, error: lockError }
  const requested =
    packageIDs && packageIDs.length > 0
      ? [...packageIDs]
      : state.packages.filter((pkg) => pkg.status !== "done").map((pkg) => pkg.id)
  if (requested.length === 0) return { ok: false, error: "All work packages are already done." }
  const known = new Set(state.packages.map((pkg) => pkg.id))
  const unknown = requested.filter((id) => !known.has(id))
  if (unknown.length > 0) return { ok: false, error: `Unknown work packages in batch: ${unknown.join(", ")}` }
  return {
    ok: true,
    state: {
      ...state,
      batch: {
        queue: requested,
        autoCommit,
        status: "running",
        replanSignatures: state.batch?.replanSignatures ?? [],
      },
    },
  }
}

export function nextBatchPackage(
  state: HerdrWorkflow.State,
):
  | { kind: "ready"; packageID: HerdrWorkflow.PackageID }
  | { kind: "active"; packageID: HerdrWorkflow.PackageID }
  | { kind: "completed" }
  | { kind: "blocked"; reason: string } {
  if (!state.batch) return { kind: "blocked", reason: "No active batch." }
  if (state.active) {
    const activePkg = state.packages.find((item) => item.id === state.active?.packageID)
    if (activePkg?.status === "blocked")
      return { kind: "blocked", reason: `Active package ${activePkg.id} is blocked after ${activePkg.retries} retries.` }
    return { kind: "active", packageID: state.active.packageID }
  }
  const done = new Set(state.packages.filter((pkg) => pkg.status === "done").map((pkg) => pkg.id))
  const remaining = state.batch.queue.filter((id) => !done.has(id))
  if (remaining.length === 0) return { kind: "completed" }
  for (const id of remaining) {
    const pkg = state.packages.find((item) => item.id === id)
    if (!pkg || pkg.status === "blocked") continue
    if (pkg.dependsOn.every((dep) => done.has(dep))) return { kind: "ready", packageID: id }
  }
  return { kind: "blocked", reason: `No dependency-ready package remaining in batch (${remaining.join(", ")}).` }
}

export function recordAutoReplan(
  state: HerdrWorkflow.State,
  packageID: HerdrWorkflow.PackageID,
  failureSummary: string,
): { ok: true; state: HerdrWorkflow.State; signature: string } | { ok: false; error: string } {
  const hash = sha256(`${packageID}\x1f${normalize(failureSummary)}`).slice(0, 16)
  const signature = `${packageID}:${hash}`
  const existing = state.batch?.replanSignatures ?? []
  if (existing.includes(signature)) {
    return {
      ok: false,
      error: `Auto-replan already attempted once for failure signature ${signature} on ${packageID}; escalating to user.`,
    }
  }
  const packageAttempts = existing.filter((item) => item.startsWith(`${packageID}:`)).length
  if (packageAttempts >= maxAutoReplansPerPackage) {
    return {
      ok: false,
      error: `Auto-replan limit (${maxAutoReplansPerPackage}) reached for ${packageID}; escalating to user.`,
    }
  }
  return {
    ok: true,
    signature,
    state: {
      ...state,
      batch: state.batch
        ? { ...state.batch, replanSignatures: [...existing, signature] }
        : { queue: [packageID], autoCommit: false, status: "running", replanSignatures: [signature] },
    },
  }
}

export function stagePrefix(packageID: HerdrWorkflow.PackageID): string {
  return packageID.split(".").slice(0, 2).join(".")
}

export function stageComplete(state: HerdrWorkflow.State, stage: string): boolean {
  const inStage = state.packages.filter((pkg) => stagePrefix(pkg.id) === stage)
  return inStage.length > 0 && inStage.every((pkg) => pkg.status === "done")
}

export function recordStageCheck(
  state: HerdrWorkflow.State,
  stage: string,
  check: HerdrWorkflow.CheckRecord,
): { ok: true; state: HerdrWorkflow.State } | { ok: false; error: string } {
  if (!stageComplete(state, stage))
    return { ok: false, error: `Stage ${stage} still has unfinished work packages.` }
  const others = (state.stageChecks ?? []).filter((item) => item.stage !== stage)
  return {
    ok: true,
    state: {
      ...state,
      stageChecks: [...others, { stage, check }],
    },
  }
}

export function renderPlanMarkdown(state: HerdrWorkflow.State): string {
  const lines = [
    "# Herdr Plan",
    "",
    `- Fingerprint: \`${state.fingerprint.slice(0, 12)}\``,
    `- Status: ${state.approved ? "Approved & Locked" : "Draft"}`,
    "",
  ]
  for (const pkg of state.packages) {
    lines.push(`##### ${pkg.id} ${pkg.title}`)
    lines.push(`- Status: ${pkg.status}`)
    lines.push(`- Retries: ${pkg.retries}`)
    lines.push(`- Depends on: ${pkg.dependsOn.length > 0 ? pkg.dependsOn.join(", ") : "-"}`)
    lines.push(`- Objective: ${pkg.objective}`)
    lines.push(`- Steps: ${pkg.steps}`)
    lines.push(`- Tools: ${pkg.tools}`)
    lines.push(`- Files: ${pkg.files.join(", ")}`)
    lines.push(`- Acceptance: ${pkg.acceptance}`)
    if (pkg.acceptanceCommand) lines.push(`- Acceptance command: \`${pkg.acceptanceCommand}\``)
    lines.push(`- Constraints: ${pkg.constraints}`)
    if (pkg.notes) lines.push(`- Notes: ${pkg.notes}`)
    lines.push("")
  }
  return lines.join("\n")
}

export const sourceSnapshot = Effect.fn("HerdrWorkflowEngine.sourceSnapshot")(function* (
  directory: string,
  processes: AppProcess.Interface,
) {
  const status = yield* processes
    .run(ChildProcess.make("git", ["status", "--porcelain=v1", "-uall"], { cwd: directory, stdin: "ignore" }), {
      timeout: "10 seconds",
      maxOutputBytes: 256 * 1024,
      maxErrorBytes: 8 * 1024,
    })
    .pipe(Effect.option)
  if (Option.isNone(status) || status.value.exitCode !== 0) return sha256(`no-git:${directory}`)
  const statusText = status.value.stdout.toString("utf8")
  const diff = yield* processes
    .run(ChildProcess.make("git", ["diff", "HEAD"], { cwd: directory, stdin: "ignore" }), {
      timeout: "15 seconds",
      maxOutputBytes: 2 * 1024 * 1024,
      maxErrorBytes: 8 * 1024,
    })
    .pipe(Effect.option)
  const diffText = Option.isSome(diff) && diff.value.exitCode === 0 ? diff.value.stdout.toString("utf8") : ""
  const untracked = statusText
    .split("\n")
    .filter((line) => line.startsWith("?? "))
    .map((line) => line.slice(3).trim())
    .sort()
  const untrackedHashes = yield* Effect.forEach(
    untracked,
    (rel) =>
      Effect.promise(async () => {
        const file = Bun.file(`${directory}/${rel}`)
        if (!(await file.exists())) return `${rel}:missing`
        return `${rel}:${createHash("sha256").update(await file.bytes()).digest("hex")}`
      }),
    { concurrency: 8 },
  )
  return sha256(`${statusText}\x1f${diffText}\x1f${untrackedHashes.join("\n")}`)
})

export const runAcceptance = Effect.fn("HerdrWorkflowEngine.runAcceptance")(function* (
  rawCommand: string | undefined,
  directory: string,
  processes: AppProcess.Interface,
) {
  let command = (rawCommand ?? "").trim()
  // Strip single Markdown code-span backticks so the shell runs the command itself.
  if (command.length > 1 && command.startsWith("`") && command.endsWith("`") && command.split("`").length === 3) {
    command = command.slice(1, -1).trim()
  }
  const before = yield* sourceSnapshot(directory, processes)
  if (!command || command === "-") {
    return {
      command: "-",
      status: "manual" as const,
      output: "",
      sourceHash: before,
      at: Date.now(),
    } satisfies HerdrWorkflow.CheckRecord
  }
  const result = yield* processes
    .run(ChildProcess.make("/bin/sh", ["-c", command], { cwd: directory, extendEnv: true, stdin: "ignore" }), {
      timeout: "5 minutes",
      maxOutputBytes: 256 * 1024,
      maxErrorBytes: 64 * 1024,
    })
    .pipe(
      Effect.match({
        onFailure: (error) => ({ ok: false as const, error: error.message }),
        onSuccess: (value) => ({ ok: true as const, value }),
      }),
    )
  const after = yield* sourceSnapshot(directory, processes)
  if (!result.ok) {
    return {
      command,
      status: "failed" as const,
      output: "",
      sourceHash: after,
      error: result.error,
      at: Date.now(),
    } satisfies HerdrWorkflow.CheckRecord
  }
  const output = [result.value.stdout.toString("utf8"), result.value.stderr.toString("utf8")].filter(Boolean).join("\n")
  if (after !== before) {
    return {
      command,
      status: "failed" as const,
      exitCode: result.value.exitCode,
      output: tailOutput(output, failOutputLimit),
      sourceHash: after,
      error: "Acceptance check modified source files",
      at: Date.now(),
    } satisfies HerdrWorkflow.CheckRecord
  }
  const passed = result.value.exitCode === 0
  return {
    command,
    status: passed ? ("passed" as const) : ("failed" as const),
    exitCode: result.value.exitCode,
    output: tailOutput(output, passed ? passOutputLimit : failOutputLimit),
    sourceHash: after,
    at: Date.now(),
  } satisfies HerdrWorkflow.CheckRecord
})

function tailOutput(output: string, limit: number) {
  if (output.length <= limit) return output
  return `[...truncated]\n${output.slice(-limit)}`
}

export const load = (kv: KV.Interface, sessionID: string) =>
  kv.get(`${kvPrefix}${sessionID}`).pipe(
    Effect.map((raw) => (raw === undefined ? undefined : Option.getOrUndefined(decodeState(raw)))),
  )

export const save = (kv: KV.Interface, sessionID: string, state: HerdrWorkflow.State) =>
  kv.set(`${kvPrefix}${sessionID}`, state)
