export * as HerdrTool from "./herdr.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Agent } from "@opencode/schema/agent"
import { Herdr } from "@opencode/schema/herdr"
import { SessionMessage } from "@opencode/schema/session-message"
import { AppProcess } from "@opencode/util/process"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Effect, Option, Schema } from "effect"
import { Environment } from "../../environment/index.js"
import { Flag } from "../../flag.js"
import { HerdrPeers } from "../../herdr/peers.js"
import { HerdrWorkers } from "../../herdr/workers.js"
import { HerdrWorkflowEngine } from "../../herdr/workflow.js"
import { HerdrInstructions } from "../../instructions/herdr.js"
import { Job } from "../../job.js"
import { KV } from "../../kv.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { HerdrSession } from "../../session/herdr.js"
import { SubagentJob } from "../../session/subagent-job.js"
import { toolFailure } from "../runtime.js"
import { HerdrWorkflowTool } from "./herdr-workflow.js"

export const name = HerdrSession.tool
const workerAgent = Agent.ID.make("general")
const conversationAgent = Agent.ID.make("conversation")
const address = Schema.Union([Schema.Literal("coordinator"), Herdr.Worker])
const messageText = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(8000))
const inputSchema = Schema.Struct({ to: address, message: messageText })
const decodePeer = Schema.decodeUnknownOption(Schema.fromJsonString(inputSchema))
const peerPrefix = "\nHERDR_PEER "
const planningInput = Schema.Struct({ blocker: messageText })

const unavailable = (error: HerdrWorkers.UnavailableError) => new ToolFailure({ message: error.message })

