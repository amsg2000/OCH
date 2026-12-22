export * as HerdrWorkflowEngine from "./workflow.js"

import { Herdr } from "@opencode/schema/herdr"
import { HerdrWorkflow } from "@opencode/schema/herdr-workflow"
import { AppProcess } from "@opencode/util/process"
import { createHash, randomUUID } from "node:crypto"
import path from "node:path"
import { Effect, Option, Schema, Semaphore } from "effect"
import { ChildProcess } from "effect/process"
import { KV } from "../kv.js"

export const maxRetries = 3
export const maxAutoReplansPerPackage = 2
export const maxReportLength = 32_000
// Mirrors the HerdrWorkflow.Finding message and resolution limits, so admitted findings always reload.
const maxFindingLength = 2000
const kvPrefix = "herdr:workflow:"
const workerOutputPrefix = "herdr:worker-output:"
const passOutputLimit = 500
const failOutputLimit = 4000
const decodeState = Schema.decodeUnknownOption(HerdrWorkflow.State)

export class WorkflowError extends Schema.TaggedError<WorkflowError>()("HerdrWorkflow.Error", {
  message: Schema.String,
}) {}

// One mutation lock per coordinator session, shared by the herdr_workflow tool and server handlers,
// so concurrent read-modify-write updates of the same workflow state cannot overwrite each other.
const coordinatorLocks = new Map<string, Semaphore.Semaphore>()

export function withCoordinatorLock<A, E, R>(
  coordinatorID: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.suspend(() => {
    const existing = coordinatorLocks.get(coordinatorID)
    if (existing) return existing.withPermit(effect)
    const created = Semaphore.makeUnsafe(1)
    coordinatorLocks.set(coordinatorID, created)
    return created.withPermit(effect)
  })
}

export function releaseCoordinatorLock(coordinatorID: string) {
  coordinatorLocks.delete(coordinatorID)
}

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
    `files=${[...pkg.files]
      .map((file) => file.trim())
      .sort()
      .join(",")}`,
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
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  packages.forEach((pkg) => {
    if (seen.has(pkg.id)) duplicates.add(pkg.id)
    seen.add(pkg.id)
  })
  const byID = new Map(packages.map((pkg) => [pkg.id, pkg]))
  const fieldErrors = packages.flatMap((pkg) => [
    ...(duplicates.has(pkg.id) ? [`${pkg.id}: duplicate work package ID`] : []),
    ...(pkg.files.length === 0 ? [`${pkg.id}: files must list at least one path`] : []),
    ...(!Number.isInteger(pkg.retries) || pkg.retries < 0 ? [`${pkg.id}: retries must be a non-negative integer`] : []),
    ...pkg.dependsOn.flatMap((dep) =>
      dep === pkg.id
        ? [`${pkg.id}: depends on itself`]
        : !byID.has(dep)
          ? [`${pkg.id}: dependsOn ${dep} is not in this plan`]
          : [],
    ),
  ])
  const cycleErrors = [...byID.keys()].flatMap((start) => (hasCycle(byID, start) ? [`${start}: dependency cycle`] : []))
  return [...new Set([...fieldErrors, ...cycleErrors])]
}

function hasCycle(byID: ReadonlyMap<string, HerdrWorkflow.WorkPackage>, start: string): boolean {
  const visit = (current: string, visited: ReadonlySet<string>): boolean => {
    const pkg = byID.get(current)
    if (!pkg) return false
    return pkg.dependsOn.some((dep) => {
      if (dep === start) return true
      if (visited.has(dep)) return false
      return visit(dep, new Set([...visited, dep]))
    })
  }
  return visit(start, new Set())
}

