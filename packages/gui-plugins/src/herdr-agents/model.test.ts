import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import { Option, Schema } from "effect"
import type {
  ExperimentalHerdrWorkerMessageInput,
  FormField,
  HerdrLiveTerminal,
  HerdrWorkerMessageResponse,
  HerdrWorkerStatus,
  HerdrWorkflowResponse,
  SessionMessageInfo,
} from "@opencode/client/promise"
import { SessionMessage } from "@opencode/schema/session-message"
import {
  activate,
  addCustom,
  commitCustom,
  typeCustom,
  applySnapshot,
  attachTarget,
  choose,
  classify,
  coordinator,
  customChoices,
  createAgentsModel,
  draft,
  formDraft,
  formState,
  leave,
  messageText,
  origin,
  retain,
  select,
  settleReply,
  startPolling,
  startReply,
  verifiedAttachTarget,
  type State,
} from "./model"

const ACTIVATION = "0b6f8f7e-3c2a-4d1b-9a8e-1f2e3d4c5b6a"

const NEXT_ACTIVATION = "7a1c2b3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"

const isMessageID = Schema.is(SessionMessage.ID)

const terminalWorker = (terminalName: string): HerdrWorkerStatus => ({
  id: "claude",
  name: "Claude",
  engine: "claude",
  interactive: true,
  status: "working",
  terminalName,
})

const nativeWorker = (sessionID: string | undefined, status = "running"): HerdrWorkerStatus => ({
  id: "implementer",
  engine: "opencode",
  interactive: true,
  status,
  sessionID,
})

const builtInWithoutHc: HerdrWorkerStatus = {
  id: "codex",
  engine: "codex",
  interactive: false,
  status: "one-shot",
}

const customCli: HerdrWorkerStatus = {
  id: "aider",
  name: "Aider",
  engine: "custom",
  interactive: false,
  status: "one-shot",
}

// Every named worker terminal is listed live on `hc` unless the test passes the terminal inventory itself.
function response(
  workers: readonly HerdrWorkerStatus[],
  workerEpoch = 0,
  terminals: readonly HerdrLiveTerminal[] = workers.flatMap((worker) =>
    worker.terminalName ? [live(worker.terminalName)] : [],
  ),
): HerdrWorkflowResponse {
  return {
    state: { version: 1, packages: [], fingerprint: "f", agreements: [], objections: [], workerEpoch },
    hasPlan: false,
    requiredPeers: [],
    missingAgreements: [],
    objections: [],
    terminals: [...terminals],
    workers: [...workers],
    artifacts: { reports: [], answers: [], notes: [] },
  }
}

function live(name: string, state = "live"): HerdrLiveTerminal {
  return { address: `addr-${name}`, name, state, status: "working" }
}

// A load that answers only when the test settles it, recording the signal it was given.
function held() {
  const answer = Promise.withResolvers<HerdrWorkflowResponse>()
  const seen: AbortSignal[] = []

  const load = (signal: AbortSignal) => {
    seen.push(signal)

    return answer.promise
  }

  return { answer, seen, load }
}

// A team at the given activation and worker epoch, after its snapshot arrived.
function loaded(
  state: State,
  key: string,
  sessionID: string,
  workers: readonly HerdrWorkerStatus[],
  epoch = 0,
  activation: string | undefined = ACTIVATION,
) {
  const active = activate(state, key, sessionID, activation)

  return applySnapshot(active, key, sessionID, { activation, response: response(workers, epoch) })
}

function delivered(input: ExperimentalHerdrWorkerMessageInput): Promise<HerdrWorkerMessageResponse> {
  return Promise.resolve({ delivered: true, duplicate: false, childSessionID: input.childSessionID })
}

describe("herdr-agents worker classification", () => {
  test("an interactive CLI on hc is attachable", () => {
    const worker = terminalWorker("hc-ses_a-claude-1")
    const state = loaded({}, "A", "ses_a", [worker])

    expect(classify(worker)).toBe("terminal")
    expect(attachTarget(state, "A", "claude")).toEqual({
      sessionID: "ses_a",
      target: "hc-ses_a-claude-1",
      title: "Claude",
    })
    expect(startReply(state, "A", "claude", "hello").start).toEqual({ ok: false, reason: "unavailable" })
  })

  test("a built-in CLI without hc is one-shot and never attaches", () => {
    const state = loaded({}, "A", "ses_a", [builtInWithoutHc])

    expect(classify(builtInWithoutHc)).toBe("one-shot")
    expect(attachTarget(state, "A", "codex")).toBeUndefined()
  })

  test("a custom CLI is one-shot and never attaches, even with an interactive flag and no terminal", () => {
    const state = loaded({}, "A", "ses_a", [customCli, { ...customCli, id: "other", interactive: true }])

    expect(classify(customCli)).toBe("one-shot")
    expect(classify({ ...customCli, interactive: true })).toBe("one-shot")
    expect(attachTarget(state, "A", "aider")).toBeUndefined()
    expect(attachTarget(state, "A", "other")).toBeUndefined()
  })

  test("a subscription CLI worker with a session takes replies and has no terminal", () => {
    const worker: HerdrWorkerStatus = {
      id: "codex",
      engine: "codex",
      interactive: true,
      status: "idle",
      sessionID: "ses_codex",
    }

    const state = loaded({}, "A", "ses_a", [worker])

    expect(classify(worker)).toBe("native")
    expect(classify({ ...worker, status: "not_started", sessionID: undefined })).toBe("native")
    expect(attachTarget(state, "A", "codex")).toBeUndefined()
    expect(startReply(state, "A", "codex", "hello").start.ok).toBe(true)
  })

  test("a native OpenCode worker takes replies and has no terminal", () => {
    const worker = nativeWorker("ses_child_1")
    const state = loaded({}, "A", "ses_a", [worker, { ...nativeWorker(undefined, "not_started"), id: "reviewer" }])

    expect(classify(worker)).toBe("native")
    expect(attachTarget(state, "A", "implementer")).toBeUndefined()
    expect(startReply(state, "A", "implementer", "go on").start.ok).toBe(true)
    // A worker that has not started has no session to reply to.
    expect(startReply(state, "A", "reviewer", "go on").start).toEqual({ ok: false, reason: "unavailable" })
  })

  test("only a coordinator session with Herdr membership has a team", () => {
    const herdr = { settings: {}, activation: ACTIVATION }

    expect(coordinator({ metadata: { herdr } })).toEqual({ activation: ACTIVATION })
    expect(coordinator({ metadata: {} })).toBeUndefined()
    expect(coordinator({ metadata: { herdr: { ...herdr, worker: "implementer" } } })).toBeUndefined()
    expect(coordinator({ parentID: "ses_parent", metadata: { herdr } })).toBeUndefined()
    expect(coordinator({ metadata: { herdr: { activation: "not-a-membership" } } })).toBeUndefined()
  })
})

