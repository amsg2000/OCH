import { createSignal } from "solid-js"
import { Option, Schema } from "effect"
import type {
  ExperimentalHerdrWorkerMessageInput,
  FormField,
  FormWhen,
  HerdrWorkerMessageResponse,
  HerdrWorkerStatus,
  HerdrWorkflowResponse,
  SessionInfo,
  SessionMessageInfo,
} from "@opencode/client/promise"
import { Herdr } from "@opencode/schema/herdr"
import { SessionMessage } from "@opencode/schema/session-message"

/**
 * How the pane reaches a worker.
 * - `terminal`: an interactive CLI on OpenCode's managed `hc` core; its terminal can be attached.
 * - `native`: a worker session, of an OpenCode model or a subscription CLI; its messages, requests and replies show in
 *   the pane.
 * - `one-shot`: a CLI that runs once per task (a custom CLI).
 */
export type WorkerKind = "terminal" | "native" | "one-shot"

/** Why a reply was not sent, or why the backend refused it. */
export type ReplyError =
  /** The worker's session changed (reassignment, a new activation or worker epoch) after the reply was written. */
  | { readonly kind: "stale" }
  /** The backend, or the connection to it, refused the reply. */
  | { readonly kind: "rejected"; readonly message: string }

/** The one reply the user is sending, or last sent, to a native worker. */
export interface Reply {
  /** The worker session the reply targets: the worker's `sessionID` when it was written. */
  readonly childSessionID: string
  /** The team generation the reply was written in. */
  readonly generation: string
  /** Stable across retries of this submission, so the backend delivers it at most once. */
  readonly messageID: SessionMessage.ID
  readonly text: string
  readonly status: "sending" | "failed" | "sent"
  readonly error?: ReplyError
}

/** One coordinator session's team, as the latest backend snapshot shows it. */
export interface Team {
  /** The coordinator session's id on its server. */
  readonly sessionID: string
  /** The coordinator's team activation as the session metadata names it. */
  readonly activation: string | undefined
  /**
   * `${activation}:${workerEpoch}` of the snapshot `workers` comes from; undefined until the first snapshot of this
   * activation arrives, while `workers` is empty.
   */
  readonly generation: string | undefined
  readonly workers: readonly HerdrWorkerStatus[]
  /**
   * The names of the terminals the latest snapshot lists as live on OpenCode's managed `hc` core. A worker's terminal
   * name alone does not mean its terminal runs: the backend names it before the terminal exists.
   */
  readonly liveTerminals: readonly string[]
  /** The worker whose details are open. */
  readonly selected: string | undefined
  /** Unsent reply text, by worker id. */
  readonly drafts: Readonly<Record<string, string>>
  /** The current reply, by worker id. */
  readonly replies: Readonly<Record<string, Reply>>
  /** Why the latest snapshot failed, while no newer one arrived. */
  readonly failed: boolean
}

/** Teams by `SessionRef.key`, so two conversations never share state. */
export type State = Readonly<Record<string, Team>>

/** The `hc attach` the terminal plugin opens for a worker. */
export interface AttachTarget {
  readonly sessionID: string
  readonly target: string
  readonly title: string
}

/** What a reply attempt sends, or why nothing was sent. */
export type ReplyStart =
  | { readonly ok: true; readonly request: ExperimentalHerdrWorkerMessageInput }
  | { readonly ok: false; readonly reason: "missing" | "unavailable" | "empty" | "busy" }

/** A loaded workflow snapshot, with the activation it was requested for. */
export interface Snapshot {
  readonly activation: string | undefined
  readonly response: HerdrWorkflowResponse
}

/** How the backend answered a reply. */
export type ReplyOutcome = { readonly ok: true } | { readonly ok: false; readonly message: string }

const decodeMembership = Schema.decodeUnknownOption(Herdr.Membership)

const HerdrOrigin = Schema.Struct({
  from: Schema.optional(Schema.String),
})

const decodeOrigin = Schema.decodeUnknownOption(HerdrOrigin)

/**
 * The team of a Herdr coordinator session: its activation, or undefined for a session that is not a coordinator (no
 * membership, or a worker's own session).
 */