export function releaseSessionState(sessionID: string) {
  HerdrPeers.release(sessionID)
  HerdrWorkflowTool.releaseWorkflowLock(sessionID)
}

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

    const requireLocal = Effect.fnUntraced(function* (team: Herdr.Membership, persona: Herdr.Persona) {
      if (!HerdrSession.isDirect(persona)) return
      if (!environment.local)
        return yield* new HerdrWorkers.UnavailableError({
          message: "Subscription CLI workers require a local server workspace",
        })
      if (team.settings.catalog && !team.settings.catalog.some((item) => item.id === persona.engine))
        return yield* new HerdrWorkers.UnavailableError({
          message: "This worker's CLI tool is missing from the Herdr catalog",
        })
    })

    /** The worker's Session for the current package epoch, created when `create` is set. */
    const openWorker = Effect.fnUntraced(function* (
      coordinator: Session.Info,
      team: Herdr.Membership,
      persona: Herdr.Persona,
      create: boolean,
    ) {
      const worker = persona.id
      const epoch = (yield* HerdrWorkflowEngine.load(kv, coordinator.id))?.workerEpoch
      const id = HerdrSession.workerID(coordinator.id, worker, team.activation, epoch)
      const existing = yield* sessions
        .get(id)
        .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.succeed(undefined)))
      if (existing) {
        if (existing.parentID === coordinator.id && HerdrSession.membership(existing)?.worker === worker) return id
        return yield* new HerdrWorkers.UnavailableError({ message: `The ${worker} session is unavailable` })
      }
      if (!create)
        return yield* new HerdrWorkers.UnavailableError({
          message: `The ${worker} has not started. Ask the coordinator to assign them a task.`,
        })
      // A worker's Session reads the same persona; refuse an over-budget one before first creation.
      yield* HerdrInstructions.persona(persona, { fs, data: global.data }).pipe(
        Effect.catchTag("HerdrInstructions.PersonaBudgetError", (error) =>
          Effect.fail(new HerdrWorkers.UnavailableError({ message: error.message })),
        ),
      )
      yield* sessions
        .create({
          id,
          parentID: coordinator.id,
          title: `Herdr ${persona.name?.trim() || worker}`,
          agent: workerAgent,
          model: persona.model ?? coordinator.model,
          ...(team.consultation && { permissions: coordinator.permissions }),
          metadata: {
            ...coordinator.metadata,
            herdr: { ...team, worker, ...(epoch ? { epoch } : {}) },
          },
        })
        .pipe(Effect.orDie)
      return id
    })

    const isRunning = Effect.fnUntraced(function* (id: Session.ID) {
      return (yield* sessions.active).has(id) || (yield* jobs.get(id))?.status === "running"
    })

    const startWorker = (coordinator: Session.Info, persona: Herdr.Persona, id: Session.ID) =>
      subagents
        .start({
          kind: "subagent",
          parentSessionID: coordinator.id,
          childSessionID: id,
          agent: persona.id,
          description: `Herdr ${persona.name?.trim() || persona.id}`,
        })
        .pipe(Effect.asVoid)

    yield* (yield* HerdrWorkers.Service).bind({
      open: Effect.fnUntraced(function* (coordinator, persona) {
        const team = HerdrSession.membership(coordinator)
        if (!team) return yield* new HerdrWorkers.UnavailableError({ message: "The Herdr team is unavailable" })
        yield* requireLocal(team, persona)
        const id = yield* openWorker(coordinator, team, persona, true)
        return { id, running: yield* isRunning(id) }
      }),
      start: startWorker,
    })

    const workflowExecute = HerdrWorkflowTool.makeExecute({
      flags,
      sessions,
      kv,
      permission,
      processes,
      global,
    })

    yield* ctx.tool
      .transform((editor) => {
        if (!flags.current().herdr.enabled) return
        editor.add({
          name,
          description:
            "Address a task, clarification or question to a member of your active Herdr team by their worker ID, or coordinator. Workers report asynchronously. A worker on a custom CLI replies in the tool result.",
          input: inputSchema,
          output: Schema.String,
          options: { codemode: false },
          execute: (input, context) =>
            Effect.gen(function* () {
              const caller = yield* sessions.get(context.sessionID)
              if (caller.agent === conversationAgent)
                return yield* new ToolFailure({
                  message: "Herdr is disabled in Conversation mode",
                })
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
                if (target.to !== "coordinator" && !persona && HerdrSession.disabledWorkers(team).includes(target.to))
                  return yield* new ToolFailure({
                    message: `The user turned off the worker ${target.to}. Continue with the active team.`,
                  })
                if (target.to !== "coordinator" && !persona)
                  return yield* new ToolFailure({
                    message: `The worker ${target.to} is not part of the active Herdr persona ${label}`,
                  })

                if (from === "coordinator") HerdrPeers.reset(coordinator.id)
                if (from !== "coordinator" && target.to !== "coordinator" && !HerdrPeers.take(coordinator.id))
                  return yield* new ToolFailure({
                    message: `Peer-to-peer message limit (${HerdrPeers.maxMessages}) reached for this turn. Report your current result or blocker to coordinator instead.`,
                  })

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

                const workflowEpoch = (yield* HerdrWorkflowEngine.load(kv, coordinator.id))?.workerEpoch
                const storage = { fs, data: global.data }

                const direct = HerdrSession.isDirect(persona)
                yield* requireLocal(team, persona).pipe(Effect.mapError(unavailable))
                if (persona.engine !== "opencode" && !direct) {
                  const { HerdrCli } = yield* Effect.promise(() => import("./herdr-cli.js"))
                  if (!environment.local)
                    return yield* new ToolFailure({
                      message: "Subscription CLI workers require a local server workspace",
                    })
                  const cli = team.settings.catalog?.find((item) => item.id === Herdr.cliID(persona))
                  if ((team.settings.catalog || persona.engine === "custom") && !cli)
                    return yield* new ToolFailure({
                      message: "This worker's CLI tool is missing from the Herdr catalog",
                    })
                  if (persona.engine !== "custom" && HerdrCli.supportsHc(persona, global, processes)) {
                    const builtin = { ...persona, engine: persona.engine }
                    const terminalName = HerdrSession.terminalName(
                      coordinator.id,
                      persona.id,
                      team.activation,
                      workflowEpoch,
                    )
                    // The revision is computed without disk reads; the persona is read only to prime the terminal.
                    const personaRevision = HerdrInstructions.personaRevision(persona)
                    // Only the coordinator starts, retires, primes and labels a terminal. A teammate's message (a
                    // one-shot HERDR_PEER reply or a native worker's call) reaches only a confirmed live incarnation.
                    if (from !== "coordinator") {
                      const answer = yield* HerdrCli.sendPeer({
                        worker: builtin,
                        terminalName,
                        sessionID: coordinator.id,
                        activation: team.activation,
                        epoch: workflowEpoch,
                        directory: coordinator.location.directory,
                        personaRevision,
                        message: message.text,
                        global,
                        processes,
                        cancel: context.cancel,
                      })
                      return `Herdr ${persona.id} (${persona.engine} via hc:${terminalName}):\n${answer}`
                    }
                    const cliTeammates = profile.workers.flatMap((worker) =>
                      worker.id !== persona.id && worker.engine !== "opencode" && worker.engine !== "custom"
                        ? [
                            {
                              worker: { ...worker, engine: worker.engine },
                              terminalName: HerdrSession.terminalName(
                                coordinator.id,
                                worker.id,
                                team.activation,
                                workflowEpoch,
                              ),
                              // Binds peer readiness to the teammate's persona without disk reads.
                              personaRevision: HerdrInstructions.personaRevision(worker),
                            },
                          ]
                        : [],
                    )
                    const peerLine = (peerSender: string | undefined) =>
                      peerSender && cliTeammates.length > 0
                        ? `Your hc terminal is ${JSON.stringify(terminalName)}. CLI teammates on hc: ${cliTeammates.map((peer) => `${peer.worker.id} (${JSON.stringify(peer.terminalName)})`).join(", ")}. To message a teammate directly, run \`${HerdrCli.shellQuote(peerSender)} <worker-id> "<message>"\`; read a teammate's screen with \`${HerdrCli.shellQuote(peerSender)} --read <worker-id>\` (never sleep or poll). A teammate becomes reachable only once the coordinator has started it and it has confirmed its Herdr instructions; when the helper refuses, report to the coordinator instead of retrying in a loop. Limit peer messages to at most 2 concise exchanges; do not loop back and forth.`
                        : `Your hc terminal is ${JSON.stringify(terminalName)}.`
                    const answer = yield* HerdrCli.runHc({
                      worker: builtin,
                      terminalName,
                      sessionID: coordinator.id,
                      activation: team.activation,
                      epoch: workflowEpoch,
                      mode,
                      directory: coordinator.location.directory,
                      personaRevision,
                      resolveInitialPrompt: (primeContext) =>
                        HerdrCli.persona(persona, storage).pipe(
                          Effect.map((personal) =>
                            [
                              `You are worker ${persona.id}${persona.name ? ` (${JSON.stringify(persona.name)})` : ""} for the active Herdr persona ${label}. Work on this assignment only.`,
                              mode === "planning" &&
                                "Analyze and review plans. Leave implementation to a separate Programming session.",
                              mode === "programming" &&
                                "If implementation is blocked by a design or requirement decision, report the blocker, attempted work and exact question to the coordinator, then stop.",
                              "Return a concise result with any blockers. If the user's decision is needed, return the exact question and stop.",
                              peerLine(primeContext?.peerSender),
                              personal,
                              primeContext?.ackInstruction,
                              message.text,
                            ]
                              .filter(Boolean)
                              .join("\n\n"),
                          ),
                        ),
                      followupPrompt: message.text,
                      peers: team.consultation ? undefined : cliTeammates,
                      global,
                      processes,
                      cancel: context.cancel,
                    })
                    yield* HerdrWorkflowEngine.saveWorkerOutput(kv, coordinator.id, workflowEpoch, persona.id, answer)
                    return `Herdr ${persona.id} (${persona.engine} via hc:${terminalName}):\n${answer}`
                  }
                  // A one-shot process keeps no memory between tasks, so each one carries the persona;
                  // the shared manifest cache keeps that to one read per imported skill.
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
                    yield* HerdrCli.persona(persona, storage),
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
                    global,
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
                  const cleanAnswer = peerIndex < 0 ? answer : answer.slice(0, peerIndex)
                  if (from === "coordinator")
                    yield* HerdrWorkflowEngine.saveWorkerOutput(
                      kv,
                      coordinator.id,
                      workflowEpoch,
                      persona.id,
                      cleanAnswer,
                    )
                  if (!peer || peer.to === "coordinator") return `Herdr ${persona.id} (${persona.engine}):\n${answer}`
                  const delivery = yield* deliver(persona.id, peer, false).pipe(
                    Effect.mapError(toolFailure("Unable to deliver peer message")),
                    Effect.catch((error) => Effect.succeed(error.message)),
                  )
                  return `Herdr ${persona.id} (${persona.engine}):\n${cleanAnswer}\n\nHerdr peer delivery to ${peer.to}:\n${delivery}`
                }

                const worker = persona.id
                const id = yield* openWorker(coordinator, team, persona, from === "coordinator" || direct).pipe(
                  Effect.mapError(unavailable),
                )
                if (from !== "coordinator" && direct) {
                  // A CLI has no herdr tool to answer with, so its next message is the answer to this call.
                  const messageID = SessionMessage.ID.create()
                  const release = HerdrPeers.wait(caller.id, id)
                  if (!release)
                    return yield* new ToolFailure({
                      message: `${worker} is waiting for you. Answer them in your last message instead.`,
                    })
                  const ask = sessions
                    .synthetic({
                      ...message,
                      metadata: { herdr: { ...message.metadata.herdr, question: true } },
                      id: messageID,
                      sessionID: id,
                      resume: false,
                    })
                    .pipe(
                      Effect.andThen(
                        sessions.resume(id).pipe(
                          Effect.andThen(sessions.context(id)),
                          // Joining work that was just ending can return before the question was read.
                          Effect.repeat({ until: (items) => items.some((item) => item.id === messageID), times: 2 }),
                        ),
                      ),
                      Effect.map((messages) => HerdrSession.answerTo(messages, messageID) ?? "No answer."),
                      Effect.ensuring(Effect.sync(release)),
                    )
                  const stopped = context.cancel?.pipe(
                    Effect.andThen(Effect.fail(new ToolFailure({ message: "Herdr worker was stopped" }))),
                  )
                  return `Herdr ${worker} (${persona.engine}):\n${yield* stopped ? Effect.raceFirst(ask, stopped) : ask}`
                }
                if (from !== "coordinator") {
                  yield* sessions.synthetic({ ...message, sessionID: id })
                  return `Message delivered to the ${worker} inbox (${id}).`
                }
                yield* sessions.synthetic({ ...message, sessionID: id, resume: yield* isRunning(id) })
                yield* startWorker(coordinator, persona, id)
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
              if (coordinator.agent === conversationAgent)
                return yield* new ToolFailure({ message: "Herdr is disabled in Conversation mode" })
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
              if (
                previous &&
                (previous.parentID !== coordinator.id || !HerdrSession.membership(previous)?.consultation)
              )
                return yield* new ToolFailure({ message: "The Herdr planning session is unavailable" })

              const profile = member.planning?.profile ?? Herdr.profile(undefined, "planning")
              const catalog = member.planning?.catalog
              // Arbitrary CLI adapters have no enforced planning mode. Built-in CLI workers use their read-only modes.
              const planningProfile = {
                ...profile,
                workers: profile.workers.filter((worker) => worker.engine !== "custom"),
              }
              const description = "Herdr planning consultation"
              const promptID = SessionMessage.ID.make(`msg_herdr_${context.messageID.replace(/^msg_/, "")}`)
              // A reused consultation keeps the team it started with, except for which workers the user turned off.
              const reused = previous && HerdrSession.membership(previous)
              const reusedPlanning = reused?.settings.planning
              const syncedPlanning = reusedPlanning && Herdr.withWorkerStates(reusedPlanning, planningProfile)
              yield* Effect.gen(function* () {
                if (previous && reused && syncedPlanning && syncedPlanning !== reusedPlanning)
                  yield* sessions.setMetadata({
                    sessionID: childID,
                    metadata: {
                      ...previous.metadata,
                      herdr: { ...reused, settings: { ...reused.settings, planning: syncedPlanning } },
                    },
                  })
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
                        // Only an explicit coordinator is copied: an inherited model must stay subject to the free policy.
                        settings: {
                          ...(member.settings.coordinator && { coordinator: member.settings.coordinator }),
                          planning: planningProfile,
                          ...(catalog && { catalog }),
                        },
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
          input: HerdrWorkflowTool.workflowInput,
          output: Schema.String,
          options: { permission: name, codemode: false },
          execute: workflowExecute,
        })
      })
      .pipe(Effect.orDie)
  }),
}
