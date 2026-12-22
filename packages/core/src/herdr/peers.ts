export * as HerdrPeers from "./peers.js"

import type { Session } from "@opencode/schema/session"

/** Ends an exchange the team would otherwise continue without the user. */
export const maxMessages = 20

const counts = new Map<string, number>()
const waiting = new Map<Session.ID, readonly Session.ID[]>()

/** The coordinator started a new exchange, so its team may message each other again. */
export const reset = (coordinator: Session.ID) => void counts.set(coordinator, 0)

export const release = (coordinator: string) => void counts.delete(coordinator)

/** Counts one message between two workers; false once the team used up its limit. */
export function take(coordinator: Session.ID) {
  const used = (counts.get(coordinator) ?? 0) + 1
  if (used > maxMessages) return false
  counts.set(coordinator, used)
  return true
}

/**
 * Records that `from` waits for `to` to answer. Undefined when `to` already waits, directly or through others, for
 * `from`: both would wait forever. Otherwise returns how to end the wait.
 */
export function wait(from: Session.ID, to: Session.ID) {
  if (waitsFor(to, from)) return
  waiting.set(from, [...(waiting.get(from) ?? []), to])
  return () => {
    const current = waiting.get(from) ?? []
    const rest = current.toSpliced(current.indexOf(to), 1)
    if (rest.length === 0) return void waiting.delete(from)
    waiting.set(from, rest)
  }
}

// `wait` keeps the waits free of cycles, so this ends.
const waitsFor = (from: Session.ID, to: Session.ID): boolean =>
  from === to || (waiting.get(from) ?? []).some((next) => waitsFor(next, to))