export function coordinator(info: Pick<SessionInfo, "parentID" | "metadata"> | undefined) {
  if (!info || info.parentID || info.metadata?.herdr === undefined) return

  const member = Option.getOrUndefined(decodeMembership(info.metadata.herdr))

  if (!member || member.worker) return

  return { activation: member.activation }
}

export function classify(worker: HerdrWorkerStatus): WorkerKind {
  if (worker.engine === "opencode") return "native"

  if (worker.engine === "custom" || !worker.interactive) return "one-shot"

  return worker.terminalName ? "terminal" : "native"
}

/**
 * Where a native worker's message came from, for its label.
 * - `user-reply`: the user's words, sent from this pane or relayed from the coordinator's conversation.
 * - `peer`: another team member; `from` names it.
 * - `coordinator`: the coordinator's task or message.
 * - `worker`: the worker's own answer.
 * - `question`: what the worker asked a teammate, with the reply; `to` names the teammate.
 */
export type Origin =
  | { readonly kind: "user-reply" | "coordinator" | "worker" }
  | { readonly kind: "peer"; readonly from: string }
  | { readonly kind: "question"; readonly to: string }

/** Where a native worker's message came from; undefined for messages the pane leaves out. */
export function origin(message: SessionMessageInfo): Origin | undefined {
  if (message.type === "assistant") {
    const asked = questions(message)[0]

    return asked && !hasText(message) ? { kind: "question", to: asked.to } : { kind: "worker" }
  }

  if (message.type !== "user" && message.type !== "synthetic") return

  const herdr = Option.getOrUndefined(decodeOrigin(message.metadata?.herdr))

  if (herdr?.from === "user") return { kind: "user-reply" }

  if (herdr?.from && herdr.from !== "coordinator") return { kind: "peer", from: herdr.from }

  return { kind: "coordinator" }
}

/** The text a native worker's message shows; undefined for messages the pane leaves out. */
export function messageText(message: SessionMessageInfo) {
  if (message.type === "user" || message.type === "synthetic") return message.text

  if (message.type !== "assistant") return

  if (hasText(message)) return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")

  const asked = questions(message)[0]

  return asked && (asked.reply === undefined ? asked.message : `${asked.message}\n\n${asked.to}: ${asked.reply}`)
}

type AssistantMessage = Extract<SessionMessageInfo, { type: "assistant" }>

const hasText = (message: AssistantMessage) =>
  message.content.some((part) => part.type === "text" && part.text.trim() !== "")

const decodeQuestion = Schema.decodeUnknownOption(Schema.Struct({ to: Schema.String, message: Schema.String }))

interface Question {
  readonly to: string
  readonly message: string
  /** Undefined until the teammate replied. */
  readonly reply?: string
}

/** What the worker asked its teammates in this message, with the replies so far. */
function questions(message: AssistantMessage) {
  return message.content.flatMap((part): Question[] => {
    if (part.type !== "tool" || part.name !== "herdr") return []

    const question = Option.getOrUndefined(decodeQuestion(part.state.input))

    if (!question) return []

    if (part.state.status === "error") return [{ ...question, reply: part.state.error.message }]

    if (part.state.status !== "completed") return [question]

    return [
      {
        ...question,
        reply: part.state.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n"),
      },
    ]
  })
}

export function generationOf(snapshot: Snapshot) {
  return `${snapshot.activation ?? "none"}:${snapshot.response.state?.workerEpoch ?? 0}`
}

/** A coordinator's team before its first snapshot, or after its activation rotated. */
export function emptyTeam(sessionID: string, activation: string | undefined): Team {
  return {
    sessionID,
    activation,
    generation: undefined,
    workers: [],
    liveTerminals: [],
    selected: undefined,
    drafts: {},
    replies: {},
    failed: false,
  }
}

/**
 * Follows the coordinator's activation as its session metadata names it. A new activation invalidates the team at
 * once, before its snapshot arrives: the selection, every worker's session and terminal, and every unsent reply.
 */
