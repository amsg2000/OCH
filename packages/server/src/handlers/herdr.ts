import { Agent } from "@opencode/core/agent"
import { Environment } from "@opencode/core/environment/index"
import { Flag } from "@opencode/core/flag"
import { HerdrActivity } from "@opencode/core/herdr/activity"
import { HerdrImport } from "@opencode/core/herdr/import"
import { HerdrWorkflowEngine } from "@opencode/core/herdr/workflow"
import { Instance } from "@opencode/core/instance/service"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { HerdrDaemon } from "@opencode/core/persistent-pty/herdr"
import { Ripgrep } from "@opencode/core/ripgrep"
import { AbsolutePath } from "@opencode/core/schema"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/core/session"
import { HerdrSession } from "@opencode/core/session/herdr"
import { SessionInbox } from "@opencode/core/session/inbox"
import { HerdrCli } from "@opencode/core/tool/plugin/herdr-cli"
import { ConflictError, InvalidRequestError, ServiceUnavailableError } from "@opencode/protocol/errors"
import type {
  ArtifactRef,
  CliModelsResponse,
  ImportProjectResponse,
  ProjectWorkflowItem,
  RenderedReport,
  TranslateResponse,
  WorkerMessageResponse,
  WorkerReport,
  WorkerStatus,
  WorkflowArtifacts,
  WorkflowResponse,
} from "@opencode/protocol/groups/herdr"
import type { Herdr } from "@opencode/schema/herdr"
import type { HerdrWorkflow } from "@opencode/schema/herdr-workflow"
import { Project } from "@opencode/schema/project"
import type { SessionMessage } from "@opencode/schema/session-message"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppProcess } from "@opencode/util/process"
import { DateTime, Effect, Option, Schema } from "effect"
import { createHash } from "node:crypto"
import { stat } from "node:fs/promises"
import path from "node:path"
import { locationErrors } from "../location"
import { missingSession } from "./session-error"

const listPageSize = 200
// Free models run into usage limits one by one, so an import or a translation tries a few before it gives up.
const maxFreeModels = 4
const explore = Agent.ID.make("explore")
const readOnly: Permission.Ruleset = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "grep", resource: "*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "read", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "deny" },
  { action: "read", resource: "*.env.*", effect: "deny" },
]
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