describe("herdr-agents stale generations", () => {
  test("a rotated worker epoch invalidates the old terminal name and the selection", () => {
    const first = select(
      loaded({}, "A", "ses_a", [terminalWorker("term-epoch-1"), nativeWorker("ses_c1")]),
      "A",
      "implementer",
    )

    expect(first.A?.selected).toBe("implementer")
    expect(attachTarget(first, "A", "claude", "term-epoch-1")?.target).toBe("term-epoch-1")

    const rotated = applySnapshot(first, "A", "ses_a", {
      activation: ACTIVATION,
      response: response([terminalWorker("term-epoch-2"), nativeWorker("ses_c2")], 1),
    })

    expect(rotated.A?.selected).toBeUndefined()
    expect(attachTarget(rotated, "A", "claude", "term-epoch-1")).toBeUndefined()
    expect(attachTarget(rotated, "A", "claude", "term-epoch-2")?.target).toBe("term-epoch-2")
  })

  test("a worker missing from the latest snapshot never attaches", () => {
    const first = loaded({}, "A", "ses_a", [terminalWorker("term-1")])
    const removed = applySnapshot(first, "A", "ses_a", { activation: ACTIVATION, response: response([]) })

    expect(attachTarget(removed, "A", "claude", "term-1")).toBeUndefined()
    expect(attachTarget(removed, "A", "claude")).toBeUndefined()
  })

  test("a new activation clears the team at once and drops snapshots of the old one", () => {
    const first = select(
      loaded({}, "A", "ses_a", [terminalWorker("term-1"), nativeWorker("ses_c1")]),
      "A",
      "implementer",
    )

    const reactivated = activate(first, "A", "ses_a", NEXT_ACTIVATION)

    expect(reactivated.A?.workers).toEqual([])
    expect(reactivated.A?.generation).toBeUndefined()
    expect(reactivated.A?.selected).toBeUndefined()
    expect(attachTarget(reactivated, "A", "claude", "term-1")).toBeUndefined()

    // A slow answer for the old activation arrives after the rotation.
    const late = applySnapshot(reactivated, "A", "ses_a", {
      activation: ACTIVATION,
      response: response([terminalWorker("term-1")]),
    })

    expect(late).toBe(reactivated)
  })

  test("a failed reply to a reassigned worker session becomes stale, and its retry targets the live session", () => {
    const first = loaded({}, "A", "ses_a", [nativeWorker("ses_c1")])
    const started = startReply(first, "A", "implementer", "use the new API")

    if (!started.start.ok) throw new Error("the reply should start")

    const request = started.start.request
    const failed = settleReply(started.state, "A", request, { ok: false, message: "timed out" })

    expect(failed.A?.replies.implementer?.status).toBe("failed")

    // The coordinator reassigned the role: the next worker epoch has a new child session.
    const reassigned = applySnapshot(failed, "A", "ses_a", {
      activation: ACTIVATION,
      response: response([nativeWorker("ses_c2")], 1),
    })

    expect(reassigned.A?.replies.implementer?.error).toEqual({ kind: "stale" })

    const retried = startReply(reassigned, "A", "implementer", "use the new API")

    if (!retried.start.ok) throw new Error("the retry should start")

    expect(retried.start.request.childSessionID).toBe("ses_c2")
    // The old message id belonged to the old session; the live one gets a new message.
    expect(retried.start.request.messageID).not.toBe(request.messageID)
  })

  test("a reply in flight when the worker rotates stays stale when the old session rejects it", () => {
    const first = loaded({}, "A", "ses_a", [nativeWorker("ses_c1")])
    const started = startReply(first, "A", "implementer", "status?")

    if (!started.start.ok) throw new Error("the reply should start")

    const rotated = applySnapshot(started.state, "A", "ses_a", {
      activation: ACTIVATION,
      response: response([nativeWorker("ses_c2")], 1),
    })

    const rejected = settleReply(rotated, "A", started.start.request, {
      ok: false,
      message: "The implementer session is no longer the live worker of this coordinator.",
    })

    expect(rejected.A?.replies.implementer?.error).toEqual({ kind: "stale" })
  })

  test("the backend's stale child session rejection surfaces as the reply's error", async () => {
    const model = createAgentsModel()
    const message = "The implementer session is no longer the live worker of this coordinator."

    await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([nativeWorker("ses_c1")])))

    const result = await model.reply("A", "implementer", "keep going", () => Promise.reject(new Error(message)))

    expect(result.ok).toBe(true)
    expect(model.team("A")?.replies.implementer).toMatchObject({
      status: "failed",
      text: "keep going",
      childSessionID: "ses_c1",
      error: { kind: "rejected", message },
    })
  })
})

describe("herdr-agents session isolation", () => {
  test("two conversations keep their own workers, drafts, selections and replies", async () => {
    const model = createAgentsModel()
    const sent: ExperimentalHerdrWorkerMessageInput[] = []

    await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([nativeWorker("ses_a_child")])))
    await model.refresh("B", "ses_b", NEXT_ACTIVATION, () => Promise.resolve(response([nativeWorker("ses_b_child")])))

    model.draft("A", "implementer", "only for A")
    model.select("A", "implementer")

    expect(model.team("B")?.drafts.implementer).toBeUndefined()
    expect(model.team("B")?.selected).toBeUndefined()

    await model.reply("A", "implementer", "only for A", (input) => {
      sent.push(input)

      return delivered(input)
    })

    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ sessionID: "ses_a", childSessionID: "ses_a_child", text: "only for A" })
    expect(model.team("A")?.replies.implementer?.status).toBe("sent")
    expect(model.team("A")?.drafts.implementer).toBeUndefined()
    expect(model.team("B")?.replies.implementer).toBeUndefined()

    // Leaving A forgets A's open worker only.
    model.select("B", "implementer")
    model.leave("A")

    expect(model.team("A")?.selected).toBeUndefined()
    expect(model.team("B")?.selected).toBe("implementer")
  })

  test("a reply answered after the user switched conversations settles into its own conversation", async () => {
    const model = createAgentsModel()
    const answer = Promise.withResolvers<HerdrWorkerMessageResponse>()

    await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([nativeWorker("ses_a_child")])))
    await model.refresh("B", "ses_b", ACTIVATION, () => Promise.resolve(response([nativeWorker("ses_b_child")])))

    const pending = model.reply("A", "implementer", "from A", () => answer.promise)

    model.leave("A")
    answer.resolve({ delivered: true, duplicate: false, childSessionID: "ses_a_child" })
    await pending

    expect(model.team("A")?.replies.implementer?.status).toBe("sent")
    expect(model.team("B")?.replies.implementer).toBeUndefined()
  })

  test("a team keyed to another session never answers for this one", () => {
    const state = draft(loaded({}, "A", "ses_a", [nativeWorker("ses_a_child")]), "A", "implementer", "draft")
    // The same tab key now routes another coordinator session: its team starts empty.
    const moved = activate(state, "A", "ses_other", ACTIVATION)

    expect(moved.A?.sessionID).toBe("ses_other")
    expect(moved.A?.workers).toEqual([])
    expect(moved.A?.drafts).toEqual({})
    expect(startReply(moved, "A", "implementer", "draft").start).toEqual({ ok: false, reason: "missing" })
    expect(retain(moved, ["B"])).toEqual({})
    expect(leave(moved, "A")).toBe(moved)
  })

  test("a slow snapshot never replaces a newer one", async () => {
    const model = createAgentsModel()
    const slow = Promise.withResolvers<HerdrWorkflowResponse>()

    const older = model.refresh("A", "ses_a", ACTIVATION, () => slow.promise)
    await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([terminalWorker("term-2")], 2)))
    slow.resolve(response([terminalWorker("term-1")], 1))
    await older

    expect(model.attachTarget("A", "claude")?.target).toBe("term-2")
  })
})