export function activate(state: State, key: string, sessionID: string, activation: string | undefined) {
  const team = state[key]

  if (team && team.sessionID === sessionID && team.activation === activation) return state

  if (!team || team.sessionID !== sessionID) return { ...state, [key]: emptyTeam(sessionID, activation) }

  return {
    ...state,
    [key]: {
      ...emptyTeam(sessionID, activation),
      drafts: team.drafts,
      replies: staleReplies(team.replies, () => true),
    },
  }
}

/**
 * Applies a backend snapshot. A snapshot of an older activation than the team follows is dropped. A new generation
 * drops the selection; a reply whose worker session is no longer the worker's live one becomes stale.
 */
export function applySnapshot(state: State, key: string, sessionID: string, snapshot: Snapshot) {
  const current = state[key]
  const team = current && current.sessionID === sessionID ? current : emptyTeam(sessionID, snapshot.activation)

  if (team.activation !== snapshot.activation) return state

  const generation = generationOf(snapshot)
  const workers = snapshot.response.workers
  const rotated = team.generation !== undefined && team.generation !== generation
  const live = (id: string) => workers.find((worker) => worker.id === id)

  const selected = rotated || team.selected === undefined || !live(team.selected) ? undefined : team.selected

  return {
    ...state,
    [key]: {
      ...team,
      generation,
      workers,
      liveTerminals: snapshot.response.terminals.flatMap((terminal) =>
        terminal.state === "live" ? [terminal.name] : [],
      ),
      selected,
      failed: false,
      replies: staleReplies(
        team.replies,
        (id, reply) => reply.generation !== generation || live(id)?.sessionID !== reply.childSessionID,
      ),
    },
  }
}

/** Records that the latest snapshot failed; the team keeps showing the previous one. */
export function snapshotFailed(state: State, key: string, sessionID: string) {
  const team = state[key]

  if (!team || team.sessionID !== sessionID) return state

  return { ...state, [key]: { ...team, failed: true } }
}

export function select(state: State, key: string, worker: string | undefined) {
  const team = state[key]

  if (!team || team.selected === worker) return state

  if (worker !== undefined && !team.workers.some((item) => item.id === worker)) return state

  return { ...state, [key]: { ...team, selected: worker } }
}

/** The user left the conversation: its open worker is closed, so coming back never acts on a stale selection. */
export function leave(state: State, key: string) {
  return select(state, key, undefined)
}

/** Keeps the teams of the given sessions only. */
export function retain(state: State, keys: readonly string[]) {
  const kept = Object.entries(state).filter(([key]) => keys.includes(key))

  if (kept.length === Object.keys(state).length) return state

  return Object.fromEntries(kept)
}

export function draft(state: State, key: string, worker: string, text: string) {
  const team = state[key]

  if (!team) return state

  return { ...state, [key]: { ...team, drafts: { ...team.drafts, [worker]: text } } }
}

/**
 * The `hc attach` for a worker, from the latest snapshot only. A worker missing from it, a worker that is not an
 * interactive CLI, one that has not started, a terminal the snapshot does not list as live, or a terminal name that
 * rotated away resolves undefined.
 */
export function attachTarget(state: State, key: string, workerID: string, terminalName?: string) {
  const team = state[key]
  const worker = team?.workers.find((item) => item.id === workerID)

  if (!team || !worker || classify(worker) !== "terminal" || !worker.terminalName) return

  if (worker.status === "not_started" || !team.liveTerminals.includes(worker.terminalName)) return

  if (terminalName !== undefined && terminalName !== worker.terminalName) return

  return {
    sessionID: team.sessionID,
    target: worker.terminalName,
    title: worker.name?.trim() || worker.id,
  } satisfies AttachTarget
}

/**
 * Starts a reply to a native worker from the team's latest snapshot. Retrying a failed reply with the same text to the
 * same worker session reuses its message id, so the backend never delivers it twice; anything else is a new message.
 */