/** `herdr.*` in the `server.experimental` group. */
export const makeHerdr = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const kv = yield* KV.Service
  const global = yield* Effect.serviceOption(Global.Service)
  // The server's route graph does not expose AppProcess; its spawner keeps no state, so a private instance
  // runs the same hc commands as the herdr tool's.
  const provided = yield* Effect.serviceOption(AppProcess.Service)
  const processes = Option.isSome(provided)
    ? provided.value
    : yield* AppProcess.Service.pipe(Effect.provide(LayerNode.compile(AppProcess.node)))
  const daemon = Option.isSome(global)
    ? HerdrDaemon.make(HerdrDaemon.profilePath(global.value), global.value, processes)
    : undefined
  // The route graph exposes Job and Session but not SessionExecution or SubagentJob, so worker replies start the
  // child's subagent job the way SubagentJob.start does, resuming through Session. Handlers that never start a
  // worker run without Job.
  const jobs = yield* Effect.serviceOption(Job.Service)
  // Worker replies classify, admit and hand off under the child's inbox lock. Handlers that never start a worker run
  // without SessionInbox.
  const inboxes = yield* Effect.serviceOption(SessionInbox.Service)
  // Jobs outlive the request that started them: fork with the server's context, not the request's.
  const context = yield* Effect.context<never>()
  // Translation reads the coordinator Location's flags and loaded models. Handlers that never translate run without it.
  const instances = yield* Effect.serviceOption(Instance.Service)
  const subagents = Option.isSome(jobs)
    ? {
        start: (recovery: Extract<Job.Recovery, { kind: "subagent" }>) =>
          jobs.value
            .start({
              id: recovery.childSessionID,
              type: "subagent",
              title: recovery.description,
              recovery,
              background: true,
              run: sessions.resume(recovery.childSessionID).pipe(
                // Only an explicit caller cancel releases the child's claim. A server shutdown
                // interrupts this job but must leave the child resumable on the next start.
                Effect.onInterrupt(() =>
                  jobs.value
                    .isCancelled(recovery.childSessionID)
                    .pipe(
                      Effect.flatMap((cancelled) =>
                        cancelled ? sessions.interrupt(recovery.childSessionID) : Effect.void,
                      ),
                    ),
                ),
                Effect.as(""),
              ),
            })
            .pipe(Effect.setContext(context)),
        get: (id: Session.ID) => jobs.value.get(id),
      }
    : undefined

  const resolve = Effect.fn("HerdrHandler.resolve")(function* (sessionID: Session.ID) {
    const session = yield* sessions.get(sessionID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
    const member = HerdrSession.membership(session)
    const coordinator =
      member?.worker && session.parentID
        ? yield* sessions.get(session.parentID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
        : session
    const team = HerdrSession.membership(coordinator)
    const requiredPeers = team ? HerdrSession.profile(team).workers.map((worker) => worker.id) : []
    return { coordinator, requiredPeers }
  })

  // Live interactivity of the coordinator's active team, at the current activation and worker epoch.
  const workers = Effect.fn("HerdrHandler.workers")(function* (
    coordinator: Session.Info,
    state: HerdrWorkflow.State | undefined,
    terminals: readonly HerdrDaemon.LiveTerminal[],
  ) {
    const team = HerdrSession.membership(coordinator)
    if (!team) return []
    const members = HerdrSession.profile(team).workers
    // Live status is advisory: approve and saveNote have already committed when it is read, so an unavailable
    // execution snapshot reports started workers as idle instead of failing the response.
    const active = members.some(HerdrSession.hasSession)
      ? yield* sessions.active.pipe(Effect.catchDefect(() => Effect.succeed(new Set<Session.ID>())))
      : new Set<Session.ID>()
    return yield* Effect.forEach(
      members,
      Effect.fnUntraced(function* (worker): Effect.fn.Return<WorkerStatus> {
        const base = {
          id: worker.id,
          engine: worker.engine,
          ...(worker.name === undefined ? {} : { name: worker.name }),
        }
        const chosen = worker.engine === "opencode" ? worker.model?.id : worker.cliModel?.trim() || undefined
        const named = (model: string | undefined) => (model === undefined ? {} : { model })
        if (HerdrSession.hasSession(worker)) {
          const sessionID = HerdrSession.workerID(coordinator.id, worker.id, team.activation, state?.workerEpoch)
          const session = yield* sessions
            .get(sessionID)
            .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.succeed(undefined)))
          if (!session) return { ...base, ...named(chosen), interactive: true, status: "not_started" }
          const reported =
            worker.engine === "opencode" ? session.model?.id : yield* kv.get(HerdrSession.modelKey(sessionID))
          const running = active.has(sessionID)
          const activity = running ? HerdrActivity.get(sessionID) : undefined
          return {
            ...base,
            ...named(typeof reported === "string" ? reported : chosen),
            interactive: true,
            status: running ? "running" : ended(session.outcome),
            ...(activity && { activity }),
            sessionID,
          }
        }
        if (
          worker.engine === "custom" ||
          Option.isNone(global) ||
          !HerdrCli.supportsHc(worker, global.value, processes)
        )
          return { ...base, ...named(chosen), interactive: false, status: "one-shot" }
        const terminalName = HerdrSession.terminalName(coordinator.id, worker.id, team.activation, state?.workerEpoch)
        const terminal = terminals.find((item) => item.name === terminalName)
        return {
          ...base,
          ...named(chosen),
          interactive: true,
          status: terminal ? (terminal.status ?? terminal.state) : "not_started",
          terminalName,
        }
      }),
    )
  })

  // What each worker with a session last reported. A session's report changes only when its work ends, so the
  // messages are read once per ending, however often the app asks.
  const answers = Effect.fn("HerdrHandler.answers")(function* (members: readonly WorkerStatus[]) {
    const reports = yield* Effect.forEach(
      members,
      Effect.fnUntraced(function* (worker): Effect.fn.Return<WorkerReport | undefined> {
        if (!worker.sessionID) return
        const session = yield* sessions
          .get(worker.sessionID)
          .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.succeed(undefined)))
        if (!session?.time.idle) return
        const at = DateTime.toEpochMillis(session.time.idle)
        const cached = answerCache.get(session.id)
        const known =
          cached?.at === at
            ? cached
            : {
                at,
                markdown: HerdrSession.reportText(
                  yield* sessions.context(session.id).pipe(
                    // The report is an extra: a message that cannot be read must not hide the plan and the team.
                    Effect.catchCause(() => Effect.succeed([])),
                  ),
                ),
              }
        if (known !== cached) {
          if (answerCache.size >= MAX_ANSWER_CACHE) {
            const oldest = answerCache.keys().next().value
            if (oldest !== undefined) answerCache.delete(oldest)
          }
          answerCache.set(session.id, known)
        }
        if (!known.markdown) return
        return {
          worker: worker.id,
          ...(worker.name === undefined ? {} : { name: worker.name }),
          at,
          ...rendered(known.markdown),
        }
      }),
    )
    return reports.filter((item) => item !== undefined)
  })

  const respond = Effect.fn("HerdrHandler.respond")(function* (
    coordinator: Session.Info,
    requiredPeers: readonly string[],
    state: HerdrWorkflow.State | undefined,
  ) {
    const terminals = daemon ? yield* daemon.listSession(coordinator.id) : []
    const lockError = state ? HerdrWorkflowEngine.verifyLock(state) : undefined
    const members = yield* workers(coordinator, state, terminals)
    return {
      state: state ? withoutUndefined(state) : null,
      hasPlan: HerdrWorkflowEngine.hasPlan(state),
      requiredPeers: [...requiredPeers],
      missingAgreements: state ? HerdrWorkflowEngine.missingAgreements(state, requiredPeers) : [...requiredPeers],
      objections: state ? HerdrWorkflowEngine.currentObjections(state) : [],
      ...(lockError === undefined ? {} : { lockError }),
      terminals: [...terminals],
      workers: members,
      artifacts: { ...artifacts(state), answers: yield* answers(members) },
    } satisfies WorkflowResponse
  })

  const listRoots = (project: Project.ID, cursor?: Session.ListCursor): Effect.Effect<readonly Session.Info[]> =>
    sessions.list({ project, parentID: null, limit: listPageSize, cursor }).pipe(
      // Only this handler's own cursors are ever passed back.
      Effect.orDie,
      Effect.flatMap((page) =>
        page.data.length < listPageSize || !page.cursor.next
          ? Effect.succeed(page.data)
          : listRoots(project, page.cursor.next).pipe(Effect.map((rest) => [...page.data, ...rest])),
      ),
    )

  // Asks the Explore agent in a short-lived session, one free model after another. The agent can search
  // the folder itself, and can read the project and do nothing else. OpenCode's gateway may still refuse free usage.
  // A child session would report back to the coordinator and start it, so this one stands alone.
  const answerWith = Effect.fnUntraced(function* (
    location: Location.Ref,
    models: readonly Model.Ref[],
    request: HerdrImport.Request,
  ) {
    const failures: string[] = []
    for (const model of models) {
      const answer = yield* Effect.acquireUseRelease(
        sessions.create({
          location,
          title: "Reading the old plan",
          agent: explore,
          model,
          metadata: {},
          permissions: readOnly,
        }),
        (reader) =>
          Effect.gen(function* () {
            yield* sessions.prompt({
              sessionID: reader.id,
              text: [
                request.instructions,
                "You may search and read the project's files with your tools when that helps. Change nothing.",
                `Finish with only one JSON value that fits this JSON Schema, without any other text:\n${JSON.stringify(request.output)}`,
                `The data:\n\n${request.data}`,
              ].join("\n\n"),
            })
            yield* sessions.wait(reader.id)
            const last = (yield* sessions.context(reader.id)).findLast((message) => message.type === "assistant")
            if (last?.error) {
              failures.push(last.error.message)
              yield* Effect.logWarning("Herdr import model failed", { model: model.id, error: last.error })
            }
            const text = last?.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n") ?? ""
            return Option.getOrUndefined(decodeJson(jsonText(text)))
          }),
        (reader) => sessions.interrupt(reader.id).pipe(Effect.andThen(sessions.remove(reader.id)), Effect.ignore),
      ).pipe(
        Effect.timeout("3 minutes"),
        Effect.tapError((error) => Effect.logWarning("Herdr import model failed", { model: model.id, error })),
        Effect.orElseSucceed(() => undefined),
      )
      if (answer !== undefined && request.accepts(answer)) return { answer, model }
    }
    return yield* new ServiceUnavailableError({
      message: `No usable answer from ${models.map((model) => model.id).join(", ")}. ${failures.at(-1) ?? ""}`.trim(),
      service: "herdr import",
    })
  })

  // Translates in a short-lived session, one model after another. OpenCode's gateway may still refuse free usage for all
  // of them. The coordinator's own session would add its private messages. Generation runs no tool, and nothing is
  // admitted to the coordinator.
  const translateWith = Effect.fnUntraced(function* (
    location: Location.Ref,
    models: readonly Model.Ref[],
    markdown: string,
    targetLanguage: string,
    chosen: boolean,
  ) {
    const instructions = translationInstructions(targetLanguage)
    const failures: string[] = []
    for (const model of models) {
      const result = yield* Effect.acquireUseRelease(
        sessions.create({ location, title: "Translating a Herdr file", model, metadata: {} }),
        (translator) =>
          sessions.generate({
            sessionID: translator.id,
            awaitPlugins: false,
            model,
            // Neither chosen nor free translation needs the session's own tools, AGENTS.md or history.
            history: false,
            ...(chosen
              ? { system: instructions, prompt: markdown }
              : { policy: "free-opencode", prompt: `${instructions}\n\nThe document:\n\n${markdown}` }),
          }),
        (translator) => sessions.remove(translator.id).pipe(Effect.ignore),
      ).pipe(
        // The app stops waiting after five minutes.
        Effect.timeout(chosen ? "5 minutes" : "2 minutes"),
        Effect.catch((error) =>
          Effect.logWarning("Herdr translation model failed", { model: model.id, error }).pipe(
            Effect.andThen(Effect.sync(() => void failures.push(error.message))),
          ),
        ),
      )
      if (!result) continue
      // The model the request was dispatched to after `experimental.model.resolve`, not the one requested.
      if (keepsLength(markdown, result.text))
        return { translated: result.text, model: result.model } satisfies TranslateResponse
      yield* Effect.logWarning("Herdr translation is incomplete", {
        model: model.id,
        expected: markdown.length,
        received: result.text.length,
      })
      failures.push("The translation is incomplete.")
    }
    // Several free models usually fail for one reason, so it shows once. Clients word the free models' failure themselves.
    const names = models.map((model) => model.id).join(", ")
    return yield* new ServiceUnavailableError({
      message: `${names} could not translate this now. ${[...new Set(failures)].join(" ")}`,
      service: chosen ? "herdr translation" : "herdr free translation",
    })
  })

  // The exact live worker session the reply targets: an ID from an older activation or worker epoch is stale even
  // when a replacement child for the same role is already live.
  const liveWorker = Effect.fn("HerdrHandler.liveWorker")(function* (input: {
    readonly sessionID: Session.ID
    readonly worker: Herdr.Worker
    readonly childSessionID: Session.ID
  }) {
    const coordinator = yield* sessions
      .get(input.sessionID)
      .pipe(Effect.catchTag("Session.NotFoundError", missingSession))
    const team = HerdrSession.membership(coordinator)
    if (!team || team.worker)
      return yield* new InvalidRequestError({ message: "The session is not an active Herdr coordinator." })
    const persona = HerdrSession.profile(team).workers.find((item) => item.id === input.worker)
    if (!persona)
      return yield* new InvalidRequestError({ message: `The ${input.worker} is not a worker of this Herdr team.` })
    if (!HerdrSession.hasSession(persona))
      return yield* new InvalidRequestError({
        message: `The ${input.worker} has no conversation to reply to; ask the coordinator to send it the message.`,
      })
    const epoch = (yield* HerdrWorkflowEngine.load(kv, coordinator.id))?.workerEpoch
    const childID = HerdrSession.workerID(coordinator.id, input.worker, team.activation, epoch)
    if (input.childSessionID !== childID)
      return yield* new InvalidRequestError({
        message: `The ${input.worker} session is no longer the live worker of this coordinator.`,
      })
    const child = yield* sessions.get(childID).pipe(
      Effect.catchTag("Session.NotFoundError", () =>
        Effect.fail(
          new InvalidRequestError({
            message: `The ${input.worker} has not started. Ask the coordinator to assign them a task.`,
          }),
        ),
      ),
    )
    const member = HerdrSession.membership(child)
    if (
      child.parentID !== coordinator.id ||
      member?.worker !== input.worker ||
      member.activation !== team.activation ||
      (member.epoch ?? 0) !== (epoch ?? 0)
    )
      return yield* new InvalidRequestError({ message: `The ${input.worker} session is unavailable.` })
    return { coordinator, child, description: `Herdr ${persona.name?.trim() || input.worker}` }
  })

  return {
    cliModels: Effect.fn("HerdrHandler.cliModels")(function* (
      engine: Herdr.BuiltInCli,
    ): Effect.fn.Return<CliModelsResponse> {
      if (Option.isNone(global)) return { models: [] }
      const { HerdrDirect } = yield* Effect.promise(() => import("@opencode/core/herdr/direct"))
      return {
        models: yield* HerdrDirect.models({ engine, global: global.value, processes }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("A Herdr CLI did not list its models", { engine, detail: error.detail }).pipe(
              Effect.as([]),
            ),
          ),
        ),
      }
    }),
    workflow: Effect.fn("HerdrHandler.workflow")(function* (sessionID: Session.ID) {
      const resolved = yield* resolve(sessionID)
      const state = yield* HerdrWorkflowEngine.load(kv, resolved.coordinator.id)
      return yield* respond(resolved.coordinator, resolved.requiredPeers, state)
    }),
    approve: Effect.fn("HerdrHandler.approve")(function* (sessionID: Session.ID) {
      const resolved = yield* resolve(sessionID)
      // Shares the herdr_workflow tool's per-coordinator lock so approval cannot overwrite a concurrent mutation.
      const state = yield* HerdrWorkflowEngine.withCoordinatorLock(
        resolved.coordinator.id,
        Effect.gen(function* () {
          const current = yield* HerdrWorkflowEngine.load(kv, resolved.coordinator.id)
          // A notes-only state has no packages to approve.
          if (!current || !HerdrWorkflowEngine.hasPlan(current))
            return yield* new InvalidRequestError({ message: "No Herdr plan has been submitted yet." })
          const result = HerdrWorkflowEngine.approvePlan(current, resolved.requiredPeers)
          if (!result.ok) return yield* new InvalidRequestError({ message: result.error })
          yield* HerdrWorkflowEngine.save(kv, resolved.coordinator.id, result.state)
          return result.state
        }),
      )
      return yield* respond(resolved.coordinator, resolved.requiredPeers, state)
    }),
    saveNote: Effect.fn("HerdrHandler.saveNote")(function* (input: {
      readonly sessionID: Session.ID
      readonly noteID?: string
      readonly title?: string
      readonly content?: string
      readonly delete?: boolean
    }) {
      const resolved = yield* resolve(input.sessionID)
      // Shares the herdr_workflow tool's per-coordinator lock so note writes serialize with workflow mutations.
      const state = yield* HerdrWorkflowEngine.withCoordinatorLock(
        resolved.coordinator.id,
        Effect.gen(function* () {
          const current = yield* HerdrWorkflowEngine.load(kv, resolved.coordinator.id)
          const result = input.delete
            ? HerdrWorkflowEngine.deleteNote(current, input.noteID ?? "")
            : HerdrWorkflowEngine.saveNote(current, {
                id: input.noteID,
                title: input.title ?? "",
                content: input.content ?? "",
              })
          if (!result.ok) return yield* new InvalidRequestError({ message: result.error })
          yield* HerdrWorkflowEngine.save(kv, resolved.coordinator.id, result.state)
          return result.state
        }),
      )
      return yield* respond(resolved.coordinator, resolved.requiredPeers, state)
    }),
    workerMessage: Effect.fn("HerdrHandler.workerMessage")(function* (input: {
      readonly sessionID: Session.ID
      readonly worker: Herdr.Worker
      readonly childSessionID: Session.ID
      readonly messageID: SessionMessage.ID
      readonly text: string
    }) {
      const target = yield* liveWorker(input)
      const childID = target.child.id
      const conflict = new ConflictError({
        message: `Message ID conflicts with an existing durable record: ${input.messageID}`,
        resource: input.messageID,
      })
      // A reply the worker already received is done: starting its job again would only run an empty turn. A delivered
      // message never returns to pending, so this unlocked check is a safe fast path.
      const delivered = yield* sessions.message({ sessionID: childID, messageID: input.messageID })
      if (delivered && delivered.type !== "synthetic") return yield* conflict
      if (delivered)
        return { delivered: true, duplicate: true, childSessionID: childID } satisfies WorkerMessageResponse
      if (!subagents) return yield* Effect.die("Herdr worker replies require the Job service")
      if (Option.isNone(inboxes)) return yield* Effect.die("Herdr worker replies require the SessionInbox service")
      const unavailable = () =>
        Effect.fail(new InvalidRequestError({ message: `The ${input.worker} session is unavailable.` }))
      // The child's inbox lock orders this classification and handoff against an overlapping replay, so a replay
      // that loses the race sees the delivered reply instead of starting a second, empty worker run. The lock is not
      // reentrant: nothing inside may promote the child's inbox or wait for its drain or job.
      return yield* inboxes.value.serialized(
        childID,
        Effect.gen(function* () {
          const current = yield* sessions.message({ sessionID: childID, messageID: input.messageID })
          if (current && current.type !== "synthetic") return yield* conflict
          if (current)
            return { delivered: true, duplicate: true, childSessionID: childID } satisfies WorkerMessageResponse
          // A still-pending admission from an interrupted handoff is replayed: SessionInbox returns the first
          // admission and the job start below reattaches the worker without losing it.
          const inbox = yield* sessions.inbox(childID).pipe(Effect.catchTag("Session.NotFoundError", unavailable))
          const existing = inbox.find((item) => item.id === input.messageID)
          if (existing && existing.type !== "synthetic") return yield* conflict
          const pending = existing !== undefined
          yield* Effect.gen(function* () {
            const running =
              (yield* sessions.active).has(childID) || (yield* subagents.get(childID))?.status === "running"
            yield* sessions
              .synthetic({
                id: input.messageID,
                sessionID: childID,
                text: input.text,
                description: "User reply to Herdr worker",
                metadata: {
                  herdr: {
                    from: "user",
                    to: input.worker,
                    origin: "user-reply",
                    coordinatorSessionID: target.coordinator.id,
                  },
                },
                resume: running,
              })
              .pipe(
                Effect.catchTag("Session.NotFoundError", unavailable),
                Effect.catchTag("Session.SyntheticConflictError", () => Effect.fail(conflict)),
              )
            // Starts an idle worker or joins its running job; either way the result returns to the coordinator.
            yield* subagents.start({
              kind: "subagent",
              parentSessionID: target.coordinator.id,
              childSessionID: childID,
              agent: input.worker,
              description: target.description,
            })
          }).pipe(Effect.uninterruptible)
          return { delivered: true, duplicate: pending, childSessionID: childID } satisfies WorkerMessageResponse
        }),
      )
    }),
    translate: Effect.fn("HerdrHandler.translate")(function* (input: {
      readonly sessionID: Session.ID
      readonly artifact: ArtifactRef
      readonly targetLanguage: string
      readonly model?: Model.Ref
    }) {
      const coordinator = yield* sessions
        .get(input.sessionID)
        .pipe(Effect.catchTag("Session.NotFoundError", missingSession))
      const team = HerdrSession.membership(coordinator)
      if (!team || team.worker)
        return yield* new InvalidRequestError({ message: "The session is not an active Herdr coordinator." })
      if (Option.isNone(instances)) return yield* Effect.die("Herdr translation requires the Instance service")
      // What the coordinator's Location has loaded now: a slow plugin never blocks the request.
      const location = yield* Effect.gen(function* () {
        const flags = yield* Flag.Service
        const models = yield* Model.Service
        return { enabled: flags.current().herdr.enabled, available: yield* models.available() }
      }).pipe(instances.value.provide(coordinator), locationErrors)
      if (!location.enabled) return yield* new InvalidRequestError({ message: "Herdr is not enabled." })
      // The same canonical English markdown and hash the workflow response serves.
      const state = yield* HerdrWorkflowEngine.load(kv, coordinator.id)
      const source = find(
        {
          ...artifacts(state),
          answers: input.artifact.kind === "answer" ? yield* answers(yield* workers(coordinator, state, [])) : [],
        },
        input.artifact,
      )
      if (!source) return yield* new InvalidRequestError({ message: `The Herdr ${input.artifact.kind} was not found.` })
      if (input.artifact.contentHash !== undefined && input.artifact.contentHash !== source.contentHash)
        return yield* new InvalidRequestError({
          message: `The Herdr ${input.artifact.kind} changed since it was read. Reload it and translate again.`,
        })
      const chosen = input.model
      if (chosen) {
        if (!location.available.some((model) => model.providerID === chosen.providerID && model.id === chosen.id))
          return yield* new InvalidRequestError({ message: `The translation model ${chosen.id} is not available.` })
        // A chosen model is the only one asked: no other model may read the document or cost the user anything.
        return yield* translateWith(coordinator.location, [chosen], source.markdown, input.targetLanguage, true)
      }
      const models = freeModels(location.available, team.settings.coordinator).slice(0, maxFreeModels)
      if (models.length === 0)
        return yield* new InvalidRequestError({ message: "No free OpenCode model is available for translation." })
      return yield* translateWith(coordinator.location, models, source.markdown, input.targetLanguage, false)
    }),
    importProject: Effect.fn("HerdrHandler.importProject")(function* (input: {
      readonly directory: string
      readonly membership: Herdr.Membership
      readonly model?: Model.Ref
    }) {
      if (Option.isNone(instances)) return yield* Effect.die("Herdr import requires the Instance service")
      const folder = input.directory
      const found = path.isAbsolute(folder) && (yield* Effect.promise(() => stat(folder).catch(() => undefined)))
      if (!found || !found.isDirectory())
        return yield* new InvalidRequestError({ message: "The folder to import does not exist." })
      if (input.membership.worker)
        return yield* new InvalidRequestError({ message: "An import needs a Herdr coordinator, not a worker." })
      const session = yield* sessions
        .create({
          location: Location.Ref.make({ directory: AbsolutePath.make(folder) }),
          title: `Imported plan: ${path.basename(folder)}`,
          metadata: { herdr: toJson(input.membership) },
        })
        .pipe(Effect.orDie)
      const remove = sessions.remove(session.id).pipe(Effect.ignore)
      return yield* Effect.gen(function* () {
        const provide = instances.value.provide(session)
        const location = yield* Effect.gen(function* () {
          const flags = yield* Flag.Service
          const models = yield* Model.Service
          const agents = yield* Agent.Service
          return {
            enabled: flags.current().herdr.enabled,
            available: models.available(),
            explorer: agents.get(explore),
            ripgrep: yield* Ripgrep.Service,
            environment: yield* Environment.Service,
          }
        }).pipe(provide, locationErrors)
        if (!location.enabled) return yield* new InvalidRequestError({ message: "Herdr is not enabled." })
        if (!location.environment.local)
          return yield* new InvalidRequestError({
            message: "Only folders on the server's own computer can be imported.",
          })
        const used: { model?: Model.Ref } = {}
        const source = yield* HerdrImport.find(
          { ripgrep: location.ripgrep, environment: location.environment, root: folder },
          (request) =>
            Effect.gen(function* () {
              const available = yield* location.available
              const chosen = input.model
              // A chosen model is the only one asked: no other model may cost the user anything.
              const candidates = chosen
                ? available.some((model) => model.providerID === chosen.providerID && model.id === chosen.id)
                  ? [chosen]
                  : []
                : freeModels(available, used.model ?? input.membership.settings.coordinator).slice(0, maxFreeModels)
              if (candidates.length === 0 || !(yield* location.explorer))
                return yield* new ServiceUnavailableError({
                  message: `${chosen ? `The model ${chosen.id}` : "A free OpenCode model"} is not available yet, and this plan's format needs one.`,
                  service: "herdr models",
                })
              const answer = yield* answerWith(session.location, candidates, request)
              used.model = answer.model
              return answer.answer
            }),
        ).pipe(
          Effect.catchTag("HerdrImport.Error", (error) =>
            Effect.fail(new InvalidRequestError({ message: error.message })),
          ),
        )
        const built = HerdrImport.buildState(source, Date.now())
        if (!built.ok)
          return yield* new InvalidRequestError({ message: `${source.plan.path} cannot be imported: ${built.error}` })
        const state = built.state
        const earlier = yield* Effect.filter(
          (yield* listRoots(session.projectID)).filter(
            (item) => item.id !== session.id && item.location.directory === session.location.directory,
          ),
          (item) =>
            HerdrWorkflowEngine.load(kv, item.id).pipe(
              Effect.map(
                (other) =>
                  other?.imported?.plan === state.imported.plan &&
                  other.fingerprint === state.fingerprint &&
                  (other.history?.length ?? 0) >= (state.history?.length ?? 0),
              ),
            ),
        )
        const existing = earlier[0]
        if (existing) yield* remove
        else yield* HerdrWorkflowEngine.save(kv, session.id, state)
        return {
          sessionID: existing?.id ?? session.id,
          plan: source.plan.path,
          packages: state.packages.length,
          reports: state.history?.length ?? 0,
          notes: state.notes?.length ?? 0,
          existing: existing !== undefined,
          ...(used.model ? { model: used.model } : {}),
        } satisfies ImportProjectResponse
        // A failed or abandoned import leaves no empty session behind.
      }).pipe(Effect.onError(() => remove))
    }),
    projectWorkflows: Effect.fn("HerdrHandler.projectWorkflows")(function* (input: {
      readonly projectID: Project.ID
      readonly directory?: string
    }) {
      // Spaces are significant in a directory name: compare the path exactly as given, resolved only for
      // separators and dot segments.
      const directory = input.directory
      const scoped = input.projectID === Project.ID.global
      // Every non-Git folder shares the global project, so only its own directory may scope it.
      if (scoped && (!directory || !path.isAbsolute(directory)))
        return yield* new InvalidRequestError({ message: "The global project requires an absolute directory." })
      const roots = yield* listRoots(input.projectID)
      const coordinators = roots.filter(
        (session) =>
          HerdrSession.membership(session) !== undefined &&
          (!scoped || !directory || path.resolve(session.location.directory) === path.resolve(directory)),
      )
      const items = yield* Effect.forEach(coordinators, (session) =>
        HerdrWorkflowEngine.load(kv, session.id).pipe(Effect.map((state) => summary(session, state))),
      )
      return { items }
    }),
  }
})