describe("herdr-agents reply message ids", () => {
  test("a retry of the same submission reuses its valid msg_ id; a new submission gets a new one", async () => {
    const model = createAgentsModel()
    const ids: string[] = []
    const outcomes = [false, false, true, true]

    await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([nativeWorker("ses_c1")])))

    const send = (input: ExperimentalHerdrWorkerMessageInput) => {
      ids.push(input.messageID)

      return outcomes[ids.length - 1] ? delivered(input) : Promise.reject(new Error("connection lost"))
    }

    await model.reply("A", "implementer", "ship it", send)
    // Surrounding whitespace is not a different submission.
    await model.reply("A", "implementer", "  ship it  ", send)
    await model.reply("A", "implementer", "ship it", send)
    await model.reply("A", "implementer", "ship it", send)

    expect(ids).toHaveLength(4)
    ids.forEach((id) => {
      expect(id.startsWith("msg_")).toBe(true)
      expect(isMessageID(id)).toBe(true)
      expect(Option.isSome(Schema.decodeUnknownOption(SessionMessage.ID)(id))).toBe(true)
    })
    // The first three are one submission until it is delivered; the delivered reply's next one is new.
    expect(new Set(ids.slice(0, 3)).size).toBe(1)
    expect(ids[3]).not.toBe(ids[0])
  })

  test("edited text after a failure is a new submission with a new id", async () => {
    const model = createAgentsModel()
    const ids: string[] = []

    await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([nativeWorker("ses_c1")])))

    const fail = (input: ExperimentalHerdrWorkerMessageInput) => {
      ids.push(input.messageID)

      return Promise.reject(new Error("rejected"))
    }

    await model.reply("A", "implementer", "first wording", fail)
    await model.reply("A", "implementer", "second wording", fail)

    expect(ids[0]).not.toBe(ids[1])
    expect(ids.every((id) => isMessageID(id))).toBe(true)
  })

  test("a reply in flight refuses a second send, and an empty reply sends nothing", async () => {
    const model = createAgentsModel()
    const answer = Promise.withResolvers<HerdrWorkerMessageResponse>()
    const sent: string[] = []

    await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([nativeWorker("ses_c1")])))

    const pending = model.reply("A", "implementer", "one", (input) => {
      sent.push(input.messageID)

      return answer.promise
    })

    expect(await model.reply("A", "implementer", "two", delivered)).toEqual({ ok: false, reason: "busy" })
    expect(model.team("A")?.replies.implementer?.status).toBe("sending")

    answer.resolve({ delivered: true, duplicate: false, childSessionID: "ses_c1" })
    await pending

    expect(await model.reply("A", "implementer", "   ", delivered)).toEqual({ ok: false, reason: "empty" })
    expect(sent).toHaveLength(1)
  })

  test("an answer for a reply that is no longer current changes nothing", () => {
    const first = loaded({}, "A", "ses_a", [nativeWorker("ses_c1")])
    const started = startReply(first, "A", "implementer", "one")

    if (!started.start.ok) throw new Error("the reply should start")

    const settled = settleReply(started.state, "A", { ...started.start.request, messageID: "msg_other" }, { ok: true })

    expect(settled).toBe(started.state)
  })
})

describe("herdr-agents native messages", () => {
  const user = (metadata: SessionMessageInfo["metadata"], text = "hi"): SessionMessageInfo => ({
    id: "msg_1",
    type: "synthetic",
    time: { created: 0 },
    text,
    metadata,
  })

  test("user replies are told apart from coordinator and peer messages", () => {
    expect(origin(user({ herdr: { from: "user", to: "implementer", origin: "user-reply" } }))).toEqual({
      kind: "user-reply",
    })
    expect(origin(user({ herdr: { from: "user", to: "implementer", origin: "relay" } }))).toEqual({
      kind: "user-reply",
    })
    expect(origin(user({ herdr: { from: "reviewer", to: "implementer" } }))).toEqual({ kind: "peer", from: "reviewer" })
    expect(origin(user({ herdr: { from: "coordinator" } }))).toEqual({ kind: "coordinator" })
    expect(origin(user(undefined))).toEqual({ kind: "coordinator" })
    expect(origin(user({ herdr: "malformed" }))).toEqual({ kind: "coordinator" })
  })

  test("assistant text shows; empty and non-text messages are left out", () => {
    const assistant: SessionMessageInfo = {
      id: "msg_2",
      type: "assistant",
      time: { created: 0 },
      agent: "implementer",
      model: { providerID: "p", id: "m" },
      content: [
        { type: "reasoning", text: "thinking" },
        { type: "text", text: "Done." },
      ],
    }

    expect(origin(assistant)).toEqual({ kind: "worker" })
    expect(messageText(assistant)).toBe("Done.")
    expect(messageText({ ...assistant, content: [{ type: "reasoning", text: "only thoughts" }] })).toBeUndefined()
    expect(messageText(user(undefined, "task"))).toBe("task")
  })

  test("a question to a teammate shows who it is for and the reply", () => {
    type Tool = Extract<
      Extract<SessionMessageInfo, { type: "assistant" }>["content"][number],
      { readonly type: "tool" }
    >

    const input = { to: "reviewer", message: "Is it sound?" }

    const asked = (state: Tool["state"]): SessionMessageInfo => ({
      id: "msg_3",
      type: "assistant",
      time: { created: 0 },
      agent: "implementer",
      model: { providerID: "p", id: "m" },
      content: [{ type: "tool", id: "call_1", name: "herdr", time: { created: 0 }, state }],
    })

    const running = asked({ status: "running", input, metadata: {} })
    expect(origin(running)).toEqual({ kind: "question", to: "reviewer" })
    expect(messageText(running)).toBe("Is it sound?")
    expect(messageText(asked({ status: "completed", input, content: [{ type: "text", text: "Yes." }] }))).toBe(
      "Is it sound?\n\nreviewer: Yes.",
    )
  })
})

