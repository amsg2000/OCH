export * as HerdrWorkflowTool from "./herdr-workflow.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Tool } from "@opencode/schema/tool"
import { Agent } from "@opencode/schema/agent"
import { Herdr } from "@opencode/schema/herdr"
import { HerdrWorkflow } from "@opencode/schema/herdr-workflow"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Effect, Schema } from "effect"
import { Flag } from "../../flag.js"
import { HerdrGit } from "../../herdr/git.js"
import { HerdrWorkflowEngine } from "../../herdr/workflow.js"
import { KV } from "../../kv.js"
import { HerdrDaemon } from "../../persistent-pty/herdr.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { HerdrSession } from "../../session/herdr.js"
import { SubagentCompletion } from "../../session/subagent-completion.js"
import { toolFailure } from "../runtime.js"

const conversationAgent = Agent.ID.make("conversation")

export function releaseWorkflowLock(sessionID: string) {
  HerdrWorkflowEngine.releaseCoordinatorLock(sessionID)
}

export const workflowInput = Schema.Struct({
  action: Schema.Literals([
    "status",
    "submit_plan",
    "agree",
    "object",
    "approve_plan",
    "amend",
    "start_package",
    "submit_report",
    "submit_review",
    "close_package",
    "batch_start",
    "batch_next",
    "auto_replan",
    "stage_check",
    "export_plan",
    "save_note",
  ]),
  packages: Schema.optional(Schema.Array(HerdrWorkflow.WorkPackage)),
  upsertPackages: Schema.optional(Schema.Array(HerdrWorkflow.WorkPackage)),
  removePackageIDs: Schema.optional(Schema.Array(HerdrWorkflow.PackageID)),
  packageIDs: Schema.optional(Schema.Array(HerdrWorkflow.PackageID)),
  worker: Schema.optional(Herdr.Worker),
  reason: Schema.optional(Schema.String),
  packageID: Schema.optional(HerdrWorkflow.PackageID),
  stage: Schema.optional(Schema.String),
  command: Schema.optional(Schema.String),
  patch: Schema.optional(
    Schema.Struct({
      objective: Schema.optional(Schema.String),
      steps: Schema.optional(Schema.String),
      tools: Schema.optional(Schema.String),
      constraints: Schema.optional(Schema.String),
      files: Schema.optional(Schema.Array(Schema.String)),
      notes: Schema.optional(Schema.String),
    }),
  ),
  report: Schema.optional(Schema.String),
  reportFromWorker: Schema.optional(Herdr.Worker),
  resolutions: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  verdict: Schema.optional(HerdrWorkflow.Verdict),
  findings: Schema.optional(Schema.Array(Schema.String)),
  commit: Schema.optional(Schema.Boolean),
  startNext: Schema.optional(Schema.Boolean),
  noteID: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
  deleteNote: Schema.optional(Schema.Boolean),
})

export type WorkflowDeps = {
  readonly flags: Flag.Interface
  readonly sessions: Session.Interface
  readonly kv: KV.Interface
  readonly permission: Permission.Interface
  readonly processes: AppProcess.Interface
  readonly global: Global.Interface
}

function resolveVoter(
  member: Herdr.Membership,
  profile: Herdr.Profile,
  requested: Herdr.Worker | undefined,
): { ok: true; worker: Herdr.Worker } | { ok: false; message: string } {
  if (member.worker) {
    if (requested && requested !== member.worker)
      return { ok: false, message: "Workers can only record agreements or objections as themselves" }
    if (!profile.workers.some((item) => item.id === member.worker))
      return { ok: false, message: "Specify a valid active worker ID" }
    return { ok: true, worker: member.worker }
  }
  if (!requested) return { ok: false, message: "Specify a valid active worker ID" }
  const persona = profile.workers.find((item) => item.id === requested)
  if (!persona) return { ok: false, message: "Specify a valid active worker ID" }
  if (persona.engine === "opencode")
    return {
      ok: false,
      message: `OpenCode worker "${persona.id}" must record its own agree/object using herdr_workflow from its worker session`,
    }
  return { ok: true, worker: persona.id }
}