const MAX_ARTIFACT_CACHE = 32
const artifactCache = new Map<string, Omit<WorkflowArtifacts, "answers">>()
const MAX_ANSWER_CACHE = 256
const answerCache = new Map<Session.ID, { readonly at: number; readonly markdown: string }>()

function ended(outcome: Session.Info["outcome"]) {
  if (!outcome) return "idle"
  return outcome === "succeeded" ? "done" : "stopped"
}

function artifacts(state: HerdrWorkflow.State | undefined): Omit<WorkflowArtifacts, "answers"> {
  if (!state) return { reports: [], notes: [] }
  const cacheKey = createHash("sha256")
    .update(
      JSON.stringify([
        state.packages,
        state.fingerprint,
        state.approved ?? null,
        state.history ?? null,
        state.active ?? null,
        state.notes ?? null,
        state.imported ?? null,
      ]),
    )
    .digest("hex")
  const cached = artifactCache.get(cacheKey)
  if (cached) return cached
  const active = state.active
  const pkg = active && state.packages.find((item) => item.id === active.packageID)
  // Absent optional fields stay absent: the JSON codec would send an explicit undefined as null.
  const built: Omit<WorkflowArtifacts, "answers"> = {
    ...(HerdrWorkflowEngine.hasPlan(state) ? { plan: rendered(HerdrWorkflowEngine.renderPlanMarkdown(state)) } : {}),
    reports: [
      ...(state.history ?? []).map((run, index) =>
        report(run, `${run.packageID}#${index + 1}`, run.revisionHash ?? "", false),
      ),
      ...(active && (active.executorReport || active.reviewerReport)
        ? [
            report(
              active,
              `${active.packageID}#active`,
              active.revisionHash ?? (pkg ? HerdrWorkflowEngine.packageHash(pkg) : ""),
              true,
            ),
          ]
        : []),
    ],
    notes: (state.notes ?? []).map((note) => ({
      id: note.id,
      title: note.title,
      updatedAt: note.updatedAt,
      ...rendered(HerdrWorkflowEngine.renderNoteMarkdown(note)),
    })),
  }
  if (artifactCache.size >= MAX_ARTIFACT_CACHE) {
    const oldest = artifactCache.keys().next().value
    if (oldest !== undefined) artifactCache.delete(oldest)
  }
  artifactCache.set(cacheKey, built)
  return built
}