export function verifyLock(state: HerdrWorkflow.State): string | undefined {
  if (!state.approved) return "The plan is not approved yet. Collect peer agreements and run approve_plan first."
  const approved = state.approved
  const current = planFingerprint(state.packages)
  if (approved.fingerprint !== current)
    return "The plan content changed after approval. Obtain fresh peer agreements and user approval."
  const added = state.packages.find((pkg) => !approved.locks[pkg.id])
  if (added) return `Work package ${added.id} was added after approval.`
  const modified = state.packages.find((pkg) => approved.locks[pkg.id] !== packageHash(pkg))
  if (modified) return `Work package ${modified.id} changed after approval.`
  const currentIDs = new Set(state.packages.map((pkg) => pkg.id))
  const removed = Object.keys(approved.locks).find((lockedID) => !currentIDs.has(lockedID))
  if (removed) return `Work package ${removed} was removed after approval.`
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

// A notes-only state (notes saved before any plan) has no packages; it is not a plan.
export function hasPlan(state: HerdrWorkflow.State | undefined): boolean {
  return Boolean(state && state.packages.length > 0)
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
  const batch = previous?.batch ? reconcileBatch(previous.batch, previous.packages, packages, unchanged) : undefined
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
      batch,
      stageChecks: unchanged ? previous?.stageChecks : filterValidStageChecks(previous?.stageChecks, packages),
      workerEpoch: previous?.workerEpoch,
      history: previous?.history,
      notes: previous?.notes,
      ...(previous?.imported ? { imported: previous.imported } : {}),
    },
  }
}

export function upsertPlan(
  previous: HerdrWorkflow.State | undefined,
  input: {
    readonly upsertPackages?: readonly HerdrWorkflow.WorkPackage[]
    readonly removePackageIDs?: readonly HerdrWorkflow.PackageID[]
  },
): { ok: true; state: HerdrWorkflow.State; changedPackages: readonly string[] } | { ok: false; error: string } {
  const upserts = input.upsertPackages ?? []
  const removals = input.removePackageIDs ?? []
  if (upserts.length === 0 && removals.length === 0)
    return { ok: false, error: "Provide at least one package in upsertPackages or removePackageIDs" }
  const seenUpserts = new Set<string>()
  const duplicateUpserts = upserts
    .filter((pkg) => {
      if (seenUpserts.has(pkg.id)) return true
      seenUpserts.add(pkg.id)
      return false
    })
    .map((pkg) => pkg.id)
  if (duplicateUpserts.length > 0)
    return { ok: false, error: `Duplicate work package IDs in upsertPackages: ${[...new Set(duplicateUpserts)].join(", ")}` }
  const removeSet = new Set<string>(removals)
  const overlap = upserts.filter((pkg) => removeSet.has(pkg.id)).map((pkg) => pkg.id)
  if (overlap.length > 0)
    return { ok: false, error: `Cannot both upsert and remove work package IDs: ${overlap.join(", ")}` }
  const base = previous?.packages ?? []
  const existingIDs = new Set<string>(base.map((pkg) => pkg.id))
  const missingRemovals = [...removeSet].filter((id) => !existingIDs.has(id))
  if (missingRemovals.length > 0)
    return { ok: false, error: `Cannot remove unknown work package IDs: ${missingRemovals.join(", ")}` }
  const byID = new Map(upserts.map((pkg) => [pkg.id, pkg]))
  const updated = base.filter((pkg) => !removeSet.has(pkg.id)).map((pkg) => byID.get(pkg.id) ?? pkg)
  const appended = upserts.filter((pkg) => !existingIDs.has(pkg.id))
  return submitPlan(previous, [...updated, ...appended])
}

function reconcileBatch(
  batch: HerdrWorkflow.BatchState,
  before: readonly HerdrWorkflow.WorkPackage[],
  after: readonly HerdrWorkflow.WorkPackage[],
  unchanged: boolean,
): HerdrWorkflow.BatchState {
  if (unchanged) return batch
  const known = new Set(after.map((pkg) => pkg.id))
  const beforeIDs = new Set(before.map((pkg) => pkg.id))
  const kept = batch.queue.filter((id) => known.has(id))
  const added = after.filter((pkg) => !beforeIDs.has(pkg.id) && pkg.status !== "done").map((pkg) => pkg.id)
  const queue = [...kept, ...added]
  return {
    ...batch,
    queue: queue.length > 0 ? queue : after.filter((pkg) => pkg.status !== "done").map((pkg) => pkg.id),
  }
}

function filterValidStageChecks(
  checks: readonly HerdrWorkflow.StageCheck[] | undefined,
  packages: readonly HerdrWorkflow.WorkPackage[],
): HerdrWorkflow.StageCheck[] | undefined {
  if (!checks) return undefined
  const kept = checks.filter((entry) => {
    const inStage = packages.filter((pkg) => stagePrefix(pkg.id) === entry.stage)
    return inStage.length > 0 && inStage.every((pkg) => pkg.status === "done")
  })
  return kept.length > 0 ? kept : undefined
}

