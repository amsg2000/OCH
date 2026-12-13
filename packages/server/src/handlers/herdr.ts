import { HerdrWorkflowEngine } from "@opencode/core/herdr/workflow"
import { KV } from "@opencode/core/kv"
import { HerdrDaemon } from "@opencode/core/persistent-pty/herdr"
import { Session } from "@opencode/core/session"
import { HerdrSession } from "@opencode/core/session/herdr"
import { InvalidRequestError } from "@opencode/protocol/errors"
import type { WorkflowResponse } from "@opencode/protocol/groups/herdr"
import type { HerdrWorkflow } from "@opencode/schema/herdr-workflow"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Effect, Option } from "effect"
import { missingSession } from "./session-error"

/** `herdr.*` in the `server.experimental` group. */
export const makeHerdr = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const kv = yield* KV.Service
  const global = yield* Effect.serviceOption(Global.Service)
  const processes = yield* Effect.serviceOption(AppProcess.Service)
  const daemon =
    Option.isSome(global) && Option.isSome(processes)
      ? HerdrDaemon.make(HerdrDaemon.profilePath(global.value), global.value, processes.value)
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

  const view = (
    state: HerdrWorkflow.State | undefined,
    requiredPeers: readonly string[],
    terminals: readonly HerdrDaemon.LiveTerminal[],
  ): WorkflowResponse => ({
    state: state ?? null,
    requiredPeers: [...requiredPeers],
    missingAgreements: state ? HerdrWorkflowEngine.missingAgreements(state, requiredPeers) : [...requiredPeers],
    objections: state ? HerdrWorkflowEngine.currentObjections(state) : [],
    lockError: state ? HerdrWorkflowEngine.verifyLock(state) : undefined,
    terminals: [...terminals],
  })

  return {
    workflow: Effect.fn("HerdrHandler.workflow")(function* (sessionID: Session.ID) {
      const resolved = yield* resolve(sessionID)
      const [state, terminals] = yield* Effect.all([
        HerdrWorkflowEngine.load(kv, resolved.coordinator.id),
        daemon ? daemon.listSession(resolved.coordinator.id) : Effect.succeed([]),
      ])
      return view(state, resolved.requiredPeers, terminals)
    }),
    approve: Effect.fn("HerdrHandler.approve")(function* (sessionID: Session.ID) {
      const resolved = yield* resolve(sessionID)
      // Shares the herdr_workflow tool's per-coordinator lock so approval cannot overwrite a concurrent mutation.
      const state = yield* HerdrWorkflowEngine.withCoordinatorLock(
        resolved.coordinator.id,
        Effect.gen(function* () {
          const current = yield* HerdrWorkflowEngine.load(kv, resolved.coordinator.id)
          if (!current) return yield* new InvalidRequestError({ message: "No Herdr plan has been submitted yet." })
          const result = HerdrWorkflowEngine.approvePlan(current, resolved.requiredPeers)
          if (!result.ok) return yield* new InvalidRequestError({ message: result.error })
          yield* HerdrWorkflowEngine.save(kv, resolved.coordinator.id, result.state)
          return result.state
        }),
      )
      const terminals = daemon ? yield* daemon.listSession(resolved.coordinator.id) : []
      return view(state, resolved.requiredPeers, terminals)
    }),
  }
})