function find(all: WorkflowArtifacts, ref: ArtifactRef) {
  if (ref.kind === "plan") return all.plan
  if (ref.kind === "answer") return all.answers.find((item) => item.worker === ref.worker)
  if (ref.kind === "report") return all.reports.find((item) => item.id === ref.reportID)
  return all.notes.find((item) => item.id === ref.noteID)
}

// The free OpenCode models, which never cost anything: the coordinator's explicit model first when it is one of them,
// then by provider and ID, so the choice never depends on catalog order.
function freeModels(available: readonly Model.Info[], coordinator: Model.Ref | undefined) {
  const free = available
    .filter((model) => Model.isOpenCodeProvider(model.providerID) && Model.isFree(model))
    .toSorted((a, b) => compare(a.providerID, b.providerID) || compare(a.id, b.id))
  const chosen = (model: Model.Info) =>
    coordinator !== undefined && model.providerID === coordinator.providerID && model.id === coordinator.id
  return [
    ...(coordinator && free.some(chosen) ? [coordinator] : []),
    ...free
      .filter((model) => !chosen(model))
      .map((model) => Model.Ref.make({ providerID: model.providerID, id: model.id })),
  ]
}

// A model that cannot call the answer tool may still write the JSON, often inside a code fence.
function jsonText(text: string) {
  return text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)
}