function diffPackages(
  before: readonly HerdrWorkflow.WorkPackage[],
  after: readonly HerdrWorkflow.WorkPackage[],
): string[] {
  const prev = new Map(before.map((pkg) => [pkg.id, packageHash(pkg)]))
  const next = new Map(after.map((pkg) => [pkg.id, packageHash(pkg)]))
  const changed = [
    ...[...next.entries()].filter(([id, hash]) => prev.get(id) !== hash).map(([id]) => id),
    ...[...prev.keys()].filter((id) => !next.has(id)),
  ]
  return [...new Set(changed)].sort()
}

export function recordAgreement(
  state: HerdrWorkflow.State,
  worker: Herdr.Worker,
  now = Date.now(),
): HerdrWorkflow.State {
  const others = state.agreements.filter((item) => !(item.worker === worker && item.fingerprint === state.fingerprint))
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
  const unfinished = pkg.dependsOn.filter((dep) => state.packages.find((item) => item.id === dep)?.status !== "done")
  if (unfinished.length > 0)
    return {
      ok: false,
      error: `Work package ${packageID} is waiting on unfinished dependencies: ${unfinished.join(", ")}`,
    }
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
  preReviewCheck?: HerdrWorkflow.CheckRecord,
): { ok: true; state: HerdrWorkflow.State } | { ok: false; error: string } {
  const lockError = verifyLock(state)
  if (lockError) return { ok: false, error: lockError }
  const active = state.active
  if (!active) return { ok: false, error: "No active work package. Call start_package first." }
  const lengthError = reportLengthError("Executor", report)
  if (lengthError) return { ok: false, error: lengthError }
  const pkg = state.packages.find((item) => item.id === active.packageID)
  if (!pkg || (pkg.status !== "doing" && pkg.status !== "rework"))
    return {
      ok: false,
      error: `Work package ${active.packageID} is in status "${pkg?.status ?? "missing"}", not doing/rework.`,
    }
  const missing = active.findings.filter((finding) => !resolutions[finding.id]?.trim()).map((finding) => finding.id)
  if (missing.length > 0)
    return { ok: false, error: `Executor report skipped required findings: ${missing.join(", ")}` }
  const oversized = active.findings
    .filter((finding) => (resolutions[finding.id]?.trim().length ?? 0) > maxFindingLength)
    .map((finding) => finding.id)
  if (oversized.length > 0)
    return {
      ok: false,
      error: `Resolutions for ${oversized.join(", ")} exceed ${maxFindingLength} characters. Shorten them and resubmit.`,
    }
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
        ...(preReviewCheck ? { preReviewCheck } : { preReviewCheck: undefined }),
        seal: undefined,
      },
    },
  }
}