export function startReply(state: State, key: string, workerID: string, text: string) {
  const team = state[key]
  const worker = team?.workers.find((item) => item.id === workerID)

  if (!team || !worker || team.generation === undefined) return { state, start: refuse("missing") }

  if (classify(worker) !== "native" || !worker.sessionID) return { state, start: refuse("unavailable") }

  const trimmed = text.trim()

  if (trimmed === "") return { state, start: refuse("empty") }

  const previous = team.replies[workerID]

  if (previous?.status === "sending") return { state, start: refuse("busy") }

  const retry =
    previous?.status === "failed" &&
    previous.error?.kind !== "stale" &&
    previous.text === trimmed &&
    previous.childSessionID === worker.sessionID &&
    previous.generation === team.generation

  const reply: Reply = {
    childSessionID: worker.sessionID,
    generation: team.generation,
    messageID: retry ? previous.messageID : SessionMessage.ID.create(),
    text: trimmed,
    status: "sending",
  }

  const request: ExperimentalHerdrWorkerMessageInput = {
    sessionID: team.sessionID,
    worker: worker.id,
    childSessionID: reply.childSessionID,
    messageID: reply.messageID,
    text: reply.text,
  }

  const start: ReplyStart = { ok: true, request }

  return {
    state: { ...state, [key]: { ...team, replies: { ...team.replies, [workerID]: reply } } },
    start,
  }
}

/**
 * Records the backend's answer to a reply. Only the reply still in flight to the worker's live session settles: an
 * answer for a newer reply, a reply the team marked stale, or a reply whose generation or child session rotated
 * changes nothing. A delivered reply clears the worker's draft only while the draft is still the text it sent.
 */
export function settleReply(
  state: State,
  key: string,
  request: ExperimentalHerdrWorkerMessageInput,
  outcome: ReplyOutcome,
) {
  const team = state[key]
  const reply = team?.replies[request.worker]

  if (!team || team.sessionID !== request.sessionID || !reply) return state

  if (reply.messageID !== request.messageID || reply.childSessionID !== request.childSessionID) return state

  if (reply.status !== "sending") return state

  const live = team.workers.find((worker) => worker.id === request.worker)?.sessionID

  // The worker moved on while the reply was in flight: its answer belongs to a session the pane no longer shows.
  if (reply.generation !== team.generation || reply.childSessionID !== live) return state

  if (outcome.ok) {
    // Text the user wrote after sending is a new draft, and stays.
    const drafts = Object.fromEntries(
      Object.entries(team.drafts).filter(([worker, text]) => worker !== request.worker || text.trim() !== reply.text),
    )

    return {
      ...state,
      [key]: {
        ...team,
        drafts,
        replies: { ...team.replies, [request.worker]: { ...reply, status: "sent" } satisfies Reply },
      },
    }
  }

  const error: ReplyError = { kind: "rejected", message: outcome.message }

  return {
    ...state,
    [key]: {
      ...team,
      replies: { ...team.replies, [request.worker]: { ...reply, status: "failed", error } satisfies Reply },
    },
  }
}

/** What the click captured from the row it attaches, checked again against a verified snapshot. */
export interface AttachCheck {
  readonly sessionID: string
  readonly worker: string
  /** The generation of the snapshot the row showed. */
  readonly generation: string | undefined
  /** The terminal name the row showed. */
  readonly terminalName: string | undefined
}

/** How a snapshot load ended: `ok` only when this load's own answer became the team's snapshot. */
export type RefreshResult = { readonly ok: true; readonly generation: string } | { readonly ok: false }

/**
 * The `hc attach` for a worker after a successful verification: the verified snapshot must be the team's current
 * one and show the same session, generation, worker and terminal name the click captured.
 */
export function verifiedAttachTarget(state: State, key: string, check: AttachCheck, verified: RefreshResult) {
  const team = state[key]

  if (!verified.ok || !team || team.sessionID !== check.sessionID) return

  if (check.generation !== verified.generation || team.generation !== verified.generation) return

  if (check.terminalName === undefined) return

  return attachTarget(state, key, check.worker, check.terminalName)
}

/** Loads a coordinator's workflow snapshot; `signal` aborts when the load is superseded or its pane closed. */
export type LoadWorkflow = (signal: AbortSignal) => Promise<HerdrWorkflowResponse>

/** Sends a reply to a native worker. */
export type SendReply = (input: ExperimentalHerdrWorkerMessageInput) => Promise<HerdrWorkerMessageResponse>