// Session metadata holds plain JSON, without the undefined fields a decoded value may carry.
function toJson(member: Herdr.Membership): Schema.Json {
  return JSON.parse(JSON.stringify(member))
}

function compare(a: string, b: string) {
  if (a === b) return 0
  return a < b ? -1 : 1
}

// A weak model may answer with a remark instead. Even Chinese needs about a quarter of the English length, so a fifth
// only rejects text that cannot be the whole document.
function keepsLength(markdown: string, translated: string) {
  return translated.trim().length * 5 >= markdown.trim().length
}

function translationInstructions(targetLanguage: string) {
  return [
    `Translate the Markdown document below from English into ${JSON.stringify(targetLanguage)}.`,
    "Keep the Markdown structure. Keep code identifiers, file paths, command syntax, package IDs, and the contents of code spans and code blocks verbatim.",
    "Output only the translated document: no preamble, notes, or surrounding code fence.",
  ].join("\n")
}

function report(run: HerdrWorkflow.PackageRun, id: string, revisionHash: string, active: boolean): RenderedReport {
  return {
    id,
    packageID: run.packageID,
    revisionHash,
    active,
    ...(run.verdict === undefined ? {} : { verdict: run.verdict }),
    ...(run.closedAt === undefined ? {} : { closedAt: run.closedAt }),
    ...(run.imported === undefined ? {} : { imported: true }),
    ...rendered(HerdrWorkflowEngine.renderReportMarkdown(run)),
  }
}