// Enforced on new submissions only: schema decoding stays unbounded so stored oversized reports still load.
function reportLengthError(role: string, report: string) {
  if (report.length <= maxReportLength) return
  return `${role} report is ${report.length} characters; the limit is ${maxReportLength}. Shorten it and resubmit.`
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
):
  | { ok: true; state: HerdrWorkflow.State; effectiveVerdict: HerdrWorkflow.Verdict; overridden: boolean }
  | { ok: false; error: string } {
  const lockError = verifyLock(state)
  if (lockError) return { ok: false, error: lockError }
  const active = state.active
  if (!active) return { ok: false, error: "No active work package." }
  const lengthError = reportLengthError("Reviewer", input.report)
  if (lengthError) return { ok: false, error: lengthError }
  const pkg = state.packages.find((item) => item.id === active.packageID)
  if (!pkg || pkg.status !== "review")
    return {
      ok: false,
      error: `Work package ${active.packageID} is not in review (status: ${pkg?.status ?? "missing"}).`,
    }
  if (active.preReviewSourceHash && input.postReviewSourceHash !== active.preReviewSourceHash)
    return {
      ok: false,
      error: "Reviewer modified source files during review. Revert reviewer edits and re-review.",
    }

  const now = input.now ?? Date.now()
  const overridden = input.verdict === "PASS" && input.check.status === "failed"
  const effectiveVerdict: HerdrWorkflow.Verdict = overridden ? "FAIL" : input.verdict

  if (effectiveVerdict === "FAIL") {
    const submitted = (input.findings ?? []).map((message) => message.trim())
    const invalid = submitted.findIndex((message) => message.length === 0 || message.length > maxFindingLength)
    if (invalid !== -1)
      return {
        ok: false,
        error: `Finding ${invalid + 1} is ${submitted[invalid].length} characters after trimming; it must be 1 to ${maxFindingLength}.`,
      }
    // The full command stays in `check`; the synthesized finding is cut to fit the Finding schema.
    const failure = input.check.error ?? `exit ${input.check.exitCode ?? "unknown"}`
    const acceptanceFinding = `Acceptance command failed (${failure}): ${input.check.command}`.trim()
    const messages = overridden
      ? [
          ...submitted,
          acceptanceFinding.length > maxFindingLength
            ? `${acceptanceFinding.slice(0, maxFindingLength - 1)}…`
            : acceptanceFinding,
        ]
      : submitted
    if (messages.length === 0) return { ok: false, error: "A FAIL verdict must include at least one numbered finding." }
    const numbered = messages.map((message, index) => ({ id: `F-${index + 1}`, message }))
    const retries = pkg.retries + 1
    const nextStatus = retries >= maxRetries ? "blocked" : "rework"
    return {
      ok: true,
      effectiveVerdict,
      overridden,
      state: {
        ...state,
        packages: state.packages.map((item) => (item.id === pkg.id ? { ...item, retries, status: nextStatus } : item)),
        active: {
          ...active,
          reviewerReport: input.report,
          verdict: "FAIL",
          findings: numbered,
          preReviewCheck: undefined,
          check: input.check,
          seal: undefined,
        },
        history: [
          ...(state.history ?? []),
          {
            packageID: active.packageID,
            executorReport: active.executorReport,
            reviewerReport: input.report,
            verdict: "FAIL",
            findings: numbered,
            preReviewSourceHash: active.preReviewSourceHash,
            check: input.check,
            revisionHash: packageHash(pkg),
            closedAt: now,
          },
        ],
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
        preReviewCheck: undefined,
        check: input.check,
        seal,
      },
    },
  }
}

export function closePackage(
  state: HerdrWorkflow.State,
  currentSourceHash: string,
  now = Date.now(),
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
      history: [...(state.history ?? []), { ...active, revisionHash: active.seal.packageHash, closedAt: now }],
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
      return {
        kind: "blocked",
        reason: `Active package ${activePkg.id} is blocked after ${activePkg.retries} retries.`,
      }
    return { kind: "active", packageID: state.active.packageID }
  }
  const done = new Set(state.packages.filter((pkg) => pkg.status === "done").map((pkg) => pkg.id))
  const remaining = state.batch.queue.filter((id) => !done.has(id))
  if (remaining.length === 0) return { kind: "completed" }
  const ready = remaining.find((id) => {
    const pkg = state.packages.find((item) => item.id === id)
    return pkg !== undefined && pkg.status !== "blocked" && pkg.dependsOn.every((dep) => done.has(dep))
  })
  if (ready) return { kind: "ready", packageID: ready }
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
  if (!stageComplete(state, stage)) return { ok: false, error: `Stage ${stage} still has unfinished work packages.` }
  const others = (state.stageChecks ?? []).filter((item) => item.stage !== stage)
  return {
    ok: true,
    state: {
      ...state,
      stageChecks: [...others, { stage, check }],
    },
  }
}

// Mirror the HerdrWorkflow.WorkflowNote limits, so saved notes always reload.
const maxNoteIDLength = 64
const maxNoteTitleLength = 200
const maxNoteContentLength = 16_000
// The JavaScript Date range: a timestamp outside it cannot be rendered as an ISO date.
const maxDateMs = 8.64e15

export function saveNote(
  state: HerdrWorkflow.State | undefined,
  input: { id?: string; title: string; content: string; now?: number },
): { ok: true; state: HerdrWorkflow.State; note: HerdrWorkflow.WorkflowNote } | { ok: false; error: string } {
  const title = input.title.trim()
  const content = input.content.trim()
  if (!title) return { ok: false, error: "Note title must not be empty." }
  if (!content) return { ok: false, error: "Note content must not be empty." }
  if (title.length > maxNoteTitleLength)
    return { ok: false, error: `Note title is ${title.length} characters; the limit is ${maxNoteTitleLength}.` }
  if (content.length > maxNoteContentLength)
    return { ok: false, error: `Note content is ${content.length} characters; the limit is ${maxNoteContentLength}.` }
  const notes = state?.notes ?? []
  const id = input.id?.trim() || nextNoteID(notes)
  if (id.length > maxNoteIDLength)
    return { ok: false, error: `Note ID is ${id.length} characters; the limit is ${maxNoteIDLength}.` }
  const updatedAt = input.now ?? Date.now()
  if (!Number.isFinite(updatedAt) || Math.abs(updatedAt) > maxDateMs)
    return { ok: false, error: `Note timestamp ${updatedAt} is not a valid date.` }
  const note = { id, title, content, updatedAt }
  const exists = notes.some((item) => item.id === id)
  const nextNotes = exists ? notes.map((item) => (item.id === id ? note : item)) : [...notes, note]
  // Without a plan, start a notes-only state: no packages and an empty fingerprint, so no plan is implied.
  const base = state ?? { version: 1 as const, packages: [], fingerprint: "", agreements: [], objections: [] }
  return { ok: true, note, state: { ...base, notes: nextNotes } }
}