/**
 * The pane's state for every open conversation, keyed by `SessionRef.key`. Snapshot loads are ordered per
 * conversation, so a slow answer never replaces a newer one.
 */
export function createAgentsModel() {
  const [state, setState] = createSignal<State>({})
  // One counter for every conversation, so a request id is never reused, also after a conversation closes and opens.
  const issued = { count: 0 }
  const latest = new Map<string, number>()
  // The conversation's current load while it waits for its answer. Each load aborts the one before it, and an
  // aborted load leaves at once, also when its request never settles.
  const inflight = new Map<string, { readonly attempt: number; readonly controller: AbortController }>()

  const settled = (key: string, attempt: number) => {
    if (inflight.get(key)?.attempt === attempt) inflight.delete(key)
  }

  /**
   * Follows the coordinator's activation, then loads its latest snapshot. Supersedes and aborts the conversation's
   * earlier loads in flight. Resolves `ok` with the generation only when this load's answer became the team's
   * snapshot. A failed load, or one a newer load, a close or `owner` aborted, resolves not `ok`; only a failed
   * current load marks the team `failed`.
   */
  const refresh = async (
    key: string,
    sessionID: string,
    activation: string | undefined,
    load: LoadWorkflow,
    owner?: AbortSignal,
  ): Promise<RefreshResult> => {
    setState((current) => activate(current, key, sessionID, activation))
    inflight.get(key)?.controller.abort()
    issued.count += 1
    const attempt = issued.count
    latest.set(key, attempt)

    const controller = new AbortController()
    inflight.set(key, { attempt, controller })
    const stop = () => controller.abort()
    owner?.addEventListener("abort", stop, { once: true })

    if (owner?.aborted) controller.abort()

    // An aborted load answers at once and stops counting as in flight, even when its request never settles.
    const response = await new Promise<HerdrWorkflowResponse | undefined>((resolve) => {
      const abandon = () => {
        settled(key, attempt)
        resolve(undefined)
      }

      if (controller.signal.aborted) {
        abandon()

        return
      }

      controller.signal.addEventListener("abort", abandon, { once: true })
      load(controller.signal).then(resolve, () => resolve(undefined))
    })

    owner?.removeEventListener("abort", stop)

    settled(key, attempt)

    if (controller.signal.aborted || latest.get(key) !== attempt) return { ok: false }

    if (!response) {
      setState((current) => snapshotFailed(current, key, sessionID))

      return { ok: false }
    }

    setState((current) => applySnapshot(current, key, sessionID, { activation, response }))
    const team = state()[key]

    if (!team || team.sessionID !== sessionID || team.activation !== activation || team.generation === undefined)
      return { ok: false }

    return { ok: true, generation: team.generation }
  }

  return {
    state,
    team: (key: string) => state()[key],
    refresh,
    /**
     * A background refresh: skips only while the conversation's current load still waits for its answer, so a slow
     * but healthy answer, or an attach click's verification, is never superseded by the next poll. A load that was
     * aborted or superseded never blocks it. Resolves not `ok` when it skipped.
     */
    poll(key: string, sessionID: string, activation: string | undefined, load: LoadWorkflow, owner?: AbortSignal) {
      if (inflight.has(key)) return Promise.resolve<RefreshResult>({ ok: false })

      return refresh(key, sessionID, activation, load, owner)
    },
    select: (key: string, worker: string | undefined) => setState((current) => select(current, key, worker)),
    leave: (key: string) => setState((current) => leave(current, key)),
    retain(keys: readonly string[]) {
      setState((current) => retain(current, keys))
      // A closed conversation's loads in flight are cancelled and have no current request left, so their answers
      // are dropped.
      new Set([...latest.keys(), ...inflight.keys()]).forEach((key) => {
        if (keys.includes(key)) return

        latest.delete(key)
        inflight.get(key)?.controller.abort()
      })
    },
    draft: (key: string, worker: string, text: string) => setState((current) => draft(current, key, worker, text)),
    attachTarget: (key: string, worker: string, terminalName?: string) =>
      attachTarget(state(), key, worker, terminalName),
    verifiedAttachTarget: (key: string, check: AttachCheck, verified: RefreshResult) =>
      verifiedAttachTarget(state(), key, check, verified),
    /** Sends the worker's reply; resolves how it ended, or why nothing was sent. */
    async reply(key: string, worker: string, text: string, send: SendReply) {
      const started = startReply(state(), key, worker, text)
      setState(started.state)

      if (!started.start.ok) return started.start

      const request = started.start.request

      const outcome = await send(request).then(
        (): ReplyOutcome => ({ ok: true }),
        // A non-Error rejection has no message; its text stands in for one.
        (error: Error): ReplyOutcome => ({ ok: false, message: error.message || String(error) }),
      )

      setState((current) => settleReply(current, key, request, outcome))

      return started.start
    },
  }
}