describe("herdr-agents verified attach", () => {
  test("a failed verification never attaches from the cached terminal name (F-1)", async () => {
    const model = createAgentsModel()

    await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([terminalWorker("retired-term")])))

    const check = {
      sessionID: "ses_a",
      worker: "claude",
      generation: model.team("A")?.generation,
      terminalName: "retired-term",
    }

    const verified = await model.refresh("A", "ses_a", ACTIVATION, () =>
      Promise.reject(new Error("503 Service Unavailable")),
    )

    expect(verified).toEqual({ ok: false })
    // The cached snapshot still lists the terminal, but only a verified one may open.
    expect(model.attachTarget("A", "claude", "retired-term")?.target).toBe("retired-term")
    expect(model.verifiedAttachTarget("A", check, verified)).toBeUndefined()
  })

  test("a superseded verification never attaches (F-1)", async () => {
    const model = createAgentsModel()
    const slow = Promise.withResolvers<HerdrWorkflowResponse>()

    await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([terminalWorker("term-1")])))

    const clicked = model.refresh("A", "ses_a", ACTIVATION, () => slow.promise)
    await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([terminalWorker("term-1")])))
    slow.resolve(response([terminalWorker("term-1")]))

    expect(await clicked).toEqual({ ok: false })
  })

  test("a verification that shows another generation or terminal never attaches (F-1)", async () => {
    const model = createAgentsModel()

    await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([terminalWorker("term-1")])))

    const check = {
      sessionID: "ses_a",
      worker: "claude",
      generation: model.team("A")?.generation,
      terminalName: "term-1",
    }

    const same = await model.refresh("A", "ses_a", ACTIVATION, () =>
      Promise.resolve(response([terminalWorker("term-1")])),
    )

    expect(model.verifiedAttachTarget("A", check, same)?.target).toBe("term-1")

    const rotated = await model.refresh("A", "ses_a", ACTIVATION, () =>
      Promise.resolve(response([terminalWorker("term-2")], 1)),
    )

    expect(rotated.ok).toBe(true)
    expect(model.verifiedAttachTarget("A", check, rotated)).toBeUndefined()

    const state = loaded({}, "A", "ses_a", [terminalWorker("term-3")])
    const generation = state.A?.generation ?? ""
    const renamed = { ...check, generation, terminalName: "term-2" }

    expect(verifiedAttachTarget(state, "A", renamed, { ok: true, generation })).toBeUndefined()
    expect(
      verifiedAttachTarget(state, "A", { ...renamed, sessionID: "ses_b" }, { ok: true, generation }),
    ).toBeUndefined()
  })

  test("a load of a closed conversation never overwrites the reopened conversation's snapshot (F-3)", async () => {
    const model = createAgentsModel()
    const closed = Promise.withResolvers<HerdrWorkflowResponse>()

    const old = model.refresh("A", "ses_a", ACTIVATION, () => closed.promise)
    model.retain([])
    await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([terminalWorker("term-epoch-1")], 1)))
    closed.resolve(response([terminalWorker("term-epoch-0")], 0))

    expect(await old).toEqual({ ok: false })
    expect(model.team("A")?.generation).toBe(`${ACTIVATION}:1`)
    expect(model.attachTarget("A", "claude")?.target).toBe("term-epoch-1")
    expect(model.attachTarget("A", "claude", "term-epoch-0")).toBeUndefined()
  })
})

describe("herdr-agents reply settlement scope", () => {
  test("a late success for a rotated child keeps the stale marker and the replacement draft (F-4)", async () => {
    const model = createAgentsModel()
    const answer = Promise.withResolvers<HerdrWorkerMessageResponse>()

    await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([nativeWorker("ses_c1")])))
    model.draft("A", "implementer", "old text")

    const pending = model.reply("A", "implementer", "old text", () => answer.promise)

    await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([nativeWorker("ses_c2")], 1)))
    model.draft("A", "implementer", "for the new child")
    answer.resolve({ delivered: true, duplicate: false, childSessionID: "ses_c1" })
    await pending

    expect(model.team("A")?.replies.implementer?.error).toEqual({ kind: "stale" })
    expect(model.team("A")?.replies.implementer?.status).toBe("failed")
    expect(model.team("A")?.drafts.implementer).toBe("for the new child")
  })

  test("a success keeps text the user wrote after sending (F-4)", async () => {
    const model = createAgentsModel()
    const answer = Promise.withResolvers<HerdrWorkerMessageResponse>()

    await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([nativeWorker("ses_c1")])))
    model.draft("A", "implementer", "first")

    const pending = model.reply("A", "implementer", "first", () => answer.promise)

    model.draft("A", "implementer", "second thought")
    answer.resolve({ delivered: true, duplicate: false, childSessionID: "ses_c1" })
    await pending

    expect(model.team("A")?.replies.implementer?.status).toBe("sent")
    expect(model.team("A")?.drafts.implementer).toBe("second thought")
  })
})

describe("herdr-agents worker forms (F-5)", () => {
  test("an external-only form answers true once the step is acknowledged", () => {
    const fields: FormField[] = [{ key: "login", type: "external", url: "https://example.com/login" }]
    const fresh = formState(fields, formDraft(fields))

    expect(fresh.fields.map((field) => field.key)).toEqual(["login"])
    expect(fresh.ready).toBe(false)

    const acknowledged = formState(fields, { ...formDraft(fields), acknowledged: { login: true } })

    expect(acknowledged.ready).toBe(true)
    expect(acknowledged.answer).toEqual({ login: true })
  })

  test("conditional fields show and answer only while their conditions hold, cascading", () => {
    const fields: FormField[] = [
      {
        key: "mode",
        type: "string",
        options: [
          { value: "fast", label: "Fast" },
          { value: "safe", label: "Safe" },
        ],
      },
      {
        key: "reason",
        type: "string",
        required: true,
        default: "why",
        when: [{ key: "mode", op: "eq", value: "safe" }],
      },
      { key: "depth", type: "integer", default: 3, when: [{ key: "reason", op: "neq", value: "skip" }] },
      { key: "secret", type: "string", hidden: true, default: "x" },
      { key: "confirm", type: "boolean" },
    ]

    const empty = formState(fields, formDraft(fields))

    // Unanswered `mode` makes `reason` inactive; inactive `reason` makes `depth` inactive too.
    expect(empty.fields.map((field) => field.key)).toEqual(["mode", "confirm"])
    expect(empty.answer).toEqual({ secret: "x", confirm: false })
    expect(empty.ready).toBe(true)

    const safe = formState(fields, { ...formDraft(fields), select: { mode: "safe" } })

    expect(safe.fields.map((field) => field.key)).toEqual(["mode", "reason", "depth", "confirm"])
    expect(safe.answer).toEqual({ mode: "safe", reason: "why", depth: 3, secret: "x", confirm: false })

    const cleared = formState(fields, {
      ...formDraft(fields),
      select: { mode: "safe" },
      text: { reason: "  " },
    })

    expect(cleared.missing).toEqual(["reason"])
    expect(cleared.ready).toBe(false)
    expect(cleared.answer).toEqual({ mode: "safe", secret: "x", confirm: false })
  })

  test("a multiselect condition matches a selected option", () => {
    const fields: FormField[] = [
      {
        key: "tools",
        type: "multiselect",
        options: [
          { value: "git", label: "Git" },
          { value: "npm", label: "npm" },
        ],
      },
      { key: "registry", type: "string", when: [{ key: "tools", op: "eq", value: "npm" }] },
    ]

    const draft = { ...formDraft(fields), list: { tools: ["git"] }, text: { registry: "https://r" } }

    expect(formState(fields, draft).answer).toEqual({ tools: ["git"] })
    expect(formState(fields, { ...draft, list: { tools: ["git", "npm"] } }).answer).toEqual({
      tools: ["git", "npm"],
      registry: "https://r",
    })
  })
})

