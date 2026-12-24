export * as HerdrActivity from "./activity.js"

import type { Herdr } from "@opencode/schema/herdr"
import type { Session } from "@opencode/schema/session"

/** What each running CLI worker is doing. It is only for the screen, so it is not stored and ends with the turn. */
const live = new Map<Session.ID, Herdr.Activity>()

export const set = (sessionID: Session.ID, activity: Herdr.Activity) => void live.set(sessionID, activity)

export const clear = (sessionID: Session.ID) => void live.delete(sessionID)

export const get = (sessionID: Session.ID) => live.get(sessionID)