export type AgentsModel = ReturnType<typeof createAgentsModel>

/**
 * Runs one background load at a time: `first`, then `next` `interval` ms after the previous load settled, so a slow
 * answer still lands. `settled` runs after every load, a failed or superseded one included. Returns how to stop: it
 * aborts the load in flight and clears the one timer that may be waiting.
 */
export function startPolling(input: {
  /** Read again before each wait. */
  readonly interval: () => number
  readonly first: (signal: AbortSignal) => Promise<RefreshResult>
  readonly next: (signal: AbortSignal) => Promise<RefreshResult>
  readonly settled: () => void
}) {
  const stop = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined

  const follow = (load: Promise<RefreshResult>) =>
    void load.then(() => {
      if (stop.signal.aborted) return

      timer = setTimeout(() => follow(input.next(stop.signal)), input.interval())
      input.settled()
    })

  follow(input.first(stop.signal))

  return () => {
    clearTimeout(timer)
    stop.abort()
  }
}

function refuse(reason: "missing" | "unavailable" | "empty" | "busy"): ReplyStart {
  return { ok: false, reason }
}

function staleReplies(
  replies: Readonly<Record<string, Reply>>,
  stale: (worker: string, reply: Reply) => boolean,
): Readonly<Record<string, Reply>> {
  return Object.fromEntries(
    Object.entries(replies).flatMap(([worker, reply]): [string, Reply][] => {
      if (!stale(worker, reply)) return [[worker, reply]]

      // A delivered reply has nothing left to report once its worker moved on.
      if (reply.status === "sent") return []

      return [[worker, { ...reply, status: "failed", error: { kind: "stale" } }]]
    }),
  )
}

/** A form value the answer can carry. */
export type FormAnswerValue = string | number | boolean | readonly string[]

/** The answer a form reply sends, by field key. */
export type FormAnswer = Readonly<Record<string, FormAnswerValue>>

/**
 * What the user entered in a worker's form, like the app's form dock: number inputs keep their raw text, so a
 * half-typed value is not lost, and each external step records whether the user acknowledged it.
 */
export interface FormDraft {
  readonly text: Readonly<Record<string, string>>
  /**
   * The preset option picked in each closed select, by field key, exactly as the option's value. A key without an
   * entry has no selection, so an explicit empty preset `""` stays an answer.
   */
  readonly select: Readonly<Record<string, string>>
  readonly number: Readonly<Record<string, string>>
  readonly flag: Readonly<Record<string, boolean>>
  readonly list: Readonly<Record<string, readonly string[]>>
  readonly acknowledged: Readonly<Record<string, boolean>>
  /** Text typed into a multiselect's custom answer input and not added yet, by field key. */
  readonly entry: Readonly<Record<string, string>>
}

/** A form's draft from its field defaults. */
export function formDraft(fields: readonly FormField[]): FormDraft {
  return {
    text: Object.fromEntries(
      fields.flatMap((field) =>
        field.type === "string" && !closedSelect(field) ? [[field.key, field.default ?? ""]] : [],
      ),
    ),
    select: Object.fromEntries(
      fields.flatMap((field) =>
        field.type === "string" && closedSelect(field) && field.default !== undefined
          ? [[field.key, field.default]]
          : [],
      ),
    ),
    number: Object.fromEntries(
      fields.flatMap((field) =>
        (field.type === "number" || field.type === "integer") && field.default !== undefined
          ? [[field.key, String(field.default)]]
          : [],
      ),
    ),
    flag: Object.fromEntries(
      fields.flatMap((field) => (field.type === "boolean" ? [[field.key, field.default ?? false]] : [])),
    ),
    list: Object.fromEntries(
      fields.flatMap((field) => (field.type === "multiselect" ? [[field.key, [...(field.default ?? [])]]] : [])),
    ),
    acknowledged: {},
    entry: {},
  }
}