describe("herdr-agents round 2 fixes", () => {
  test("a custom multiselect answer is added, submitted with presets, and removable (F-6)", () => {
    const field: FormField = {
      key: "managers",
      type: "multiselect",
      required: true,
      custom: true,
      minItems: 2,
      options: [{ value: "npm", label: "npm" }],
    }

    const fields = [field]
    const picked = addCustom(choose(formDraft(fields), "managers", "npm", true), "managers", "  pnpm ")

    expect(formState(fields, picked).answer).toEqual({ managers: ["npm", "pnpm"] })
    expect(customChoices(field, picked)).toEqual(["pnpm"])
    // Adding it again, typed with other spacing, or adding blank text changes nothing.
    expect(addCustom(picked, "managers", "pnpm")).toBe(picked)
    expect(addCustom(picked, "managers", " pnpm  ")).toBe(picked)
    expect(addCustom(picked, "managers", "   ")).toBe(picked)

    const removed = choose(picked, "managers", "pnpm", false)

    expect(formState(fields, removed).answer).toEqual({ managers: ["npm"] })
    expect(customChoices(field, removed)).toEqual([])
  })

  test("an active hidden field answers its default in field order; an inactive one does not (F-7)", () => {
    const fields: FormField[] = [
      { key: "region", type: "string", hidden: true, required: true, default: "eu" },
      { key: "zone", type: "string", default: "eu-1", when: [{ key: "region", op: "eq", value: "eu" }] },
      { key: "mode", type: "string" },
      { key: "token", type: "string", hidden: true, default: "t", when: [{ key: "mode", op: "eq", value: "safe" }] },
      { key: "retries", type: "integer", hidden: true, default: 2 },
    ]

    const state = formState(fields, formDraft(fields))

    // The hidden default is answered before `zone`, so its condition holds; `token` stays inactive.
    expect(state.answer).toEqual({ region: "eu", zone: "eu-1", retries: 2 })
    expect(state.fields.map((field) => field.key)).toEqual(["zone", "mode"])
    expect(state.ready).toBe(true)

    const safe = formState(fields, { ...formDraft(fields), text: { zone: "eu-1", mode: "safe" } })

    expect(safe.answer).toEqual({ region: "eu", zone: "eu-1", mode: "safe", token: "t", retries: 2 })
  })

  test("a slow but healthy answer lands, because a poll never supersedes a load in flight (F-8)", async () => {
    const model = createAgentsModel()
    const slow = Promise.withResolvers<HerdrWorkflowResponse>()
    const started: number[] = []

    const first = model.refresh("A", "ses_a", ACTIVATION, () => {
      started.push(1)

      return slow.promise
    })

    const skipped = await model.poll("A", "ses_a", ACTIVATION, () => {
      started.push(2)

      return Promise.resolve(response([terminalWorker("term-poll")]))
    })

    expect(skipped).toEqual({ ok: false })
    expect(started).toEqual([1])

    slow.resolve(response([terminalWorker("term-slow")]))

    expect((await first).ok).toBe(true)
    expect(model.attachTarget("A", "claude")?.target).toBe("term-slow")

    // Once nothing waits, the next poll loads again.
    const next = await model.poll("A", "ses_a", ACTIVATION, () => Promise.resolve(response([terminalWorker("term-3")])))

    expect(next.ok).toBe(true)
    expect(model.attachTarget("A", "claude")?.target).toBe("term-3")
  })

  test("a poll never supersedes an attach click's verification (F-8)", async () => {
    const model = createAgentsModel()
    const verification = Promise.withResolvers<HerdrWorkflowResponse>()

    await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([terminalWorker("term-1")])))

    const clicked = model.refresh("A", "ses_a", ACTIVATION, () => verification.promise)

    expect(await model.poll("A", "ses_a", ACTIVATION, () => Promise.resolve(response([])))).toEqual({ ok: false })

    verification.resolve(response([terminalWorker("term-1")]))

    expect((await clicked).ok).toBe(true)
  })

  test("a poll after a conversation closed and reopened is not blocked by the closed one's load (F-8)", async () => {
    const model = createAgentsModel()
    const closed = Promise.withResolvers<HerdrWorkflowResponse>()

    const old = model.refresh("A", "ses_a", ACTIVATION, () => closed.promise)
    model.retain([])

    const reopened = await model.poll("A", "ses_a", ACTIVATION, () =>
      Promise.resolve(response([terminalWorker("term-new")])),
    )

    expect(reopened.ok).toBe(true)
    closed.resolve(response([terminalWorker("term-old")]))
    expect(await old).toEqual({ ok: false })
    expect(model.attachTarget("A", "claude")?.target).toBe("term-new")
  })
})

describe("herdr-agents live terminal inventory", () => {
  test("a CLI whose terminal is not listed live, or that has not started, never attaches", () => {
    const named = terminalWorker("hc-ses_a-claude-1")
    const notStarted = { ...terminalWorker("hc-ses_a-gemini-1"), id: "gemini", status: "not_started" }
    const exited = { ...terminalWorker("hc-ses_a-codex-1"), id: "codex" }

    // The backend names each terminal: `claude`'s is live, `codex`'s exited, and `gemini` has not started although a
    // terminal under its name is listed.
    const state = loaded({}, "A", "ses_a", [named, notStarted, exited], 0)

    const inventory = applySnapshot(state, "A", "ses_a", {
      activation: ACTIVATION,
      response: response([named, notStarted, exited], 0, [
        live("hc-ses_a-claude-1"),
        live("hc-ses_a-gemini-1"),
        live("hc-ses_a-codex-1", "exited"),
      ]),
    })

    expect(classify(notStarted)).toBe("terminal")
    expect(inventory.A?.liveTerminals).toEqual(["hc-ses_a-claude-1", "hc-ses_a-gemini-1"])
    expect(attachTarget(inventory, "A", "claude")?.target).toBe("hc-ses_a-claude-1")
    expect(attachTarget(inventory, "A", "gemini")).toBeUndefined()
    expect(attachTarget(inventory, "A", "codex")).toBeUndefined()

    const missing = applySnapshot(inventory, "A", "ses_a", {
      activation: ACTIVATION,
      response: response([named], 0, []),
    })

    expect(attachTarget(missing, "A", "claude")).toBeUndefined()
  })

  test("a click-time snapshot without the live terminal refuses, with the same name, epoch and activation", async () => {
    const model = createAgentsModel()
    const worker = terminalWorker("hc-ses_a-claude-1")

    await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([worker], 3)))

    const check = {
      sessionID: "ses_a",
      worker: "claude",
      generation: model.team("A")?.generation,
      terminalName: "hc-ses_a-claude-1",
    }

    expect(model.attachTarget("A", "claude")?.target).toBe("hc-ses_a-claude-1")

    // The control: a verification that still lists the terminal live attaches.
    const listed = await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([worker], 3)))

    expect(listed.ok).toBe(true)
    expect(model.verifiedAttachTarget("A", check, listed)?.target).toBe("hc-ses_a-claude-1")

    const removed = await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([worker], 3, [])))

    expect(removed).toEqual({ ok: true, generation: `${ACTIVATION}:3` })
    expect(model.verifiedAttachTarget("A", check, removed)).toBeUndefined()

    const exited = await model.refresh("A", "ses_a", ACTIVATION, () =>
      Promise.resolve(response([worker], 3, [live("hc-ses_a-claude-1", "exited")])),
    )

    expect(exited).toEqual({ ok: true, generation: `${ACTIVATION}:3` })
    expect(model.verifiedAttachTarget("A", check, exited)).toBeUndefined()
  })
})

