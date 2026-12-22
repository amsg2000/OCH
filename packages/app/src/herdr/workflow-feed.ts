import type { HerdrWorkflowResponse } from "@opencode/client/promise"

type Listener = (workflow: HerdrWorkflowResponse) => void

const listeners = new Map<string, Set<Listener>>()

const paneOwners = new Map<string, Set<symbol>>()

const feedKey = (serverKey: string, sessionID: string) => `${serverKey}\u0000${sessionID}`

export function subscribeHerdrWorkflow(serverKey: string, sessionID: string, listener: Listener): () => void {
  const key = feedKey(serverKey, sessionID)
  const set = listeners.get(key) ?? new Set<Listener>()
  set.add(listener)
  listeners.set(key, set)

  return () => {
    set.delete(listener)

    if (set.size === 0) listeners.delete(key)
  }
}

export function publishHerdrWorkflow(serverKey: string, sessionID: string, workflow: HerdrWorkflowResponse) {
  listeners.get(feedKey(serverKey, sessionID))?.forEach((listener) => listener(workflow))
}

export function registerHerdrPoller(serverKey: string, sessionID: string): () => void {
  const key = feedKey(serverKey, sessionID)
  const owner = Symbol()
  const set = paneOwners.get(key) ?? new Set<symbol>()
  set.add(owner)
  paneOwners.set(key, set)

  return () => {
    set.delete(owner)

    if (set.size === 0) paneOwners.delete(key)
  }
}

export function hasHerdrPoller(serverKey: string, sessionID: string): boolean {
  return (paneOwners.get(feedKey(serverKey, sessionID))?.size ?? 0) > 0
}
