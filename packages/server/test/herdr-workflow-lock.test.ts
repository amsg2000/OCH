import { describe, expect } from "bun:test"
import { HerdrWorkflowEngine } from "@opencode/core/herdr/workflow"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { Session } from "@opencode/core/session"
import { HerdrSession } from "@opencode/core/session/herdr"
import { HerdrWorkflow } from "@opencode/schema/herdr-workflow"
import { Money } from "@opencode/schema/money"
import { AbsolutePath } from "@opencode/schema/schema"
import { DateTime, Deferred, Effect, Fiber, Layer } from "effect"
import { it } from "../../core/test/lib/effect"
import { makeHerdr } from "../src/handlers/herdr"

const pkg = (id: string, objective = "Implement the feature cleanly"): HerdrWorkflow.WorkPackage => ({
  id: HerdrWorkflow.PackageID.make(id),
  title: `Package ${id}`,
  status: "todo",
  retries: 0,
  dependsOn: [],
  objective,
  steps: "1. Edit file\n2. Run tests",
  tools: "bun test",
  files: ["src/index.ts"],
  acceptance: "All unit tests pass",
  acceptanceCommand: "echo ok",
  constraints: "No unrelated edits",
})

// The default programming profile without saved settings: implementer and reviewer must both agree.
const peers = ["implementer", "reviewer"]

function submitted(previous: HerdrWorkflow.State | undefined, packages: HerdrWorkflow.WorkPackage[]) {
  const result = HerdrWorkflowEngine.submitPlan(previous, packages)
  if (!result.ok) throw new Error(result.error)
  return result.state
}

const agreed = (state: HerdrWorkflow.State, workers = peers) =>
  workers.reduce((next, worker) => HerdrWorkflowEngine.recordAgreement(next, worker, 1), state)

const info = (id: Session.ID, metadata: Session.Info["metadata"], parentID?: Session.ID) =>
  Session.Info.make({
    id,
    parentID,
    projectID: Project.ID.global,
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
    location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
    metadata,
  })

// A coordinator with the default programming team and its reviewer worker session.
function team(name: string) {
  const coordinator = info(Session.ID.make(`ses_herdr_lock_${name}`), { herdr: { settings: {} } })
  const worker = info(
    HerdrSession.workerID(coordinator.id, "reviewer"),
    { herdr: { settings: {}, worker: "reviewer" } },
    coordinator.id,
  )
  expect(HerdrSession.membership(coordinator)).toBeDefined()
  expect(HerdrSession.membership(worker)).toBeDefined()
  return { coordinator, worker }
}

// Controlled synchronous Session and KV services with per-key read and write counters.
function fixture(teams: ReturnType<typeof team>[]) {
  const sessions = new Map(teams.flatMap((item) => [item.coordinator, item.worker]).map((item) => [item.id, item]))
  const values = new Map<string, KV.Value>()
  const reads = new Map<string, number>()
  const writes = new Map<string, number>()
  const sessionReads = new Map<string, number>()
  const bump = (counter: Map<string, number>, key: string) => counter.set(key, (counter.get(key) ?? 0) + 1)
  const kv = KV.Service.of({
    get: (key) =>
      Effect.sync(() => {
        bump(reads, key)
        const value = values.get(key)
        return value === undefined ? undefined : structuredClone(value)
      }),
    set: (key, value) =>
      Effect.sync(() => {
        bump(writes, key)
        values.set(key, structuredClone(value))
      }),
    remove: () => Effect.die("unused KV.remove"),
    scan: () => Effect.die("unused KV.scan"),
  })
  const layer = Layer.mergeAll(
    Layer.succeed(KV.Service, kv),
    Layer.mock(Session.Service, {
      get: (sessionID) => {
        bump(sessionReads, sessionID)
        const session = sessions.get(sessionID)
        return session ? Effect.succeed(session) : Effect.fail(new Session.NotFoundError({ sessionID }))
      },
      // Layer.mock requires nested service objects; approve never reverts.
      revert: {
        stage: () => Effect.die("unused Session.revert.stage"),
        clear: () => Effect.die("unused Session.revert.clear"),
        commit: () => Effect.die("unused Session.revert.commit"),
      },
    }),
  )
  // Workflow keys end with the coordinator session ID; worker sessions never own workflow state.
  const count = (counter: Map<string, number>, coordinatorID: string) =>
    [...counter.entries()].filter(([key]) => key.endsWith(`:${coordinatorID}`)).reduce((sum, [, n]) => sum + n, 0)
  return {
    kv,
    seed: (coordinatorID: Session.ID, state: HerdrWorkflow.State) =>
      HerdrWorkflowEngine.save(kv, coordinatorID, state).pipe(
        Effect.andThen(
          Effect.sync(() => {
            reads.clear()
            writes.clear()
          }),
        ),
      ),
    reads: (coordinatorID: string) => count(reads, coordinatorID),
    writes: (coordinatorID: string) => count(writes, coordinatorID),
    sessionReads: (sessionID: string) => sessionReads.get(sessionID) ?? 0,
    herdr: makeHerdr.pipe(Effect.provide(layer)),
  }
}