describe("herdr-agents pane-scoped loads (F-8)", () => {
  test("a closed pane's load is cancelled: it never blocks later polls, applies late data or marks failure", async () => {
    const model = createAgentsModel()
    const old = held()
    const pane = new AbortController()

    const closing = model.refresh("A", "ses_a", ACTIVATION, old.load, pane.signal)
    pane.abort()

    expect(old.seen[0]?.aborted).toBe(true)
    expect(await closing).toEqual({ ok: false })
    expect(model.team("A")?.failed).toBe(false)

    // The reopened pane's first poll is not skipped, although the old request never settled.
    const reopened = await model.poll("A", "ses_a", ACTIVATION, () =>
      Promise.resolve(response([terminalWorker("term-new")])),
    )

    expect(reopened.ok).toBe(true)

    const next = await model.poll("A", "ses_a", ACTIVATION, () =>
      Promise.resolve(response([terminalWorker("term-next")])),
    )

    expect(next.ok).toBe(true)

    old.answer.resolve(response([terminalWorker("term-old")]))
    await Promise.resolve()

    expect(model.attachTarget("A", "claude")?.target).toBe("term-next")
    expect(model.team("A")?.failed).toBe(false)
  })

  test("a closed pane's rejected load never marks the team failed", async () => {
    const model = createAgentsModel()
    const pane = new AbortController()

    await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([terminalWorker("term-1")])))

    const closing = model.refresh(
      "A",
      "ses_a",
      ACTIVATION,
      (signal) =>
        new Promise<HerdrWorkflowResponse>((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(new Error("aborted"))),
        ),
      pane.signal,
    )

    pane.abort()

    expect(await closing).toEqual({ ok: false })
    expect(model.team("A")?.failed).toBe(false)
    expect(model.attachTarget("A", "claude")?.target).toBe("term-1")
  })

  test("an explicit refresh aborts a background poll in flight without marking failure", async () => {
    const model = createAgentsModel()
    const background = held()

    await model.refresh("A", "ses_a", ACTIVATION, () => Promise.resolve(response([terminalWorker("term-1")])))

    const polled = model.poll("A", "ses_a", ACTIVATION, background.load)

    const clicked = await model.refresh("A", "ses_a", ACTIVATION, () =>
      Promise.resolve(response([terminalWorker("term-2")], 1)),
    )

    expect(background.seen[0]?.aborted).toBe(true)
    expect(await polled).toEqual({ ok: false })
    expect(clicked.ok).toBe(true)

    background.answer.resolve(response([terminalWorker("term-stale")]))
    await Promise.resolve()

    expect(model.team("A")?.failed).toBe(false)
    expect(model.attachTarget("A", "claude")?.target).toBe("term-2")

    // The sequential loop's next poll runs, since nothing is in flight.
    expect(
      (await model.poll("A", "ses_a", ACTIVATION, () => Promise.resolve(response([terminalWorker("term-3")], 1)))).ok,
    ).toBe(true)
  })

  test("a pane already closed loads nothing", async () => {
    const model = createAgentsModel()
    const pane = new AbortController()
    const calls: AbortSignal[] = []
    pane.abort()

    const result = await model.refresh(
      "A",
      "ses_a",
      ACTIVATION,
      (signal) => {
        calls.push(signal)

        return Promise.resolve(response([]))
      },
      pane.signal,
    )

    expect(result).toEqual({ ok: false })
    expect(calls).toEqual([])
    expect(model.team("A")?.failed).toBe(false)
  })
})

describe("herdr-agents reply settlement request scope (F-4)", () => {
  test("an answer for another child session or message settles nothing", () => {
    const first = loaded({}, "A", "ses_a", [nativeWorker("ses_c1")])
    const started = startReply(first, "A", "implementer", "one")

    if (!started.start.ok) throw new Error("the reply should start")

    const request = started.start.request

    expect(settleReply(started.state, "A", { ...request, childSessionID: "ses_c2" }, { ok: true })).toBe(started.state)
    expect(settleReply(started.state, "A", { ...request, sessionID: "ses_b" }, { ok: true })).toBe(started.state)
    expect(settleReply(started.state, "A", request, { ok: true }).A?.replies.implementer?.status).toBe("sent")
  })
})

