export * as HerdrTool from "./herdr.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Agent } from "@opencode/schema/agent"
import { Herdr } from "@opencode/schema/herdr"
import { HerdrWorkflow } from "@opencode/schema/herdr-workflow"
import { SessionMessage } from "@opencode/schema/session-message"
import { AppProcess } from "@opencode/util/process"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Effect, Option, Schema } from "effect"
import { Environment } from "../../environment/index.js"
import { Flag } from "../../flag.js"
import { HerdrGit } from "../../herdr/git.js"
import { HerdrWorkflowEngine } from "../../herdr/workflow.js"
import { HerdrInstructions } from "../../instructions/herdr.js"
import { Job } from "../../job.js"
import { KV } from "../../kv.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { HerdrSession } from "../../session/herdr.js"
import { SubagentJob } from "../../session/subagent-job.js"
import { toolFailure } from "../runtime.js"

export const name = HerdrSession.tool
const workerAgent = Agent.ID.make("general")
const maxPeerMessages = 6
const peerCounts = new Map<string, number>()
const address = Schema.Union([Schema.Literal("coordinator"), Herdr.Worker])
const messageText = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(8000))
const inputSchema = Schema.Struct({ to: address, message: messageText })
const decodePeer = Schema.decodeUnknownOption(Schema.fromJsonString(inputSchema))
const peerPrefix = "\nHERDR_PEER "
const planningInput = Schema.Struct({ blocker: messageText })
const workflowInput = Schema.Struct({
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
  ]),
  packages: Schema.optional(Schema.Array(HerdrWorkflow.WorkPackage)),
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
  resolutions: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  verdict: Schema.optional(HerdrWorkflow.Verdict),
  findings: Schema.optional(Schema.Array(Schema.String)),
  commit: Schema.optional(Schema.Boolean),
  startNext: Schema.optional(Schema.Boolean),
})