function advanceBatchOnClose(
  closedState: HerdrWorkflow.State,
  startNext: boolean | undefined,
): {
  readonly state: HerdrWorkflow.State
  readonly next?: ReturnType<typeof HerdrWorkflowEngine.nextBatchPackage>
  readonly started?: HerdrWorkflow.PackageID
} {
  const batch = closedState.batch
  if (!batch) return { state: closedState }
  const next = HerdrWorkflowEngine.nextBatchPackage(closedState)
  if (next.kind === "completed")
    return { state: { ...closedState, batch: { ...batch, status: "completed" } }, next }
  if (next.kind === "blocked")
    return {
      state: { ...closedState, batch: { ...batch, status: "blocked", pauseReason: next.reason } },
      next,
    }
  if (next.kind === "ready" && startNext) {
    const auto = HerdrWorkflowEngine.startPackage(closedState, next.packageID)
    if (auto.ok) return { state: auto.state, next, started: next.packageID }
  }
  return { state: closedState, next }
}

const resolveReportText = (
  deps: WorkflowDeps,
  coordinator: Session.Info,
  team: Herdr.Membership,
  profile: Herdr.Profile,
  state: HerdrWorkflow.State,
  input: { readonly action: string; readonly report?: string; readonly reportFromWorker?: Herdr.Worker },
) =>
  Effect.gen(function* () {
    if (input.report?.trim()) return input.report.trim()
    if (!input.reportFromWorker)
      return yield* new ToolFailure({ message: `report or reportFromWorker is required for ${input.action}` })
    const persona = profile.workers.find((item) => item.id === input.reportFromWorker)
    if (!persona)
      return yield* new ToolFailure({ message: "Specify a valid active worker ID for reportFromWorker" })
    if (HerdrSession.hasSession(persona)) {
      const childID = HerdrSession.workerID(coordinator.id, persona.id, team.activation, state.workerEpoch)
      const messages = yield* deps.sessions
        .context(childID)
        .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.succeed([])))
      const last = HerdrSession.lastReport(messages)
      const text = SubagentCompletion.text(last).trim()
      if (!last || text === SubagentCompletion.NO_TEXT || !text)
        return yield* new ToolFailure({ message: `No assistant report found in worker "${persona.id}" session` })
      return text
    }
    const stored = yield* HerdrWorkflowEngine.loadWorkerOutput(deps.kv, coordinator.id, state.workerEpoch, persona.id)
    if (!stored?.trim())
      return yield* new ToolFailure({
        message: `No recorded output found for CLI worker "${persona.id}" in the current package epoch`,
      })
    return stored.trim()
  })