describe("herdr-agents form answer rules", () => {
  test("an external step needs an explicit acknowledgement before the form is ready", () => {
    const fields: FormField[] = [
      { key: "approve", type: "external", url: "https://example.com/approve" },
      { key: "note", type: "string" },
    ]

    expect(formState(fields, formDraft(fields))).toMatchObject({ answer: { approve: true }, ready: false })
    expect(formState(fields, { ...formDraft(fields), acknowledged: { approve: true } })).toMatchObject({
      answer: { approve: true },
      ready: true,
    })
  })

  test("an active hidden empty-list default is answered and activates a required neq field", () => {
    const fields: FormField[] = [
      {
        key: "selected",
        type: "multiselect",
        hidden: true,
        default: [],
        options: [
          { value: "manual", label: "Manual" },
          { value: "auto", label: "Auto" },
        ],
      },
      { key: "region", type: "string", required: true, when: [{ key: "selected", op: "neq", value: "manual" }] },
    ]

    const empty = formState(fields, formDraft(fields))

    expect(empty.fields.map((field) => field.key)).toEqual(["region"])
    expect(empty.missing).toEqual(["region"])
    expect(empty.ready).toBe(false)
    expect(empty.answer).toEqual({ selected: [] })

    const answered = formState(fields, { ...formDraft(fields), text: { region: "eu" } })

    expect(answered.ready).toBe(true)
    expect(answered.answer).toEqual({ selected: [], region: "eu" })
  })

  test("the opposite condition leaves the dependent field and its inactive hidden defaults out", () => {
    const fields: FormField[] = [
      {
        key: "selected",
        type: "multiselect",
        hidden: true,
        default: [],
        options: [{ value: "manual", label: "Manual" }],
      },
      { key: "region", type: "string", required: true, when: [{ key: "selected", op: "eq", value: "manual" }] },
      {
        key: "zone",
        type: "string",
        hidden: true,
        default: "z1",
        when: [{ key: "selected", op: "eq", value: "manual" }],
      },
      { key: "retries", type: "number", hidden: true, default: 2, when: [{ key: "region", op: "eq", value: "eu" }] },
      { key: "tier", type: "string", hidden: true, default: "gold" },
    ]

    const state = formState(fields, formDraft(fields))

    expect(state.fields).toEqual([])
    expect(state.answer).toEqual({ selected: [], tier: "gold" })
    expect(state.ready).toBe(true)
  })

  test("an exact preset value with spaces is selected and removed exactly in a multiselect", () => {
    const field: FormField = {
      key: "preset",
      type: "multiselect",
      required: true,
      options: [{ value: " qa ", label: "QA environment" }],
    }

    const fields = [field]
    const picked = choose(formDraft(fields), "preset", " qa ", true)

    expect(formState(fields, picked).answer).toEqual({ preset: [" qa "] })
    // No custom row duplicates the preset under a trimmed name.
    expect(customChoices(field, picked)).toEqual([])

    const removed = choose(picked, "preset", " qa ", false)

    expect(removed.list.preset).toEqual([])
    expect(formState(fields, removed)).toMatchObject({ answer: {}, missing: ["preset"], ready: false })
  })

  test("a closed string select keeps the preset value exactly; an open text field is trimmed", () => {
    const fields: FormField[] = [
      { key: "env", type: "string", required: true, options: [{ value: " qa ", label: "QA" }] },
      { key: "label", type: "string", custom: true, options: [{ value: "x", label: "X" }] },
      { key: "note", type: "string" },
    ]

    const state = formState(fields, {
      ...formDraft(fields),
      select: { env: " qa " },
      text: { label: "  mine ", note: " hi " },
    })

    expect(state.answer).toEqual({ env: " qa ", label: "mine", note: "hi" })

    // No selection is no answer.
    const cleared = formState(fields, { ...formDraft(fields), select: {} })

    expect(cleared.missing).toEqual(["env"])
  })

  test("a custom multiselect entry is trimmed when typed and removed exactly", () => {
    const field: FormField = {
      key: "tools",
      type: "multiselect",
      custom: true,
      options: [{ value: "npm", label: "npm" }],
    }

    const fields = [field]
    const added = addCustom(choose(formDraft(fields), "tools", "npm", true), "tools", "  pnpm  ")

    expect(formState(fields, added).answer).toEqual({ tools: ["npm", "pnpm"] })
    expect(customChoices(field, added)).toEqual(["pnpm"])
    expect(formState(fields, choose(added, "tools", "pnpm", false)).answer).toEqual({ tools: ["npm"] })
  })

  test("non-finite numeric input is unanswered, never NaN or Infinity", () => {
    const fields: FormField[] = [
      { key: "count", type: "integer", required: true },
      { key: "ratio", type: "number" },
    ]

    const state = formState(fields, { ...formDraft(fields), number: { count: "1e999", ratio: "abc" } })

    expect(state.answer).toEqual({})
    expect(state.missing).toEqual(["count"])
    expect(state.ready).toBe(false)

    const valid = formState(fields, { ...formDraft(fields), number: { count: " 4 ", ratio: "0.5" } })

    expect(valid.answer).toEqual({ count: 4, ratio: 0.5 })
  })
})

describe("herdr-agents form field checks (F-11)", () => {
  const ready = (fields: FormField[], draft: Partial<ReturnType<typeof formDraft>>) =>
    formState(fields, { ...formDraft(fields), ...draft })

  test("a multiselect below minItems or above maxItems is not ready", () => {
    const fields: FormField[] = [
      {
        key: "tools",
        type: "multiselect",
        required: true,
        minItems: 2,
        maxItems: 2,
        custom: true,
        options: [{ value: "npm", label: "npm" }],
      },
    ]

    expect(ready(fields, { list: { tools: ["npm"] } })).toMatchObject({ invalid: ["tools"], ready: false })
    expect(ready(fields, { list: { tools: ["npm", "pnpm"] } })).toMatchObject({ invalid: [], ready: true })
    expect(ready(fields, { list: { tools: ["npm", "pnpm", "yarn"] } })).toMatchObject({ ready: false })
  })

  test("numbers outside their bounds and fractional integers are not ready", () => {
    const fields: FormField[] = [
      { key: "count", type: "integer", minimum: 1, maximum: 5 },
      { key: "ratio", type: "number", minimum: 0.5 },
    ]

    expect(ready(fields, { number: { count: "0" } })).toMatchObject({ invalid: ["count"], ready: false })
    expect(ready(fields, { number: { count: "6" } })).toMatchObject({ invalid: ["count"], ready: false })
    expect(ready(fields, { number: { count: "2.5" } })).toMatchObject({ invalid: ["count"], ready: false })
    expect(ready(fields, { number: { ratio: "0.25" } })).toMatchObject({ invalid: ["ratio"], ready: false })
    expect(ready(fields, { number: { count: "3", ratio: "0.5" } })).toMatchObject({
      answer: { count: 3, ratio: 0.5 },
      ready: true,
    })
  })

  test("strings follow length, pattern and format rules", () => {
    const check = (field: FormField, value: string) => ready([field], { text: { [field.key]: value } }).ready

    expect(check({ key: "mail", type: "string", format: "email" }, "not-an-email")).toBe(false)
    expect(check({ key: "mail", type: "string", format: "email" }, "a@b.co")).toBe(true)
    expect(check({ key: "site", type: "string", format: "uri" }, "no scheme")).toBe(false)
    expect(check({ key: "site", type: "string", format: "uri" }, "https://example.com")).toBe(true)
    expect(check({ key: "day", type: "string", format: "date" }, "2026-02-30")).toBe(false)
    expect(check({ key: "day", type: "string", format: "date" }, "2026-02-28")).toBe(true)
    expect(check({ key: "at", type: "string", format: "date-time" }, "soon")).toBe(false)
    expect(check({ key: "code", type: "string", pattern: "^[A-Z]{3}$" }, "abc")).toBe(false)
    expect(check({ key: "code", type: "string", pattern: "^[A-Z]{3}$" }, "ABC")).toBe(true)
    expect(check({ key: "code", type: "string", pattern: "(" }, "anything")).toBe(false)
    expect(check({ key: "name", type: "string", minLength: 3 }, "ab")).toBe(false)
    expect(check({ key: "name", type: "string", maxLength: 3 }, "abcd")).toBe(false)
  })

  test("an invalid active hidden default keeps the form from being ready", () => {
    const fields: FormField[] = [{ key: "count", type: "integer", hidden: true, default: 0, minimum: 1 }]

    expect(formState(fields, formDraft(fields))).toMatchObject({
      answer: { count: 0 },
      invalid: ["count"],
      ready: false,
    })
  })
})