export const Plugin = {
  id: "opencode.tool.herdr",
  effect: Effect.fn("HerdrTool.Plugin")(function* (ctx: Context) {
    const flags = yield* Flag.Service
    const sessions = yield* Session.Service
    const jobs = yield* Job.Service
    const kv = yield* KV.Service
    const subagents = yield* SubagentJob.Service
    const permission = yield* Permission.Service
    const environment = yield* Environment.Service
    const processes = yield* AppProcess.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const planning = (sessionID: Session.ID) =>
      jobs.runningBackground.pipe(
        Effect.map((running) =>
          running.find(
            (item) =>
              item.kind === "subagent" &&
              item.parentSessionID === sessionID &&
              item.agent === HerdrSession.planningAgent,
          ),
        ),
      )

    yield* ctx.tool
      .transform((editor) => {
        if (!flags.current().herdr.enabled) return
        editor.add({
          name,
          description:
            "Address a task, clarification or question to a member of your active Herdr team by their worker ID, or coordinator. Native workers report asynchronously. A subscription CLI worker replies in the tool result.",
          input: inputSchema,
          output: Schema.String,
          options: { codemode: false },
          execute: (input, context) =>
            Effect.gen(function* () {
              const caller = yield* sessions.get(context.sessionID)
              const member = HerdrSession.membership(caller)
              if (!member || !flags.current().herdr.enabled)
                return yield* new ToolFailure({
                  message: "Herdr is not enabled for this session",
                })
              const sender = member.worker ?? "coordinator"
              const coordinator = member.worker && caller.parentID ? yield* sessions.get(caller.parentID) : caller
              const team = HerdrSession.membership(coordinator)
              if (
                !team ||
                team.worker ||
                team.mode !== member.mode ||
                team.activation !== member.activation ||
                coordinator.projectID !== caller.projectID
              )
                return yield* new ToolFailure({
                  message: "The Herdr team is unavailable",
                })
              if (HerdrSession.behavior(team) === "programming" && (yield* planning(coordinator.id)))
                return yield* new ToolFailure({ message: "Planning is reviewing the blocker. Wait for the decision." })
              const profile = HerdrSession.profile(team)
              const mode = HerdrSession.behavior(team)
              const label = JSON.stringify(HerdrSession.label(team))

              const deliver = Effect.fnUntraced(function* (
                from: string,
                target: typeof inputSchema.Type,
                allowPeer: boolean,
              ): Effect.fn.Return<string, unknown> {
                if (from === target.to)
                  return yield* new ToolFailure({
                    message: "Choose another team member",
                  })
                const persona = profile.workers.find((worker) => worker.id === target.to)
                if (target.to !== "coordinator" && !persona)
                  return yield* new ToolFailure({
                    message: `The worker ${target.to} is not part of the active Herdr persona ${label}`,
                  })

                if (from === "coordinator") {
                  peerCounts.set(coordinator.id, 0)
                }
                if (from !== "coordinator" && target.to !== "coordinator") {
                  const used = (peerCounts.get(coordinator.id) ?? 0) + 1
                  if (used > maxPeerMessages)
                    return yield* new ToolFailure({
                      message: `Peer-to-peer message limit (${maxPeerMessages}) reached for this turn. Report your current result or blocker to coordinator instead.`,
                    })
                  peerCounts.set(coordinator.id, used)
                }

                yield* permission.assert({
                  action: name,
                  resources: [target.to],
                  save: [target.to],
                  ...Permission.invocation(context),
                })

                const message = {
                  text: `<herdr-message from="${from}" to="${target.to}">\n${target.message}\n</herdr-message>`,
                  description: `Herdr message from ${from}`,
                  metadata: {
                    herdr: { from, to: target.to, sessionID: caller.id },
                  },
                }
                if (!persona) {
                  yield* sessions.synthetic({
                    ...message,
                    sessionID: coordinator.id,
                  })
                  return "Message delivered to the coordinator inbox."
                }

                if (persona.engine !== "opencode") {
                  if (!environment.local)
                    return yield* new ToolFailure({
                      message: "Subscription CLI workers require a local server workspace",
                    })
                  const cli = team.settings.catalog?.find((item) => item.id === Herdr.cliID(persona))
                  if ((team.settings.catalog || persona.engine === "custom") && !cli)
                    return yield* new ToolFailure({
                      message: "This worker's CLI tool is missing from the Herdr catalog",
                    })
                  const { HerdrCli } = yield* Effect.promise(() => import("./herdr-cli.js"))
                  if (persona.engine !== "custom" && HerdrCli.supportsHc(persona, global, processes)) {
                    const builtin = { ...persona, engine: persona.engine }
                    const terminalName = HerdrSession.terminalName(coordinator.id, persona.id, team.activation)
                    const cliTeammates = profile.workers.flatMap((worker) =>
                      worker.id !== persona.id && worker.engine !== "opencode" && worker.engine !== "custom"
                        ? [
                            {
                              worker: { ...worker, engine: worker.engine },
                              terminalName: HerdrSession.terminalName(coordinator.id, worker.id, team.activation),
                            },
                          ]
                        : [],
                    )
                    const peerLine =
                      cliTeammates.length > 0
                        ? `Your hc terminal is ${JSON.stringify(terminalName)}. Active CLI teammates on hc: ${cliTeammates.map((peer) => `${peer.worker.id} (${JSON.stringify(peer.terminalName)})`).join(", ")}. You can communicate directly with teammates using \`hc send --wait <terminal-name> "<message>"\` and \`hc read <terminal-name>\` (never sleep or poll). Limit peer messages to at most 2 concise exchanges; do not loop back and forth.`
                        : `Your hc terminal is ${JSON.stringify(terminalName)}.`
                    const initialPrompt = [
                      `You are worker ${persona.id}${persona.name ? ` (${JSON.stringify(persona.name)})` : ""} for the active Herdr persona ${label}. Work on this assignment only.`,
                      mode === "planning" &&
                        "Analyze and review plans. Leave implementation to a separate Programming session.",
                      mode === "programming" &&
                        "If implementation is blocked by a design or requirement decision, report the blocker, attempted work and exact question to the coordinator, then stop.",
                      "Return a concise result with any blockers. If the user's decision is needed, return the exact question and stop.",
                      peerLine,
                      yield* HerdrInstructions.persona(persona, { fs, data: global.data }),
                      message.text,
                    ]
                      .filter(Boolean)
                      .join("\n\n")
                    const answer = yield* HerdrCli.runHc({
                      worker: builtin,
                      terminalName,
                      sessionID: coordinator.id,
                      activation: team.activation,
                      mode,
                      directory: coordinator.location.directory,
                      initialPrompt,
                      followupPrompt: message.text,
                      teammates: team.consultation ? undefined : cliTeammates,
                      global,
                      processes,
                      cancel: context.cancel,
                    })
                    return `Herdr ${persona.id} (${persona.engine} via hc:${terminalName}):\n${answer}`
                  }
                  const teammates = profile.workers
                    .filter((worker) => worker.id !== persona.id)
                    .map((worker) => worker.id)
                  const prompt = [
                    `You are worker ${persona.id}${persona.name ? ` (${JSON.stringify(persona.name)})` : ""} for the active Herdr persona ${label}. Work on this assignment only.`,
                    mode === "planning" &&
                      "Analyze and review plans. Leave implementation to a separate Programming session.",
                    mode === "programming" &&
                      "If implementation is blocked by a design or requirement decision, report the blocker, attempted work and exact question to the coordinator, then stop.",
                    "Return a concise result with any blockers. If the user's decision is needed, return the exact question and stop.",
                    allowPeer &&
                      teammates.length > 0 &&
                      `To send a clarification directly to one teammate (${teammates.join(", ")}), put HERDR_PEER followed by one JSON object with keys to and message on its own final line. Use this only if the assignment needs a peer's input.`,
                    yield* HerdrInstructions.persona(persona, { fs, data: global.data }),
                    message.text,
                  ]
                    .filter(Boolean)
                    .join("\n\n")
                  const run = HerdrCli.run({
                    worker: { ...persona, engine: persona.engine },
                    cli,
                    mode,
                    directory: coordinator.location.directory,
                    prompt,
                    processes,
                  })
                  const answer = yield* context.cancel
                    ? Effect.raceFirst(
                        run,
                        context.cancel.pipe(
                          Effect.andThen(
                            Effect.fail(
                              new ToolFailure({
                                message: "Herdr worker was stopped",
                              }),
                            ),
                          ),
                        ),
                      )
                    : run
                  const peerIndex = allowPeer ? answer.lastIndexOf(peerPrefix) : -1
                  const peer =
                    peerIndex < 0
                      ? undefined
                      : Option.getOrUndefined(decodePeer(answer.slice(peerIndex + peerPrefix.length)))
                  if (!peer || peer.to === "coordinator") return `Herdr ${persona.id} (${persona.engine}):\n${answer}`
                  const delivery = yield* deliver(persona.id, peer, false).pipe(
                    Effect.mapError(toolFailure("Unable to deliver peer message")),
                    Effect.catch((error) => Effect.succeed(error.message)),
                  )
                  return `Herdr ${persona.id} (${persona.engine}):\n${answer.slice(0, peerIndex)}\n\nHerdr peer delivery to ${peer.to}:\n${delivery}`
                }

                const worker = persona.id
                const workflowEpoch = (yield* HerdrWorkflowEngine.load(kv, coordinator.id))?.workerEpoch
                const id = HerdrSession.workerID(coordinator.id, worker, team.activation, workflowEpoch)
                const existing = yield* sessions
                  .get(id)
                  .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.succeed(undefined)))
                if (!existing && from !== "coordinator")
                  return yield* new ToolFailure({
                    message: `The ${worker} has not started. Ask the coordinator to assign them a task.`,
                  })
                if (
                  existing &&
                  (existing.parentID !== coordinator.id || HerdrSession.membership(existing)?.worker !== worker)
                )
                  return yield* new ToolFailure({
                    message: `The ${worker} session is unavailable`,
                  })
                if (!existing)
                  yield* sessions.create({
                    id,
                    parentID: coordinator.id,
                    title: `Herdr ${persona.name?.trim() || worker}`,
                    agent: workerAgent,
                    model: persona.model ?? coordinator.model,
                    ...(team.consultation && { permissions: coordinator.permissions }),
                    metadata: {
                      ...coordinator.metadata,
                      herdr: { ...team, worker, ...(workflowEpoch ? { epoch: workflowEpoch } : {}) },
                    },
                  })
                if (from !== "coordinator") {
                  yield* sessions.synthetic({ ...message, sessionID: id })
                  return `Message delivered to the ${worker} inbox (${id}).`
                }
                const running =
                  existing && ((yield* sessions.active).has(id) || (yield* jobs.get(id))?.status === "running")
                yield* sessions.synthetic({
                  ...message,
                  sessionID: id,
                  resume: !!running,
                })
                yield* subagents.start({
                  kind: "subagent",
                  parentSessionID: coordinator.id,
                  childSessionID: id,
                  agent: worker,
                  description: `Herdr ${persona.name?.trim() || worker}`,
                })
                return `Message delivered to the ${worker} inbox (${id}).`
              })

              return { output: yield* deliver(sender, input, true) }
            }).pipe(Effect.mapError(toolFailure("Unable to deliver Herdr message"))),
        })
        editor.add({
          name: HerdrSession.planTool,
          description:
            "Pause Programming and request a read-only Planning consultation. Give the exact blocker, relevant paths and the decision needed. The report automatically returns to this conversation.",
          input: planningInput,
          output: Schema.String,
          options: { permission: name, codemode: false },
          execute: (input, context) =>
            Effect.gen(function* () {
              const coordinator = yield* sessions.get(context.sessionID)
              const member = HerdrSession.membership(coordinator)
              if (!flags.current().herdr.enabled || !member || !HerdrSession.canRequestPlanning(member))
                return yield* new ToolFailure({ message: "Planning consultations are for Programming coordinators" })
              const model = member.settings.coordinator ?? coordinator.model
              if (!model) return yield* new ToolFailure({ message: "Select the shared Herdr coordinator model first" })

              const waiting = "Planning is reviewing the blocker. Programming resumes when its report arrives."
              if (yield* planning(coordinator.id)) return { output: waiting }

              yield* permission.assert({
                action: name,
                resources: ["planning"],
                save: ["planning"],
                ...Permission.invocation(context),
              })
              const childID = HerdrSession.planningID(coordinator.id)
              const previous = yield* sessions
                .get(childID)
                .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.succeed(undefined)))
              if (previous && (previous.parentID !== coordinator.id || !HerdrSession.membership(previous)?.consultation))
                return yield* new ToolFailure({ message: "The Herdr planning session is unavailable" })

              const profile = member.planning?.profile ?? Herdr.profile(undefined, "planning")
              const catalog = member.planning?.catalog
              // Arbitrary CLI adapters have no enforced planning mode. Built-in CLI workers use their read-only modes.
              const planningProfile = { ...profile, workers: profile.workers.filter((worker) => worker.engine !== "custom") }
              const description = "Herdr planning consultation"
              const promptID = SessionMessage.ID.make(`msg_herdr_${context.messageID.replace(/^msg_/, "")}`)
              yield* Effect.gen(function* () {
                if (!previous)
                  yield* sessions.create({
                    id: childID,
                    parentID: coordinator.id,
                    title: description,
                    agent: workerAgent,
                    model,
                    permissions: coordinator.permissions,
                    metadata: {
                      herdr: {
                        mode: "planning",
                        consultation: context.messageID,
                        settings: { coordinator: model, planning: planningProfile, ...(catalog && { catalog }) },
                      },
                    },
                  })
                yield* context.progress({ sessionID: childID, status: "running" })
                yield* sessions.synthetic({
                  id: promptID,
                  sessionID: childID,
                  text: input.blocker,
                  description,
                  resume: false,
                })
                yield* subagents.start({
                  kind: "subagent",
                  parentSessionID: coordinator.id,
                  childSessionID: childID,
                  agent: HerdrSession.planningAgent,
                  description,
                })
              }).pipe(Effect.uninterruptible)
              return { output: waiting }
            }).pipe(Effect.mapError(toolFailure("Unable to request Herdr planning"))),
        })
        editor.add({
          name: HerdrSession.workflowTool,
          description:
            "Deterministic workflow gate controller for Herdr teams: validates and locks level-4 plans, tracks peer agreements/objections, requires explicit user approval, enforces reviewer read-only snapshot checks, re-runs acceptance commands, and verifies cryptographic evidence seals before closing packages.",
          input: workflowInput,
          output: Schema.String,
          options: { permission: name, codemode: false },
          execute: (input, context) =>
            Effect.gen(function* () {
              const caller = yield* sessions.get(context.sessionID)
              const member = HerdrSession.membership(caller)
              if (!flags.current().herdr.enabled || !member)
                return yield* new ToolFailure({ message: "Herdr is not enabled for this session" })
              const coordinator = member.worker && caller.parentID ? yield* sessions.get(caller.parentID) : caller
              const team = HerdrSession.membership(coordinator)
              if (!team || team.worker)
                return yield* new ToolFailure({ message: "The Herdr team is unavailable" })
              const profile = HerdrSession.profile(team)
              const requiredPeers = profile.workers.map((worker) => worker.id)
              const current = yield* HerdrWorkflowEngine.load(kv, coordinator.id)

              if (input.action === "status") {
                if (!current) return { output: JSON.stringify({ status: "no_plan", requiredPeers }) }
                return {
                  output: JSON.stringify({
                    fingerprint: current.fingerprint,
                    approved: Boolean(current.approved),
                    lockError: HerdrWorkflowEngine.verifyLock(current),
                    missingAgreements: HerdrWorkflowEngine.missingAgreements(current, requiredPeers),
                    objections: HerdrWorkflowEngine.currentObjections(current),
                    active: current.active,
                    packages: current.packages.map((pkg) => ({
                      id: pkg.id,
                      title: pkg.title,
                      status: pkg.status,
                      retries: pkg.retries,
                      dependsOn: pkg.dependsOn,
                    })),
                  }),
                }
              }

              if (input.action === "submit_plan") {
                if (!input.packages) return yield* new ToolFailure({ message: "packages is required for submit_plan" })
                const res = HerdrWorkflowEngine.submitPlan(current, input.packages)
                if (!res.ok) return yield* new ToolFailure({ message: res.error })
                yield* HerdrWorkflowEngine.save(kv, coordinator.id, res.state)
                return {
                  output: JSON.stringify({
                    status: "submitted",
                    fingerprint: res.state.fingerprint,
                    changedPackages: res.changedPackages,
                    missingAgreements: HerdrWorkflowEngine.missingAgreements(res.state, requiredPeers),
                  }),
                }
              }

              if (!current) return yield* new ToolFailure({ message: "No plan has been submitted yet." })

              if (input.action === "agree") {
                const actor = member.worker ?? input.worker
                if (!actor || !requiredPeers.includes(actor))
                  return yield* new ToolFailure({ message: "Specify a valid active worker ID for agree" })
                const next = HerdrWorkflowEngine.recordAgreement(current, actor)
                yield* HerdrWorkflowEngine.save(kv, coordinator.id, next)
                return {
                  output: JSON.stringify({
                    status: "agreed",
                    worker: actor,
                    fingerprint: next.fingerprint,
                    missingAgreements: HerdrWorkflowEngine.missingAgreements(next, requiredPeers),
                  }),
                }
              }

              if (input.action === "object") {
                const actor = member.worker ?? input.worker
                if (!actor || !requiredPeers.includes(actor) || !input.reason?.trim())
                  return yield* new ToolFailure({ message: "Specify a valid active worker ID and reason for object" })
                const next = HerdrWorkflowEngine.recordObjection(current, actor, input.reason.trim())
                yield* HerdrWorkflowEngine.save(kv, coordinator.id, next)
                return {
                  output: JSON.stringify({
                    status: "objection_recorded",
                    worker: actor,
                    fingerprint: next.fingerprint,
                    objections: HerdrWorkflowEngine.currentObjections(next),
                  }),
                }
              }

              if (input.action === "approve_plan") {
                if (member.worker)
                  return yield* new ToolFailure({ message: "Only the coordinator may request plan approval from the user" })
                const res = HerdrWorkflowEngine.approvePlan(current, requiredPeers)
                if (!res.ok) return yield* new ToolFailure({ message: res.error })
                // User must explicitly approve the plan; no agent can approve in the user's name.
                yield* permission.assert({
                  action: "herdr_approve_plan",
                  resources: [current.fingerprint.slice(0, 12)],
                  save: [],
                  ...Permission.invocation(context),
                })
                yield* HerdrWorkflowEngine.save(kv, coordinator.id, res.state)
                return {
                  output: JSON.stringify({
                    status: "approved_and_locked",
                    fingerprint: res.state.fingerprint,
                    objections: res.objections,
                  }),
                }
              }

              if (input.action === "amend") {
                if (member.worker)
                  return yield* new ToolFailure({ message: "Only the coordinator may request a minor amendment" })
                if (!input.packageID || !input.patch)
                  return yield* new ToolFailure({ message: "packageID and patch are required for amend" })
                const res = HerdrWorkflowEngine.amendPackage(current, input.packageID, input.patch)
                if (!res.ok) return yield* new ToolFailure({ message: res.error })
                yield* permission.assert({
                  action: "herdr_amend_plan",
                  resources: [input.packageID],
                  save: [],
                  ...Permission.invocation(context),
                })
                yield* HerdrWorkflowEngine.save(kv, coordinator.id, res.state)
                return { output: JSON.stringify({ status: "amended", fingerprint: res.state.fingerprint }) }
              }

              if (input.action === "start_package") {
                if (!input.packageID) return yield* new ToolFailure({ message: "packageID is required for start_package" })
                const res = HerdrWorkflowEngine.startPackage(current, input.packageID)
                if (!res.ok) return yield* new ToolFailure({ message: res.error })
                yield* HerdrWorkflowEngine.save(kv, coordinator.id, res.state)
                return { output: JSON.stringify({ status: "started", packageID: input.packageID }) }
              }

              if (input.action === "submit_report") {
                if (!input.report?.trim())
                  return yield* new ToolFailure({ message: "report is required for submit_report" })
                const activeID = current.active?.packageID
                const pkg = current.packages.find((item) => item.id === activeID)
                if (pkg?.acceptanceCommand && pkg.acceptanceCommand.trim() !== "-") {
                  const precheck = yield* HerdrWorkflowEngine.runAcceptance(
                    pkg.acceptanceCommand,
                    coordinator.location.directory,
                    processes,
                  )
                  if (precheck.status === "failed") {
                    return {
                      output: JSON.stringify({
                        status: "acceptance_failed",
                        packageID: pkg.id,
                        message:
                          "Acceptance command failed before review. Fix the failure with the implementer before invoking the reviewer.",
                        check: precheck,
                      }),
                    }
                  }
                }
                const snapshot = yield* HerdrWorkflowEngine.sourceSnapshot(coordinator.location.directory, processes)
                const res = HerdrWorkflowEngine.submitExecutorReport(
                  current,
                  input.report.trim(),
                  input.resolutions ?? {},
                  snapshot,
                )
                if (!res.ok) return yield* new ToolFailure({ message: res.error })
                yield* HerdrWorkflowEngine.save(kv, coordinator.id, res.state)
                return {
                  output: JSON.stringify({
                    status: "in_review",
                    packageID: res.state.active?.packageID,
                    sourceHash: snapshot,
                  }),
                }
              }

              if (input.action === "submit_review") {
                if (!input.verdict || !input.report?.trim())
                  return yield* new ToolFailure({ message: "verdict and report are required for submit_review" })
                const activeID = current.active?.packageID
                const pkg = current.packages.find((item) => item.id === activeID)
                if (!pkg) return yield* new ToolFailure({ message: "No active work package in review." })
                const postHash = yield* HerdrWorkflowEngine.sourceSnapshot(coordinator.location.directory, processes)
                const check = yield* HerdrWorkflowEngine.runAcceptance(
                  pkg.acceptanceCommand,
                  coordinator.location.directory,
                  processes,
                )
                const res = HerdrWorkflowEngine.submitReview(current, {
                  verdict: input.verdict,
                  report: input.report.trim(),
                  findings: input.findings,
                  postReviewSourceHash: postHash,
                  check,
                })
                if (!res.ok) return yield* new ToolFailure({ message: res.error })
                yield* HerdrWorkflowEngine.save(kv, coordinator.id, res.state)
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
                const currentHash = yield* HerdrWorkflowEngine.sourceSnapshot(coordinator.location.directory, processes)
                const closedID = current.active?.packageID
                const closedPkg = current.packages.find((item) => item.id === closedID)
                const res = HerdrWorkflowEngine.closePackage(current, currentHash)
                if (!res.ok) return yield* new ToolFailure({ message: res.error })
                let gitResult: HerdrGit.CommitResult | undefined
                if (input.commit && closedPkg) {
                  yield* permission.assert({
                    action: "herdr_git_commit",
                    resources: closedPkg.files,
                    save: [],
                    ...Permission.invocation(context),
                  })
                  gitResult = yield* HerdrGit.commitPackage({
                    directory: coordinator.location.directory,
                    pkg: closedPkg,
                    processes,
                  }).pipe(Effect.mapError((error) => new ToolFailure({ message: error.message })))
                }
                let finalState = res.state
                let next: ReturnType<typeof HerdrWorkflowEngine.nextBatchPackage> | undefined
                let started: HerdrWorkflow.PackageID | undefined
                const batch = finalState.batch
                if (batch) {
                  next = HerdrWorkflowEngine.nextBatchPackage(finalState)
                  if (next.kind === "completed") {
                    finalState = { ...finalState, batch: { ...batch, status: "completed" } }
                  }
                  if (next.kind === "blocked") {
                    finalState = {
                      ...finalState,
                      batch: { ...batch, status: "blocked", pauseReason: next.reason },
                    }
                  }
                  if (next.kind === "ready" && input.startNext) {
                    const auto = HerdrWorkflowEngine.startPackage(finalState, next.packageID)
                    if (auto.ok) {
                      finalState = auto.state
                      started = next.packageID
                    }
                  }
                }
                yield* HerdrWorkflowEngine.save(kv, coordinator.id, finalState)
                return {
                  output: JSON.stringify({
                    status: "done",
                    closed: closedID,
                    git: gitResult,
                    ...(next && { next }),
                    ...(started && { started }),
                  }),
                }
              }

              if (input.action === "batch_start") {
                const res = HerdrWorkflowEngine.startBatch(current, input.packageIDs, input.commit ?? true)
                if (!res.ok) return yield* new ToolFailure({ message: res.error })
                let finalState = res.state
                const next = HerdrWorkflowEngine.nextBatchPackage(finalState)
                let started: HerdrWorkflow.PackageID | undefined
                if (next.kind === "ready" && input.startNext) {
                  const auto = HerdrWorkflowEngine.startPackage(finalState, next.packageID)
                  if (auto.ok) {
                    finalState = auto.state
                    started = next.packageID
                  }
                }
                yield* HerdrWorkflowEngine.save(kv, coordinator.id, finalState)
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
                  yield* HerdrWorkflowEngine.save(kv, coordinator.id, {
                    ...current,
                    batch: { ...current.batch, status: "completed" },
                  })
                }
                if (next.kind === "blocked" && current.batch) {
                  yield* HerdrWorkflowEngine.save(kv, coordinator.id, {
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
                yield* HerdrWorkflowEngine.save(kv, coordinator.id, res.state)
                return { output: JSON.stringify({ status: "replan_allowed", signature: res.signature }) }
              }

              if (input.action === "stage_check") {
                if (!input.stage?.trim())
                  return yield* new ToolFailure({ message: "stage (e.g. 1.1) is required for stage_check" })
                const check = yield* HerdrWorkflowEngine.runAcceptance(
                  input.command,
                  coordinator.location.directory,
                  processes,
                )
                const res = HerdrWorkflowEngine.recordStageCheck(current, input.stage.trim(), check)
                if (!res.ok) return yield* new ToolFailure({ message: res.error })
                yield* HerdrWorkflowEngine.save(kv, coordinator.id, res.state)
                return { output: JSON.stringify({ status: check.status, stage: input.stage.trim(), check }) }
              }

              if (input.action === "export_plan") {
                return { output: HerdrWorkflowEngine.renderPlanMarkdown(current) }
              }

              return yield* new ToolFailure({ message: `Unknown action: ${input.action}` })
            }).pipe(Effect.mapError(toolFailure("Herdr workflow gate refused"))),
        })
      })
      .pipe(Effect.orDie)
  }),
}