/**
 * The form's state under the backend's answer rules (`validateAnswer` in core's form service): every external step
 * is answered `true`; a field whose `when` conditions do not all hold against the earlier answers is inactive, so it
 * is neither shown nor answered, and neither are fields that depend on it. An active hidden field is not shown and
 * answers its default, in field order, so validation and later conditions see it. `fields` lists the fields to show,
 * in order; `missing` the shown required fields without an answer; `invalid` the answered fields whose value the
 * backend's field checks reject (lengths, pattern, format, bounds, selection counts, closed options). The form is
 * `ready` only with every external step acknowledged and nothing missing or invalid.
 */
export function formState(fields: readonly FormField[], draft: FormDraft) {
  const answer: Record<string, FormAnswerValue> = {}
  const shown: FormField[] = []
  const missing: string[] = []
  const invalid: string[] = []

  fields.forEach((field) => {
    if (field.type === "external") {
      shown.push(field)
      answer[field.key] = true

      return
    }

    if (!(field.when ?? []).every((when) => matches(when, answer[when.key]))) return

    if (!field.hidden) shown.push(field)

    const entry = field.hidden ? hiddenDefault(field) : fieldValue(field, draft)

    // An active required field without an answer is missing, a hidden one without a default included: the backend
    // rejects the answer either way.
    if (entry === undefined) {
      if (field.required) missing.push(field.key)

      return
    }

    answer[field.key] = entry.value

    if (!entry.valid) invalid.push(field.key)
  })

  const acknowledged = fields.every((field) => field.type !== "external" || draft.acknowledged[field.key] === true)

  return {
    fields: shown,
    answer: answer satisfies FormAnswer,
    missing,
    invalid,
    ready: acknowledged && missing.length === 0 && invalid.length === 0,
  }
}

/**
 * Selects or clears one value of a multiselect field exactly as given: a preset option's value, or a selected answer.
 * Option values are never trimmed, since the backend matches them byte for byte.
 */
export function choose(draft: FormDraft, key: string, value: string, selected: boolean): FormDraft {
  const list = draft.list[key] ?? []

  if (list.includes(value) === selected) return draft

  return {
    ...draft,
    list: { ...draft.list, [key]: selected ? [...list, value] : list.filter((item) => item !== value) },
  }
}

/** Adds the answer the user typed to a multiselect field, trimmed; a blank or already selected one changes nothing. */
export function addCustom(draft: FormDraft, key: string, text: string): FormDraft {
  const value = text.trim()

  if (value === "") return draft

  return choose(draft, key, value, true)
}

/** Records the custom answer text the user is typing into a multiselect field, before it is added. */
export function typeCustom(draft: FormDraft, key: string, text: string): FormDraft {
  return { ...draft, entry: { ...draft.entry, [key]: text } }
}

/** Adds the typed custom answer of a multiselect field (see `addCustom`) and empties its input. */
export function commitCustom(draft: FormDraft, key: string): FormDraft {
  return typeCustom(addCustom(draft, key, draft.entry[key] ?? ""), key, "")
}

/** Whether a string field only takes one of its preset options, which the pane shows as a select. */
export function closedSelect(field: FormField) {
  return field.type === "string" && field.options !== undefined && field.options.length > 0 && !field.custom
}

/** The selected values of a multiselect field that are not among its preset options: the user's own answers. */
export function customChoices(field: Extract<FormField, { type: "multiselect" }>, draft: FormDraft) {
  return (draft.list[field.key] ?? []).filter((value) => !field.options.some((option) => option.value === value))
}

// An answer value with the backend's field-level verdict on it.
interface Entry {
  readonly value: FormAnswerValue
  readonly valid: boolean
}