// The smallest unused N-<k>: among n notes one of N-1..N-(n+1) is always free, so the ID stays short
// and exact however large the numeric suffixes of explicit IDs are.
function nextNoteID(notes: readonly HerdrWorkflow.WorkflowNote[]) {
  const taken = new Set(notes.map((note) => note.id))
  const free = Array.from({ length: notes.length + 1 }, (_, index) => `N-${index + 1}`).find((id) => !taken.has(id))
  return free ?? `N-${notes.length + 1}`
}

export function deleteNote(
  state: HerdrWorkflow.State | undefined,
  noteID: string,
): { ok: true; state: HerdrWorkflow.State } | { ok: false; error: string } {
  const id = noteID.trim()
  const notes = state?.notes ?? []
  if (!state || !notes.some((note) => note.id === id)) return { ok: false, error: `Note ${id} does not exist.` }
  const remaining = notes.filter((note) => note.id !== id)
  return { ok: true, state: { ...state, notes: remaining.length > 0 ? remaining : undefined } }
}

export function renderNoteMarkdown(note: HerdrWorkflow.WorkflowNote): string {
  return [
    `## ${normalize(note.title)}`,
    "",
    `- ID: ${note.id}`,
    `- Updated: ${renderTimestamp(note.updatedAt)}`,
    "",
    note.content,
    "",
  ].join("\n")
}

// Stored notes may hold any schema-valid number; only render an ISO date when one exists.
function renderTimestamp(value: number) {
  if (!Number.isFinite(value) || Math.abs(value) > maxDateMs) return String(value)
  return new Date(value).toISOString()
}

export function renderNotesMarkdown(state: HerdrWorkflow.State | undefined): string {
  const notes = state?.notes ?? []
  if (notes.length === 0) return ""
  return ["# Herdr Notes", "", ...notes.map(renderNoteMarkdown)].join("\n")
}

export function renderPlanMarkdown(state: HerdrWorkflow.State): string {
  if (state.packages.length === 0) return ""
  const header = [
    "# Herdr Plan",
    "",
    `- Fingerprint: \`${state.fingerprint.slice(0, 12)}\``,
    `- Status: ${state.approved ? "Approved & Locked" : "Draft"}`,
    ...(state.imported ? [`- Imported from: \`${state.imported.plan}\` on ${renderTimestamp(state.imported.at)}`] : []),
    "",
  ]
  const body = state.packages.flatMap((pkg) => [
    `##### ${pkg.id} ${pkg.title}`,
    `- Status: ${pkg.status}`,
    `- Retries: ${pkg.retries}`,
    `- Depends on: ${pkg.dependsOn.length > 0 ? pkg.dependsOn.join(", ") : "-"}`,
    `- Objective: ${pkg.objective}`,
    `- Steps: ${pkg.steps}`,
    `- Tools: ${pkg.tools}`,
    `- Files: ${pkg.files.join(", ")}`,
    `- Acceptance: ${pkg.acceptance}`,
    ...(pkg.acceptanceCommand ? [`- Acceptance command: \`${pkg.acceptanceCommand}\``] : []),
    `- Constraints: ${pkg.constraints}`,
    ...(pkg.notes ? [`- Notes: ${pkg.notes}`] : []),
    "",
  ])
  return [...header, ...body].join("\n")
}

