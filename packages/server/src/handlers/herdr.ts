import { HerdrWorkflowEngine } from "@opencode/core/herdr/workflow"
import { KV } from "@opencode/core/kv"
import { HerdrDaemon } from "@opencode/core/persistent-pty/herdr"
import { Session } from "@opencode/core/session"
import { HerdrSession } from "@opencode/core/session/herdr"
import { HerdrCli } from "@opencode/core/tool/plugin/herdr-cli"
import { InvalidRequestError } from "@opencode/protocol/errors"
import type {
  ProjectWorkflowItem,
  RenderedReport,
  WorkerStatus,
  WorkflowArtifacts,
  WorkflowResponse,
} from "@opencode/protocol/groups/herdr"
import type { HerdrWorkflow } from "@opencode/schema/herdr-workflow"
import { Project } from "@opencode/schema/project"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppProcess } from "@opencode/util/process"
import { DateTime, Effect, Option } from "effect"
import { createHash } from "node:crypto"
import path from "node:path"
import { missingSession } from "./session-error"

const listPageSize = 200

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
    const active = members.some((worker) => worker.engine === "opencode")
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
        if (worker.engine === "opencode") {
          const sessionID = HerdrSession.workerID(coordinator.id, worker.id, team.activation, state?.workerEpoch)
          const started = yield* sessions.get(sessionID).pipe(
            Effect.as(true),
            Effect.catchTag("Session.NotFoundError", () => Effect.succeed(false)),
          )
          if (!started) return { ...base, interactive: true, status: "not_started" }
          return { ...base, interactive: true, status: active.has(sessionID) ? "running" : "idle", sessionID }
        }
        if (
          worker.engine === "custom" ||
          Option.isNone(global) ||
          !HerdrCli.supportsHc(worker, global.value, processes)
        )
          return { ...base, interactive: false, status: "one-shot" }
        const terminalName = HerdrSession.terminalName(coordinator.id, worker.id, team.activation, state?.workerEpoch)
        const terminal = terminals.find((item) => item.name === terminalName)
        return {
          ...base,
          interactive: true,
          status: terminal ? (terminal.status ?? terminal.state) : "not_started",
          terminalName,
        }
      }),
    )
  })

  const respond = Effect.fn("HerdrHandler.respond")(function* (
    coordinator: Session.Info,
    requiredPeers: readonly string[],
    state: HerdrWorkflow.State | undefined,
  ) {
    const terminals = daemon ? yield* daemon.listSession(coordinator.id) : []
    const lockError = state ? HerdrWorkflowEngine.verifyLock(state) : undefined
    return {
      state: state ? withoutUndefined(state) : null,
      hasPlan: HerdrWorkflowEngine.hasPlan(state),
      requiredPeers: [...requiredPeers],
      missingAgreements: state ? HerdrWorkflowEngine.missingAgreements(state, requiredPeers) : [...requiredPeers],
      objections: state ? HerdrWorkflowEngine.currentObjections(state) : [],
      ...(lockError === undefined ? {} : { lockError }),
      terminals: [...terminals],
      workers: yield* workers(coordinator, state, terminals),
      artifacts: artifacts(state),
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

  return {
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

function artifacts(state: HerdrWorkflow.State | undefined): WorkflowArtifacts {
  if (!state) return { reports: [], notes: [] }
  const active = state.active
  const pkg = active && state.packages.find((item) => item.id === active.packageID)
  // Absent optional fields stay absent: the JSON codec would send an explicit undefined as null.
  return {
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
}

function report(run: HerdrWorkflow.PackageRun, id: string, revisionHash: string, active: boolean): RenderedReport {
  return {
    id,
    packageID: run.packageID,
    revisionHash,
    active,
    ...(run.verdict === undefined ? {} : { verdict: run.verdict }),
    ...(run.closedAt === undefined ? {} : { closedAt: run.closedAt }),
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