// The entered value of an input field, or undefined while it has none.
function fieldValue(field: InputField, draft: FormDraft): Entry | undefined {
  if (field.type === "boolean") return { value: draft.flag[field.key] ?? false, valid: true }

  if (field.type === "multiselect") {
    const list = draft.list[field.key] ?? []

    return list.length > 0 ? { value: [...list], valid: validList(field, list) } : undefined
  }

  if (field.type === "string") {
    // A closed select's value is a preset option's value, sent exactly, an empty one included; only text the user
    // typed is trimmed.
    const text = closedSelect(field) ? draft.select[field.key] : draft.text[field.key]?.trim() || undefined

    return text === undefined ? undefined : { value: text, valid: validString(field, text) }
  }

  const text = draft.number[field.key]?.trim()

  if (!text) return

  // Text that is no finite number is no answer, so the reply never carries NaN or Infinity.
  const value = Number(text)

  return Number.isFinite(value) ? { value, valid: validNumber(field, value) } : undefined
}

// What an active hidden field answers: its default, when it has one the answer can carry.
function hiddenDefault(field: InputField): Entry | undefined {
  if (field.default === undefined) return

  if (field.type === "number" || field.type === "integer") {
    const value = Number(field.default)

    return Number.isFinite(value) ? { value, valid: validNumber(field, value) } : undefined
  }

  // An explicit empty list is an answer too: later conditions compare against it.
  if (field.type === "multiselect") return { value: [...field.default], valid: validList(field, field.default) }

  if (field.type === "boolean") return { value: field.default, valid: true }

  return { value: field.default, valid: validString(field, field.default) }
}

// An unanswered referenced field makes the condition false for both ops, as the backend decides.
function matches(when: FormWhen, value: FormAnswerValue | undefined) {
  if (value === undefined) return false

  const hit = Array.isArray(value) ? value.some((item) => item === when.value) : value === when.value

  return when.op === "eq" ? hit : !hit
}

type InputField = Exclude<FormField, { type: "external" }>

type StringField = Extract<FormField, { type: "string" }>

type NumberField = Extract<FormField, { type: "number" | "integer" }>

type ListField = Extract<FormField, { type: "multiselect" }>

// The field-level rules of `validateAnswer` in core's form service: an answer that breaks one is rejected there, so
// the form is not ready while one fails.
function validString(field: StringField, value: string) {
  if (field.required && value.length === 0) return false

  if (field.minLength !== undefined && value.length < field.minLength) return false

  if (field.maxLength !== undefined && value.length > field.maxLength) return false

  if (field.pattern !== undefined && !matchesPattern(field.pattern, value)) return false

  if (field.format && !FORMATS[field.format](value)) return false

  return !field.options || field.custom === true || field.options.some((option) => option.value === value)
}

// Bounds arrive as numbers or their JSON spellings ("Infinity", "NaN"). Core rejects only `value < minimum` and
// `value > maximum`, so a NaN bound never fails.
function validNumber(field: NumberField, value: number) {
  if (field.type === "integer" && !Number.isInteger(value)) return false

  if (field.minimum !== undefined && value < Number(field.minimum)) return false

  return field.maximum === undefined || !(value > Number(field.maximum))
}

function validList(field: ListField, value: readonly string[]) {
  if (field.required && value.length === 0) return false

  if (field.minItems !== undefined && value.length < field.minItems) return false

  if (field.maxItems !== undefined && value.length > field.maxItems) return false

  return field.custom === true || value.every((item) => field.options.some((option) => option.value === item))
}

const FORMATS = {
  email: (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),
  uri: (value: string) => URL.canParse(value),
  date: (value: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false

    const date = new Date(`${value}T00:00:00.000Z`)

    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
  },
  "date-time": (value: string) => !Number.isNaN(new Date(value).getTime()),
} satisfies Record<NonNullable<StringField["format"]>, (value: string) => boolean>

// A pattern the backend cannot compile rejects every answer, as it does there.
function matchesPattern(pattern: string, value: string) {
  try {
    return new RegExp(pattern).test(value)
  } catch {
    return false
  }
}