export function renderReportMarkdown(run: HerdrWorkflow.PackageRun): string {
  if (run.imported !== undefined)
    return [
      `## Package ${run.packageID}`,
      "",
      `- Imported from: \`${run.imported}\``,
      "- OpenCode did not run or check this work. Any verdict below is the old system's.",
      `- File date: ${run.closedAt === undefined ? "-" : renderTimestamp(run.closedAt)}`,
      "",
      run.executorReport ?? "-",
      "",
    ].join("\n")
  return [
    `## Package ${run.packageID}`,
    "",
    `- Revision: ${run.revisionHash ? `\`${run.revisionHash}\`` : "-"}`,
    `- Verdict: ${run.verdict ?? "pending"}`,
    `- Timestamp: ${run.closedAt === undefined ? "-" : new Date(run.closedAt).toISOString()}`,
    "",
    "### Executor report",
    "",
    ...(run.executorReport ? fence(run.executorReport, "markdown") : ["-"]),
    "",
    "### Reviewer report",
    "",
    ...(run.reviewerReport ? fence(run.reviewerReport, "markdown") : ["-"]),
    "",
    "### Findings",
    "",
    ...(run.findings.length > 0
      ? run.findings.flatMap((finding) => [
          ...renderText(finding.id, finding.message),
          ...(finding.resolution ? renderText(`${finding.id} resolution`, finding.resolution) : []),
        ])
      : ["-"]),
    "",
    "### Check",
    "",
    ...(run.check ? renderCheck(run.check) : ["-"]),
    "",
    "### Seal",
    "",
    ...(run.seal
      ? [
          `- Package: ${run.seal.packageID}`,
          `- Package hash: \`${run.seal.packageHash}\``,
          `- Source hash: \`${run.seal.sourceHash}\``,
          `- Report hash: \`${run.seal.reportHash}\``,
          `- Check hash: \`${run.seal.checkHash}\``,
          `- Sealed at: ${new Date(run.seal.at).toISOString()}`,
        ]
      : ["-"]),
    "",
  ].join("\n")
}

export function renderReportsMarkdown(state: HerdrWorkflow.State): string {
  const runs = state.history ?? []
  const stageChecks = state.stageChecks ?? []
  if (runs.length === 0 && stageChecks.length === 0) return ""
  return [
    "# Herdr Reports",
    "",
    ...runs.map(renderReportMarkdown),
    ...(stageChecks.length > 0
      ? [
          "## Stage checks",
          "",
          ...stageChecks.flatMap((entry) => [`### Stage ${entry.stage}`, "", ...renderCheck(entry.check), ""]),
        ]
      : []),
  ].join("\n")
}

function renderCheck(check: HerdrWorkflow.CheckRecord) {
  return [
    ...(unsafeInline(check.command)
      ? ["- Command:", "", ...fence(check.command, "sh")]
      : [`- Command: \`${check.command}\``]),
    `- Status: ${check.status}`,
    ...(check.exitCode === undefined ? [] : [`- Exit code: ${check.exitCode}`]),
    ...(check.error ? renderText("Error", check.error) : []),
    `- Source hash: \`${check.sourceHash}\``,
    `- Run at: ${new Date(check.at).toISOString()}`,
    ...(check.output ? ["", ...fence(check.output, "text")] : []),
  ]
}

// Free text that spans lines or holds backticks could open a fence that swallows the headings after it.
function renderText(label: string, value: string) {
  if (unsafeInline(value)) return [`- ${label}:`, "", ...fence(value, "text")]
  return [`- ${label}: ${value}`]
}

