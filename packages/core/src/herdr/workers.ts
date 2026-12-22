export * as HerdrWorkers from "./workers.js"

import type { Herdr } from "@opencode/schema/herdr"
import type { Session } from "@opencode/schema/session"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Schema, type Scope } from "effect"

export class UnavailableError extends Schema.TaggedError<UnavailableError>()("HerdrWorkers.UnavailableError", {
  message: Schema.String,
}) {}

export interface Workers {
  /** The worker's Session, created on its first message. */
  readonly open: (
    coordinator: Session.Info,
    worker: Herdr.Persona,
  ) => Effect.Effect<{ readonly id: Session.ID; readonly running: boolean }, UnavailableError>
  /** Runs the messages in the worker's inbox, and reports its answer to the coordinator. */
  readonly start: (coordinator: Session.Info, worker: Herdr.Persona, id: Session.ID) => Effect.Effect<void>
}

export interface Interface {
  readonly current: Effect.Effect<Workers, UnavailableError>
  /** The herdr plugin owns worker Sessions; the runner, which it is built after, reaches them through this. */
  readonly bind: (workers: Workers) => Effect.Effect<void, never, Scope.Scope>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/HerdrWorkers") {}

const layer = Layer.sync(Service, () => {
  const bound: { workers?: Workers } = {}
  return Service.of({
    current: Effect.suspend(() =>
      bound.workers
        ? Effect.succeed(bound.workers)
        : Effect.fail(new UnavailableError({ message: "Herdr is not available" })),
    ),
    bind: (workers) =>
      Effect.acquireRelease(
        Effect.sync(() => void (bound.workers = workers)),
        () =>
          Effect.sync(() => {
            if (bound.workers === workers) bound.workers = undefined
          }),
      ),
  })
})

export const node = makeLocationNode({ service: Service, layer, deps: [] })