// A stored state never holds an explicit undefined, but an engine update can clear a field with one (deleteNote
// clears `notes` with the last note). The JSON codec would send that as null, so drop it to match a reloaded state.
function withoutUndefined(state: HerdrWorkflow.State) {
  return Object.fromEntries(Object.entries(state).filter(([, value]) => value !== undefined)) as HerdrWorkflow.State
}

function rendered(markdown: string) {
  return { markdown, contentHash: createHash("sha256").update(markdown).digest("hex") }
}

function summary(session: Session.Info, state: HerdrWorkflow.State | undefined): ProjectWorkflowItem {
  const timestamps = [
    DateTime.toEpochMillis(session.time.updated),
    state?.approved?.approvedAt,
    ...(state?.agreements ?? []).map((item) => item.at),
    ...(state?.objections ?? []).map((item) => item.at),
    ...(state?.notes ?? []).map((item) => item.updatedAt),
    ...(state?.history ?? []).map((item) => item.closedAt),
  ].filter((value): value is number => value !== undefined && Number.isFinite(value))
  const hasPlan = HerdrWorkflowEngine.hasPlan(state)
  return {
    sessionID: session.id,
    ...(session.title === undefined ? {} : { title: session.title }),
    directory: session.location.directory,
    hasPlan,
    ...(hasPlan && state ? { fingerprint: state.fingerprint } : {}),
    approved: state?.approved !== undefined,
    packagesDone: (state?.packages ?? []).filter((item) => item.status === "done").length,
    packagesTotal: state?.packages.length ?? 0,
    reportCount: state?.history?.length ?? 0,
    noteCount: state?.notes?.length ?? 0,
    updatedAt: Math.max(...timestamps),
  }
}