function unsafeInline(value: string) {
  return /[\r\n`]/.test(value)
}

// The fence must be longer than any backtick run in the value, or the value could close it early.
function fence(value: string, info: string) {
  const longest = (value.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0)
  const marker = "`".repeat(Math.max(3, longest + 1))
  return [`${marker}${info}`, value, marker]
}

function parsePorcelainV2Paths(tokens: readonly string[]): {
  readonly headerOid: string
  readonly entries: readonly string[]
  readonly paths: readonly string[]
} {
  const folded = tokens.reduce(
    (acc, token) => {
      if (acc.skipNext) return { ...acc, skipNext: false, entries: [...acc.entries, `orig:${token}`] }
      if (!token) return acc
      if (token.startsWith("# "))
        return token.startsWith("# branch.oid ") ? { ...acc, headerOid: token } : acc
      if (token.startsWith("? "))
        return { ...acc, entries: [...acc.entries, token], paths: [...acc.paths, token.slice(2)] }
      if (token.startsWith("1 ")) {
        const rel = sliceFields(token, 8)
        return { ...acc, entries: [...acc.entries, token], paths: rel ? [...acc.paths, rel] : acc.paths }
      }
      if (token.startsWith("2 ")) {
        const rel = sliceFields(token, 9)
        return {
          ...acc,
          skipNext: true,
          entries: [...acc.entries, token],
          paths: rel ? [...acc.paths, rel] : acc.paths,
        }
      }
      if (token.startsWith("u ")) {
        const rel = sliceFields(token, 10)
        return { ...acc, entries: [...acc.entries, token], paths: rel ? [...acc.paths, rel] : acc.paths }
      }
      return { ...acc, entries: [...acc.entries, token] }
    },
    { headerOid: "", entries: [] as string[], paths: [] as string[], skipNext: false },
  )
  return { headerOid: folded.headerOid, entries: folded.entries, paths: [...new Set(folded.paths)].sort() }
}

function sliceFields(line: string, count: number): string {
  const offset = Array.from({ length: count }).reduce<number>((pos) => {
    if (pos < 0) return -1
    const space = line.indexOf(" ", pos)
    return space === -1 ? -1 : space + 1
  }, 0)
  return offset < 0 ? "" : line.slice(offset)
}

export const sourceSnapshot = Effect.fn("HerdrWorkflowEngine.sourceSnapshot")(function* (
  directory: string,
  processes: AppProcess.Interface,
) {
  const status = yield* processes
    .run(
      ChildProcess.make("git", ["status", "--porcelain=v2", "-z", "--branch", "-uall"], {
        cwd: directory,
        stdin: "ignore",
      }),
      {
        timeout: "10 seconds",
        maxOutputBytes: 2 * 1024 * 1024,
        maxErrorBytes: 8 * 1024,
      },
    )
    .pipe(Effect.option)
  if (Option.isNone(status) || status.value.exitCode !== 0) return sha256(`no-git:${directory}`)
  if (status.value.stdoutTruncated) return sha256(`truncated:${directory}:${randomUUID()}`)
  const parsed = parsePorcelainV2Paths(status.value.stdout.toString("utf8").split("\0"))
  const fileHashes = yield* Effect.forEach(
    parsed.paths,
    (rel) =>
      Effect.promise(async () => {
        const file = Bun.file(path.join(directory, rel))
        if (!(await file.exists())) return `${rel}:missing`
        return `${rel}:${createHash("sha256")
          .update(await file.bytes())
          .digest("hex")}`
      }),
    { concurrency: 8 },
  )
  return sha256(`${parsed.headerOid}\x1f${parsed.entries.join("\n")}\x1f${fileHashes.join("\n")}`)
})

export function normalizeAcceptanceCommand(rawCommand: string | undefined): string {
  const trimmed = (rawCommand ?? "").trim()
  // Strip single Markdown code-span backticks so the shell runs the command itself.
  const unwrapped =
    trimmed.length > 1 && trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.split("`").length === 3
      ? trimmed.slice(1, -1).trim()
      : trimmed
  return unwrapped || "-"
}

export const runAcceptance = Effect.fn("HerdrWorkflowEngine.runAcceptance")(function* (
  rawCommand: string | undefined,
  directory: string,
  processes: AppProcess.Interface,
) {
  const command = normalizeAcceptanceCommand(rawCommand)
  const before = yield* sourceSnapshot(directory, processes)
  if (command === "-") {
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
  kv
    .get(`${kvPrefix}${sessionID}`)
    .pipe(Effect.map((raw) => (raw === undefined ? undefined : Option.getOrUndefined(decodeState(raw)))))

export const save = (kv: KV.Interface, sessionID: string, state: HerdrWorkflow.State) =>
  kv.set(`${kvPrefix}${sessionID}`, state)

export const workerOutputKey = (sessionID: string, epoch: number | undefined, worker: Herdr.Worker) =>
  `${workerOutputPrefix}${sessionID}:${epoch ?? 0}:${worker}`

export const saveWorkerOutput = (
  kv: KV.Interface,
  sessionID: string,
  epoch: number | undefined,
  worker: Herdr.Worker,
  output: string,
) => kv.set(workerOutputKey(sessionID, epoch, worker), output)

export const loadWorkerOutput = (
  kv: KV.Interface,
  sessionID: string,
  epoch: number | undefined,
  worker: Herdr.Worker,
) => kv.get(workerOutputKey(sessionID, epoch, worker)).pipe(Effect.map((raw) => (typeof raw === "string" ? raw : undefined)))