export const makeExecute = (deps: WorkflowDeps) => (input: typeof workflowInput.Type, context: Tool.Context) =>
  Effect.gen(function* () {
    const caller = yield* deps.sessions.get(context.sessionID)
    if (caller.agent === conversationAgent)
      return yield* new ToolFailure({ message: "Herdr is disabled in Conversation mode" })
    const member = HerdrSession.membership(caller)
    if (!deps.flags.current().herdr.enabled || !member)
      return yield* new ToolFailure({ message: "Herdr is not enabled for this session" })
    const coordinator = member.worker && caller.parentID ? yield* deps.sessions.get(caller.parentID) : caller
    const team = HerdrSession.membership(coordinator)
    if (!team || team.worker) return yield* new ToolFailure({ message: "The Herdr team is unavailable" })
    const profile = HerdrSession.profile(team)
    const requiredPeers = profile.workers.map((worker) => worker.id)

    return yield* HerdrWorkflowEngine.withCoordinatorLock(
      coordinator.id,
      Effect.gen(function* () {
        const current = yield* HerdrWorkflowEngine.load(deps.kv, coordinator.id)

        if (input.action === "status") {
          const notes = (current?.notes ?? []).map((note) => ({
            id: note.id,
            title: note.title,
            updatedAt: note.updatedAt,
          }))
          if (!current || !HerdrWorkflowEngine.hasPlan(current))
            return { output: JSON.stringify({ status: "no_plan", hasPlan: false, requiredPeers, notes }) }
          const requestedIDs = [
            ...new Set([...(input.packageID ? [input.packageID] : []), ...(input.packageIDs ?? [])]),
          ]
          return {
            output: JSON.stringify({
              hasPlan: HerdrWorkflowEngine.hasPlan(current),
              notes,
              fingerprint: current.fingerprint,
              approved: Boolean(current.approved),
              lockError: HerdrWorkflowEngine.verifyLock(current),
              missingAgreements: HerdrWorkflowEngine.missingAgreements(current, requiredPeers),
              objections: HerdrWorkflowEngine.currentObjections(current),
              active: current.active,
              batch: current.batch,
              packages: current.packages.map((pkg) => ({
                id: pkg.id,
                title: pkg.title,
                status: pkg.status,
                retries: pkg.retries,
                dependsOn: pkg.dependsOn,
              })),
              ...(requestedIDs.length > 0
                ? { selectedPackages: current.packages.filter((pkg) => requestedIDs.includes(pkg.id)) }
                : {}),
            }),
          }
        }

        if (input.action === "export_plan") {
          if (!current || !HerdrWorkflowEngine.hasPlan(current))
            return yield* new ToolFailure({ message: "No plan has been submitted yet." })
          return { output: HerdrWorkflowEngine.renderPlanMarkdown(current) }
        }

        if (input.action === "agree") {
          if (!current || !HerdrWorkflowEngine.hasPlan(current))
            return yield* new ToolFailure({ message: "No plan has been submitted yet." })
          const voter = resolveVoter(member, profile, input.worker)
          if (!voter.ok) return yield* new ToolFailure({ message: voter.message })
          const next = HerdrWorkflowEngine.recordAgreement(current, voter.worker)
          yield* HerdrWorkflowEngine.save(deps.kv, coordinator.id, next)
          return {
            output: JSON.stringify({
              status: "agreed",
              worker: voter.worker,
              fingerprint: next.fingerprint,
              missingAgreements: HerdrWorkflowEngine.missingAgreements(next, requiredPeers),
            }),
          }
        }

        if (input.action === "object") {
          if (!current || !HerdrWorkflowEngine.hasPlan(current))
            return yield* new ToolFailure({ message: "No plan has been submitted yet." })
          if (!input.reason?.trim()) return yield* new ToolFailure({ message: "reason is required for object" })
          const voter = resolveVoter(member, profile, input.worker)
          if (!voter.ok) return yield* new ToolFailure({ message: voter.message })
          const next = HerdrWorkflowEngine.recordObjection(current, voter.worker, input.reason.trim())
          yield* HerdrWorkflowEngine.save(deps.kv, coordinator.id, next)
          return {
            output: JSON.stringify({
              status: "objection_recorded",
              worker: voter.worker,
              fingerprint: next.fingerprint,
              objections: HerdrWorkflowEngine.currentObjections(next),
            }),
          }
        }

        if (member.worker)
          return yield* new ToolFailure({ message: `Only the coordinator may run ${input.action}` })

        if (input.action === "submit_plan") {
          const hasFull = input.packages !== undefined
          const hasPartial = input.upsertPackages !== undefined || input.removePackageIDs !== undefined
          if (hasFull && hasPartial)
            return yield* new ToolFailure({
              message: "Pass either packages (full plan) or upsertPackages/removePackageIDs (partial update), not both",
            })
          if (!hasFull && !hasPartial)
            return yield* new ToolFailure({ message: "packages or upsertPackages is required for submit_plan" })
          const res = input.packages
            ? HerdrWorkflowEngine.submitPlan(current, input.packages)
            : HerdrWorkflowEngine.upsertPlan(current, {
                upsertPackages: input.upsertPackages,
                removePackageIDs: input.removePackageIDs,
              })
          if (!res.ok) return yield* new ToolFailure({ message: res.error })
          yield* HerdrWorkflowEngine.save(deps.kv, coordinator.id, res.state)
          return {
            output: JSON.stringify({
              status: "submitted",
              fingerprint: res.state.fingerprint,
              changedPackages: res.changedPackages,
              missingAgreements: HerdrWorkflowEngine.missingAgreements(res.state, requiredPeers),
            }),
          }
        }

        if (input.action === "save_note") {
          if (input.deleteNote) {
            if (!input.noteID?.trim()) return yield* new ToolFailure({ message: "noteID is required to delete a note" })
            const res = HerdrWorkflowEngine.deleteNote(current, input.noteID)
            if (!res.ok) return yield* new ToolFailure({ message: res.error })
            yield* HerdrWorkflowEngine.save(deps.kv, coordinator.id, res.state)
            return { output: JSON.stringify({ status: "note_deleted", noteID: input.noteID.trim() }) }
          }
          const res = HerdrWorkflowEngine.saveNote(current, {
            id: input.noteID,
            title: input.title ?? "",
            content: input.content ?? "",
          })
          if (!res.ok) return yield* new ToolFailure({ message: res.error })
          yield* HerdrWorkflowEngine.save(deps.kv, coordinator.id, res.state)
          return {
            output: JSON.stringify({
              status: "note_saved",
              note: { id: res.note.id, title: res.note.title, updatedAt: res.note.updatedAt },
              hasPlan: HerdrWorkflowEngine.hasPlan(res.state),
            }),
          }
        }

        // A notes-only state is not a plan: every remaining action needs submitted packages.
        if (!current || !HerdrWorkflowEngine.hasPlan(current))
          return yield* new ToolFailure({ message: "No plan has been submitted yet." })

        if (input.action === "approve_plan") {
          const res = HerdrWorkflowEngine.approvePlan(current, requiredPeers)
          if (!res.ok) return yield* new ToolFailure({ message: res.error })
          // User must explicitly approve the plan; no agent can approve in the user's name.
          yield* deps.permission.assert({
            action: "herdr_approve_plan",
            resources: [current.fingerprint.slice(0, 12)],
            save: [],
            ...Permission.invocation(context),
          })
          yield* HerdrWorkflowEngine.save(deps.kv, coordinator.id, res.state)
          return {
            output: JSON.stringify({
              status: "approved_and_locked",
              fingerprint: res.state.fingerprint,
              objections: res.objections,
            }),
          }
        }

        if (input.action === "amend") {
          if (!input.packageID || !input.patch)
            return yield* new ToolFailure({ message: "packageID and patch are required for amend" })
          const res = HerdrWorkflowEngine.amendPackage(current, input.packageID, input.patch)
          if (!res.ok) return yield* new ToolFailure({ message: res.error })
          yield* deps.permission.assert({
            action: "herdr_amend_plan",
            resources: [input.packageID],
            save: [],
            ...Permission.invocation(context),
          })
          yield* HerdrWorkflowEngine.save(deps.kv, coordinator.id, res.state)
          return { output: JSON.stringify({ status: "amended", fingerprint: res.state.fingerprint }) }
        }

        if (input.action === "start_package") {
          if (!input.packageID) return yield* new ToolFailure({ message: "packageID is required for start_package" })
          const res = HerdrWorkflowEngine.startPackage(current, input.packageID)
          if (!res.ok) return yield* new ToolFailure({ message: res.error })
          yield* HerdrWorkflowEngine.save(deps.kv, coordinator.id, res.state)
          return { output: JSON.stringify({ status: "started", packageID: input.packageID }) }
        }

        if (input.action === "submit_report") {
          const reportText = yield* resolveReportText(deps, coordinator, team, profile, current, input)
          const activeID = current.active?.packageID
          const pkg = current.packages.find((item) => item.id === activeID)
          const normalizedCmd = HerdrWorkflowEngine.normalizeAcceptanceCommand(pkg?.acceptanceCommand)
          const precheck =
            pkg && normalizedCmd !== "-"
              ? yield* HerdrWorkflowEngine.runAcceptance(
                  pkg.acceptanceCommand,
                  coordinator.location.directory,
                  deps.processes,
                )
              : undefined
          if (precheck?.status === "failed") {
            return {
              output: JSON.stringify({
                status: "acceptance_failed",
                packageID: pkg?.id,
                message:
                  "Acceptance command failed before review. Fix the failure with the implementer before invoking the reviewer.",
                check: precheck,
              }),
            }
          }
          const snapshot =
            precheck?.sourceHash ??
            (yield* HerdrWorkflowEngine.sourceSnapshot(coordinator.location.directory, deps.processes))
          const res = HerdrWorkflowEngine.submitExecutorReport(
            current,
            reportText,
            input.resolutions ?? {},
            snapshot,
            precheck,
          )
          if (!res.ok) return yield* new ToolFailure({ message: res.error })
          yield* HerdrWorkflowEngine.save(deps.kv, coordinator.id, res.state)
          return {
            output: JSON.stringify({
              status: "in_review",
              packageID: res.state.active?.packageID,
              sourceHash: snapshot,
            }),
          }
        }

        if (input.action === "submit_review") {
          if (!input.verdict) return yield* new ToolFailure({ message: "verdict is required for submit_review" })
          const reportText = yield* resolveReportText(deps, coordinator, team, profile, current, input)
          const activeID = current.active?.packageID
          const pkg = current.packages.find((item) => item.id === activeID)
          if (!pkg) return yield* new ToolFailure({ message: "No active work package in review." })
          const postHash = yield* HerdrWorkflowEngine.sourceSnapshot(coordinator.location.directory, deps.processes)
          const normalizedCmd = HerdrWorkflowEngine.normalizeAcceptanceCommand(pkg.acceptanceCommand)
          const precheck = current.active?.preReviewCheck
          const check =
            precheck &&
            precheck.status === "passed" &&
            current.active?.preReviewSourceHash === postHash &&
            precheck.sourceHash === postHash &&
            precheck.command === normalizedCmd
              ? precheck
              : normalizedCmd === "-"
                ? {
                    command: "-" as const,
                    status: "manual" as const,
                    output: "",
                    sourceHash: postHash,
                    at: Date.now(),
                  }
                : yield* HerdrWorkflowEngine.runAcceptance(
                    pkg.acceptanceCommand,
                    coordinator.location.directory,
                    deps.processes,
                  )
          const res = HerdrWorkflowEngine.submitReview(current, {
            verdict: input.verdict,
            report: reportText,
            findings: input.findings,
            postReviewSourceHash: postHash,
            check,
          })
          if (!res.ok) return yield* new ToolFailure({ message: res.error })
          yield* HerdrWorkflowEngine.save(deps.kv, coordinator.id, res.state)
          return {
            output: JSON.stringify({
              status: res.effectiveVerdict === "PASS" ? "sealed" : "rework",
              verdict: res.effectiveVerdict,
              overriddenByAcceptance: res.overridden,
              check,
              findings: res.state.active?.findings ?? [],
              seal: res.state.active?.seal,
            }),
          }
        }

        if (input.action === "close_package") {
          const currentHash = yield* HerdrWorkflowEngine.sourceSnapshot(coordinator.location.directory, deps.processes)
          const closedID = current.active?.packageID
          const closedPkg = current.packages.find((item) => item.id === closedID)
          const res = HerdrWorkflowEngine.closePackage(current, currentHash)
          if (!res.ok) return yield* new ToolFailure({ message: res.error })
          const gitResult =
            input.commit && closedPkg
              ? yield* deps.permission
                  .assert({
                    action: "herdr_git_commit",
                    resources: closedPkg.files,
                    save: [],
                    ...Permission.invocation(context),
                  })
                  .pipe(
                    Effect.andThen(
                      HerdrGit.commitPackage({
                        directory: coordinator.location.directory,
                        pkg: closedPkg,
                        branchName: `herdr-${coordinator.id.slice(-8)}`,
                        processes: deps.processes,
                      }).pipe(Effect.mapError((error) => new ToolFailure({ message: error.message }))),
                    ),
                  )
              : undefined
          const advanced = advanceBatchOnClose(res.state, input.startNext)
          yield* HerdrWorkflowEngine.save(deps.kv, coordinator.id, advanced.state)
          const daemon = HerdrDaemon.make(HerdrDaemon.profilePath(deps.global), deps.global, deps.processes)
          if (daemon) {
            const retired = yield* daemon.cleanupSession(coordinator.id)
            if (retired.length > 0) {
              const { HerdrCli } = yield* Effect.promise(() => import("./herdr-cli.js"))
              HerdrCli.releaseTerminals(retired)
            }
          }
          return {
            output: JSON.stringify({
              status: "done",
              closed: closedID,
              git: gitResult,
              ...(advanced.next && { next: advanced.next }),
              ...(advanced.started && { started: advanced.started }),
            }),
          }
        }

        if (input.action === "batch_start") {
          const res = HerdrWorkflowEngine.startBatch(current, input.packageIDs, input.commit ?? true)
          if (!res.ok) return yield* new ToolFailure({ message: res.error })
          const next = HerdrWorkflowEngine.nextBatchPackage(res.state)
          const auto =
            next.kind === "ready" && input.startNext
              ? HerdrWorkflowEngine.startPackage(res.state, next.packageID)
              : undefined
          const finalState = auto?.ok ? auto.state : res.state
          const started = auto?.ok && next.kind === "ready" ? next.packageID : undefined
          yield* HerdrWorkflowEngine.save(deps.kv, coordinator.id, finalState)
          return {
            output: JSON.stringify({
              status: "batch_started",
              batch: finalState.batch,
              next,
              ...(started && { started }),
            }),
          }
        }

        if (input.action === "batch_next") {
          const next = HerdrWorkflowEngine.nextBatchPackage(current)
          if (next.kind === "completed" && current.batch) {
            yield* HerdrWorkflowEngine.save(deps.kv, coordinator.id, {
              ...current,
              batch: { ...current.batch, status: "completed" },
            })
          }
          if (next.kind === "blocked" && current.batch) {
            yield* HerdrWorkflowEngine.save(deps.kv, coordinator.id, {
              ...current,
              batch: { ...current.batch, status: "blocked", pauseReason: next.reason },
            })
          }
          return { output: JSON.stringify(next) }
        }

        if (input.action === "auto_replan") {
          if (!input.packageID || !input.reason?.trim())
            return yield* new ToolFailure({ message: "packageID and reason are required for auto_replan" })
          const res = HerdrWorkflowEngine.recordAutoReplan(current, input.packageID, input.reason.trim())
          if (!res.ok) return yield* new ToolFailure({ message: res.error })
          yield* HerdrWorkflowEngine.save(deps.kv, coordinator.id, res.state)
          return { output: JSON.stringify({ status: "replan_allowed", signature: res.signature }) }
        }

        if (input.action === "stage_check") {
          if (!input.stage?.trim())
            return yield* new ToolFailure({ message: "stage (e.g. 1.1) is required for stage_check" })
          const check = yield* HerdrWorkflowEngine.runAcceptance(
            input.command,
            coordinator.location.directory,
            deps.processes,
          )
          const res = HerdrWorkflowEngine.recordStageCheck(current, input.stage.trim(), check)
          if (!res.ok) return yield* new ToolFailure({ message: res.error })
          yield* HerdrWorkflowEngine.save(deps.kv, coordinator.id, res.state)
          return { output: JSON.stringify({ status: check.status, stage: input.stage.trim(), check }) }
        }

        return yield* new ToolFailure({ message: `Unknown action: ${input.action}` })
      }),
    )
  }).pipe(Effect.mapError(toolFailure("Herdr workflow gate refused")))