// Holds coordinatorID's shared permit until `release` completes, running `whileHeld` first.
const hold = Effect.fn(function* (coordinatorID: string, whileHeld: Effect.Effect<void> = Effect.void) {
  const held = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  const fiber = yield* HerdrWorkflowEngine.withCoordinatorLock(
    coordinatorID,
    Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.andThen(whileHeld)),
  ).pipe(Effect.forkChild({ startImmediately: true }))
  yield* Deferred.await(held)
  return {
    release: Deferred.succeed(release, undefined).pipe(Effect.andThen(Fiber.join(fiber))),
  }
})

describe("Herdr approve coordinator lock", () => {
  it.live("waits for the coordinator permit before loading state while other coordinators proceed", () =>
    Effect.gen(function* () {
      const a = team("a")
      const b = team("b")
      const test = fixture([a, b])
      const herdr = yield* test.herdr
      const plan = agreed(submitted(undefined, [pkg("1.1.1.1")]))
      yield* test.seed(a.coordinator.id, plan)
      yield* test.seed(b.coordinator.id, plan)

      const holder = yield* hold(a.coordinator.id)
      const approving = yield* herdr.approve(a.worker.id).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.yieldNow
      // The worker session was resolved outside the lock against the coordinator's key, but no state was touched.
      expect(test.sessionReads(a.worker.id)).toBe(1)
      expect(test.reads(a.coordinator.id)).toBe(0)
      expect(test.writes(a.coordinator.id)).toBe(0)

      const independent = yield* herdr.approve(b.worker.id).pipe(Effect.timeout("2 seconds"))
      expect(independent.state?.approved?.fingerprint).toBe(plan.fingerprint)
      expect(test.writes(b.coordinator.id)).toBe(1)
      expect(test.reads(a.coordinator.id)).toBe(0)
      expect(test.writes(a.coordinator.id)).toBe(0)

      yield* holder.release
      const approved = yield* Fiber.join(approving)
      expect(approved.state?.approved?.fingerprint).toBe(plan.fingerprint)
      expect(approved.requiredPeers).toEqual(peers)
      expect(approved.missingAgreements).toEqual([])
      expect(test.reads(a.coordinator.id)).toBe(1)
      expect(test.writes(a.coordinator.id)).toBe(1)
    }),
  )

  it.live("approves the state persisted by the permit holder without losing its update", () =>
    Effect.gen(function* () {
      const a = team("replace")
      const test = fixture([a])
      const herdr = yield* test.herdr
      const original = agreed(submitted(undefined, [pkg("1.1.1.1")]))
      const replacement = agreed(submitted(original, [pkg("1.1.1.1", "Replacement objective"), pkg("1.1.1.2")]))
      expect(replacement.fingerprint).not.toBe(original.fingerprint)
      yield* test.seed(a.coordinator.id, original)

      const holder = yield* hold(a.coordinator.id, HerdrWorkflowEngine.save(test.kv, a.coordinator.id, replacement))
      const approving = yield* herdr.approve(a.worker.id).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.yieldNow
      expect(test.reads(a.coordinator.id)).toBe(0)

      yield* holder.release
      const approved = yield* Fiber.join(approving)
      const persisted = yield* HerdrWorkflowEngine.load(test.kv, a.coordinator.id)
      expect(approved.state?.fingerprint).toBe(replacement.fingerprint)
      expect(approved.state?.approved?.fingerprint).toBe(replacement.fingerprint)
      expect(approved.state?.packages.map((item) => item.id)).toEqual(["1.1.1.1", "1.1.1.2"])
      expect(persisted?.fingerprint).toBe(replacement.fingerprint)
      expect(persisted?.approved?.fingerprint).toBe(replacement.fingerprint)
      expect(persisted).toEqual(approved.state ?? undefined)
    }),
  )

  it.live("rejects an approval missing a peer agreement and leaves persisted state unchanged", () =>
    Effect.gen(function* () {
      const a = team("invalid")
      const test = fixture([a])
      const herdr = yield* test.herdr
      const plan = agreed(submitted(undefined, [pkg("1.1.1.1")]), ["implementer"])
      yield* test.seed(a.coordinator.id, plan)
      const before = yield* HerdrWorkflowEngine.load(test.kv, a.coordinator.id)

      const error = yield* herdr.approve(a.worker.id).pipe(Effect.flip)
      expect(error._tag).toBe("InvalidRequestError")
      expect(error.message).toContain("missing reviewer")
      expect(test.writes(a.coordinator.id)).toBe(0)
      expect(yield* HerdrWorkflowEngine.load(test.kv, a.coordinator.id)).toEqual(before)
      expect(before?.approved).toBeUndefined()

      // The failed approval released its permit: a later mutation on the same coordinator still runs.
      yield* HerdrWorkflowEngine.withCoordinatorLock(a.coordinator.id, Effect.void).pipe(Effect.timeout("2 seconds"))
    }),
  )
})