describe("herdr-agents explicit empty preset (F-12)", () => {
  const fields: FormField[] = [
    {
      key: "env",
      type: "string",
      options: [
        { value: "", label: "None" },
        { value: "prod", label: "Production" },
      ],
    },
    { key: "reason", type: "string", required: true, when: [{ key: "env", op: "eq", value: "" }] },
  ]

  test("no selection is unanswered and keeps the dependent field inactive", () => {
    const state = formState(fields, formDraft(fields))

    expect(formDraft(fields).select).toEqual({})
    expect(state.answer).toEqual({})
    expect(state.fields.map((field) => field.key)).toEqual(["env"])
    expect(state.ready).toBe(true)
  })

  test("an explicitly picked empty preset is answered and activates its dependent field", () => {
    const picked = formState(fields, { ...formDraft(fields), select: { env: "" } })

    expect(picked.answer).toEqual({ env: "" })
    expect(picked.fields.map((field) => field.key)).toEqual(["env", "reason"])
    expect(picked.missing).toEqual(["reason"])
    expect(picked.ready).toBe(false)

    const answered = formState(fields, { ...formDraft(fields), select: { env: "" }, text: { reason: "testing" } })

    expect(answered).toMatchObject({ answer: { env: "", reason: "testing" }, ready: true })
  })

  test("an empty preset default starts selected; a required closed select rejects the empty value", () => {
    const withDefault: FormField[] = [
      {
        key: "env",
        type: "string",
        default: "",
        options: [
          { value: "", label: "None" },
          { value: "prod", label: "Production" },
        ],
      },
    ]

    expect(formDraft(withDefault).select).toEqual({ env: "" })

    const required: FormField[] = [
      { key: "env", type: "string", required: true, options: [{ value: "", label: "None" }] },
    ]

    expect(formState(required, { ...formDraft(required), select: { env: "" } })).toMatchObject({
      invalid: ["env"],
      ready: false,
    })
  })
})

describe("herdr-agents round 5 fixes", () => {
  test("typed custom text lives in the draft until it is added, trimmed (F-10)", () => {
    const field: FormField = {
      key: "tools",
      type: "multiselect",
      custom: true,
      options: [{ value: "npm", label: "npm" }],
    }

    const fields = [field]
    const typed = typeCustom(formDraft(fields), "tools", "  pnpm ")

    // A card remounted from this draft shows the same text, and nothing is selected yet.
    expect(typed.entry.tools).toBe("  pnpm ")
    expect(formState(fields, typed).answer).toEqual({})

    const added = commitCustom(typed, "tools")

    expect(added.entry.tools).toBe("")
    expect(formState(fields, added).answer).toEqual({ tools: ["pnpm"] })
    expect(commitCustom(typeCustom(added, "tools", "   "), "tools").list).toEqual(added.list)
  })

  test("an active hidden required field without a default is missing; an inactive one is not (F-11)", () => {
    const fields: FormField[] = [
      { key: "mode", type: "string" },
      { key: "token", type: "string", hidden: true, required: true },
      { key: "secret", type: "string", hidden: true, required: true, when: [{ key: "mode", op: "eq", value: "safe" }] },
    ]

    const state = formState(fields, { ...formDraft(fields), text: { mode: "fast" } })

    expect(state.missing).toEqual(["token"])
    expect(state.fields.map((field) => field.key)).toEqual(["mode"])
    expect(state.ready).toBe(false)
  })

  test("numeric bounds reject only what core rejects: a NaN bound accepts every finite answer (F-11)", () => {
    const check = (field: FormField, text: string) =>
      formState([field], { ...formDraft([field]), number: { [field.key]: text } })

    expect(check({ key: "n", type: "number", maximum: "NaN" }, "1")).toMatchObject({ answer: { n: 1 }, ready: true })
    expect(check({ key: "n", type: "number", minimum: "NaN" }, "1")).toMatchObject({ ready: true })
    expect(check({ key: "n", type: "number", maximum: "Infinity" }, "1e300")).toMatchObject({ ready: true })
    expect(check({ key: "n", type: "number", maximum: "-Infinity" }, "1")).toMatchObject({
      invalid: ["n"],
      ready: false,
    })
    expect(check({ key: "n", type: "number", maximum: 5 }, "5")).toMatchObject({ ready: true })
    expect(check({ key: "n", type: "number", maximum: 5 }, "5.5")).toMatchObject({ ready: false })
  })
})

describe("herdr-agents poll loop", () => {
  afterEach(() => jest.useRealTimers())

  // The loop follows each load through its promise, so a few microtasks pass before the next timer is set.
  const flush = async () => {
    for (const _ of Array.from({ length: 5 })) await Promise.resolve()
  }

  test("every settled load, failed ones included, reports and schedules one more; no abort handlers pile up", async () => {
    jest.useFakeTimers()
    const signals: AbortSignal[] = []
    const seen = { next: 0, settled: 0 }

    const stop = startPolling({
      interval: () => 3000,
      first: (signal) => {
        signals.push(signal)
        spyOn(signal, "addEventListener")

        return Promise.resolve({ ok: true, generation: "g" })
      },
      next: (signal) => {
        signals.push(signal)
        seen.next += 1

        return Promise.resolve({ ok: false })
      },
      settled: () => {
        seen.settled += 1
      },
    })

    await flush()
    expect(seen).toEqual({ next: 0, settled: 1 })

    for (const round of [1, 2, 3, 4, 5]) {
      // Nothing runs before the interval is over, and then exactly one load does.
      jest.advanceTimersByTime(2999)
      await flush()
      expect(seen).toEqual({ next: round - 1, settled: round })
      jest.advanceTimersByTime(1)
      await flush()
      expect(seen).toEqual({ next: round, settled: round + 1 })
    }

    expect(new Set(signals).size).toBe(1)
    expect(signals[0]?.addEventListener).toHaveBeenCalledTimes(0)

    // Stopped between two polls: the waiting timer never loads or reports again.
    stop()
    expect(signals[0]?.aborted).toBe(true)
    jest.advanceTimersByTime(6000)
    await flush()
    expect(seen).toEqual({ next: 5, settled: 6 })
  })

  test("a loop stopped while a load waits neither reports nor schedules when it answers", async () => {
    jest.useFakeTimers()
    const slow = Promise.withResolvers<{ ok: false }>()
    const seen = { next: 0, settled: 0 }

    const stop = startPolling({
      interval: () => 3000,
      first: () => slow.promise,
      next: () => {
        seen.next += 1

        return Promise.resolve({ ok: false })
      },
      settled: () => {
        seen.settled += 1
      },
    })

    stop()
    slow.resolve({ ok: false })
    await flush()
    jest.advanceTimersByTime(6000)
    await flush()
    expect(seen).toEqual({ next: 0, settled: 0 })
  })
})
