import type { SessionMessageInfo } from "@opencode/client/promise"
import { Option, Schema } from "effect"

const decodeRelay = Schema.decodeUnknownOption(
  Schema.Struct({
    source: Schema.Literal("herdr-relay"),
    state: Schema.Literals(["completed", "error", "cancelled"]),
    name: Schema.optional(Schema.String),
    childID: Schema.optional(Schema.String),
    translated: Schema.optional(Schema.Boolean),
    untranslated: Schema.optional(Schema.Boolean),
  }),
)

/** Where a Herdr team's coordinator session sent the user's message, for a notice that says so. */
export function relayNotice(message: SessionMessageInfo | undefined) {
  if (message?.type !== "synthetic") return

  const relay = Option.getOrUndefined(decodeRelay(message.metadata))

  if (!relay) return

  if (relay.state === "cancelled")
    return { key: "ui.sessionTimeline.notice.relayCancelled", state: relay.state } as const

  if (relay.state === "error")
    return { key: "ui.sessionTimeline.notice.relayFailed", state: relay.state, data: message.description } as const

  return {
    key: relay.untranslated ? "ui.sessionTimeline.notice.relayedUntranslated" : "ui.sessionTimeline.notice.relayed",
    state: relay.state,
    actor: relay.name,
    childID: relay.childID,
    // The English the worker received; a message sent as written is already in the user's own bubble.
    data: relay.translated ? message.description : undefined,
  } as const
}
