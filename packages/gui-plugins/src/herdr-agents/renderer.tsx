import { createMemo, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js"
import { Button } from "@opencode/ui/button"
import { createAutoScroll } from "@opencode/ui/hooks"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import type { FormField, FormInfo, HerdrWorkerStatus, PermissionRequest } from "@opencode/client/promise"
import {
  Command,
  Contract,
  createKeyed,
  MenuItem,
  Panel,
  type MountedSession,
  type PanelTab,
  type Plugin,
  type SessionRef,
} from "@opencode/plugin/gui"
import { builtinContext, BuiltinSlot, type HerdrFeed } from "@opencode/plugin/gui/builtin"
import type HerdrAgents from "./index"
import { herdrAgentsToggleCommand, herdrFilesToggleCommand } from "./index"
import {
  choose,
  commitCustom,
  classify,
  closedSelect,
  coordinator,
  createAgentsModel,
  customChoices,
  formDraft,
  formState,
  messageText,
  origin,
  type AttachCheck,
  type FormDraft,
  type Origin,
  type ReplyError,
  startPolling,
  typeCustom,
} from "./model"
import { agentName, agentStatus } from "./status"

// How often the open pane asks the backend for the team's live state.
const POLL_MS = 3000

// While a worker with a session runs, so the pane keeps up with what it is doing.
const WORKING_POLL_MS = 1000

// The most recent messages a native worker's view shows.
const MESSAGE_LIMIT = 40

/** A Herdr worker's live terminal to open in a conversation; the terminal plugin's `terminal.attach` request. */
interface TerminalAttachRequest {
  readonly sessionID: string
  readonly target: string
  readonly title?: string
}

/** What the terminal plugin provides as `terminal.attach`: opens a worker's `hc attach` tab in the conversation. */
interface TerminalAttach {
  readonly attach: (request: TerminalAttachRequest) => Promise<string | undefined>
}

// The terminal plugin provides this token (see its renderer); plugins share a contract by its id.
const TerminalAttach = Contract.define<TerminalAttach, "terminal.attach">("terminal.attach")

interface PaneProps {
  readonly session: MountedSession
}

interface WorkerProps {
  readonly session: MountedSession
  readonly id: string
  /** Aborts when the pane that shows the row closes. */
  readonly signal: AbortSignal
}

interface NativeProps {
  readonly session: MountedSession
  readonly worker: HerdrWorkerStatus
  readonly signal: AbortSignal
}

interface PermissionProps {
  readonly session: MountedSession
  readonly request: PermissionRequest
}

interface FormProps {
  readonly session: MountedSession
  readonly form: FormInfo
}

/**
 * The Herdr agents side pane of a coordinator conversation: every worker of its team with its live status, the
 * terminal of interactive CLI workers, and the messages, requests and replies of native OpenCode workers.
 */
const setup: Plugin.Setup<typeof HerdrAgents> = (ctx) => {
  const model = createAgentsModel()
  // What the user entered in each pending worker form, by `${session.key}\u0000${form.id}`. A form card that the list
  // refresh mounts again, or that the user collapses and opens, continues from it.
  const formDrafts = new Map<string, FormDraft>()
  const terminal = ctx.use(TerminalAttach)
  const layout = ctx.layout
  const tabKey = `${ctx.id}:panel`
  const filesKey = `${ctx.id}:files`
  const herdr = builtinContext(ctx).herdr

  const team = (session: SessionRef) => coordinator(session.server.data.session.get(session.id))

  const flagged = (session: SessionRef) =>
    session.server.data.location.flags.list(session.location)?.herdr ?? session.server.data.location.flag("herdr")

  // Only a Herdr coordinator conversation, on a location with the `herdr` flag, has the pane.
  const visible = (session: SessionRef) => !!team(session) && flagged(session)

  const enabled = createMemo(() => {
    const session = ctx.sessions.current()

    return !!session && visible(session)
  })

  const toggle = (key: string, session: MountedSession) => {
    if (!layout.narrow() && layout.state(key, session) === "visible") {
      layout.hide(key, session)

      return
    }

    layout.open(key, session, layout.narrow() ? undefined : { tab: "select" })
  }

  const load = (session: SessionRef, publish?: HerdrFeed["publish"]) => async (signal: AbortSignal) => {
    const workflow = await session.server.client.experimental.herdr.workflow({ sessionID: session.id }, { signal })

    if (!signal.aborted) publish?.(workflow)

    return workflow
  }

  const refresh = (session: SessionRef, signal: AbortSignal, publish?: HerdrFeed["publish"]) =>
    model.refresh(session.key, session.id, team(session)?.activation, load(session, publish), signal)

  const poll = (session: SessionRef, signal: AbortSignal, publish?: HerdrFeed["publish"]) =>
    model.poll(session.key, session.id, team(session)?.activation, load(session, publish), signal)

  // Loads what a worker's session waits on. The data store fetches a list once and keeps it current from events; a
  // list that failed to load is fetched again by the next call, and a loaded one costs nothing.
  const syncRequests = (session: SessionRef, child: string) => {
    const data = session.server.data.session
    void data.permission.sync(child).catch(() => undefined)
    void data.form.sync(child).catch(() => undefined)
  }

  // Loads a worker session's messages, under the same rule.
  const syncMessages = (session: SessionRef, child: string) =>
    void session.server.data.session.message.sync(child).catch(() => undefined)

  // Every poll asks again for the lists the rows and the open worker show, so one that failed to load recovers.
  const syncWorkers = (session: SessionRef) => {
    const current = model.team(session.key)

    current?.workers.forEach((worker) => {
      if (!worker.sessionID) return

      syncRequests(session, worker.sessionID)

      if (worker.id === current.selected) syncMessages(session, worker.sessionID)
    })
  }

  // A Herdr coordinator's location loads its flags, so the pane knows whether `herdr` is on there.
  createKeyed(
    () => {
      const session = ctx.sessions.current()

      return session && team(session) ? session : undefined
    },
    (session) => void session.server.data.location.flags.sync(session.location).catch(() => undefined),
  )

  // Leaving a conversation closes its open worker, so coming back never acts on a stale selection.
  createKeyed(
    () => ctx.sessions.current()?.key,
    (key) => onCleanup(() => model.leave(key)),
  )

  // Drops the state of conversations whose shell tab closed.
  createKeyed(
    () => [...ctx.sessions.list().map((session) => session.key), ctx.sessions.current()?.key ?? ""].join("\u0000"),
    (keys) => {
      const open = keys.split("\u0000")
      model.retain(open)
      formDrafts.forEach((_draft, key) => {
        if (!open.includes(key.split("\u0000")[0] ?? "")) formDrafts.delete(key)
      })
    },
    {
      otherwise: () => {
        model.retain([])
        formDrafts.clear()
      },
    },
  )

  const tab: PanelTab = {
    id: "panel",
    get title() {
      return ctx.t("tab.title")
    },
    closable: "hover",
    label: () => (
      <div class="flex items-center gap-2">
        <Icon name="sessions-stack" class="text-v2-icon-icon-muted" />
        <div>{ctx.t("tab.title")}</div>
      </div>
    ),
  }

  const filesTab: PanelTab = {
    id: "files",
    get title() {
      return ctx.t("files.title")
    },
    closable: "hover",
    label: () => (
      <div class="flex items-center gap-2">
        <Icon name="file-document" class="text-v2-icon-icon-muted" />
        <div>{ctx.t("files.title")}</div>
      </div>
    ),
  }

  ctx.add(
    Command,
    (): Command => ({
      ...herdrAgentsToggleCommand,
      title: ctx.t("command.toggle"),
      group: ctx.t("command.category"),
      section: "session",
      enabled: enabled(),
      run() {
        const session = ctx.sessions.current()

        if (session && visible(session)) toggle(tabKey, session)
      },
    }),
  )

  // The files show only in the side region, which a narrow screen does not have.
  ctx.add(
    Command,
    (): Command => ({
      ...herdrFilesToggleCommand,
      title: ctx.t("files.toggle"),
      group: ctx.t("command.category"),
      section: "session",
      enabled: enabled() && !layout.narrow(),
      run() {
        const session = ctx.sessions.current()

        if (session && visible(session)) toggle(filesKey, session)
      },
    }),
  )

  ctx.add(BuiltinSlot, {
    at: "session.header",
    order: 20,
    render: (input) => (
      <Show when={visible(input.session)}>
        <IconButton
          icon={<Icon name="sessions-stack" />}
          size="small"
          variant="ghost"
          aria-label={ctx.t("header.open")}
          title={ctx.t("header.open")}
          onClick={() => toggle(tabKey, input.session)}
        />
      </Show>
    ),
  })

  ctx.add(MenuItem, (): MenuItem | undefined => {
    const session = ctx.sessions.current()

    if (!session || !visible(session)) return

    return {
      menu: "session.panel",
      id: "open",
      title: ctx.t("tab.title"),
      icon: "sessions-stack",
      keybind: "herdr-agents.toggle",
      order: 40,
      opened: layout.state(tabKey, session) !== "closed",
      run() {
        layout.open(tabKey, session, layout.narrow() ? undefined : { tab: "select" })
      },
    }
  })

  ctx.add(MenuItem, (): MenuItem | undefined => {
    const session = ctx.sessions.current()

    if (!session || !visible(session) || layout.narrow()) return

    return {
      menu: "session.panel",
      id: "files",
      title: ctx.t("files.title"),
      icon: "file-document",
      keybind: "herdr-agents.files",
      order: 41,
      opened: layout.state(filesKey, session) !== "closed",
      run: () => layout.open(filesKey, session, { tab: "select" }),
    }
  })

  ctx.add(Panel, {
    id: "files",
    region: "side",
    list: (input) => (visible(input.session) && input.open.includes("files") ? [filesTab] : []),
    render: (props) => (
      <Show when={visible(props.session)}>
        <herdr.Files session={props.session} />
      </Show>
    ),
  })

  ctx.add(Panel, {
    id: "panel",
    region: "side",
    list: (input) => (visible(input.session) && input.open.includes("panel") ? [tab] : []),
    render: (props) => (
      <Show when={visible(props.session)}>
        <Pane session={props.session} />
      </Show>
    ),
  })

  function Pane(props: PaneProps) {
    const view = () => model.team(props.session.key)
    // Closing the pane cancels its loads at once, an attach click's verification included.
    const pane = new AbortController()
    onCleanup(() => pane.abort())

    // Worker ids rather than worker objects, so a new snapshot keeps each row mounted with its input and focus.
    const ids = createMemo(() => (view()?.workers ?? []).map((worker) => worker.id), [], {
      equals: (previous, next) => previous.join("\u0000") === next.join("\u0000"),
    })

    // Follows the routed coordinator and its activation; each new one invalidates the team before it loads. Then one
    // background refresh at a time: the next starts a moment after the previous answered, so a slow answer still lands.
    // Cleanup aborts the load in flight, so a closed pane never holds back the polls of the next one.
    createKeyed(
      () => `${props.session.key}\u0000${team(props.session)?.activation ?? ""}`,
      () => {
        const session = props.session
        const feed = herdr.feed(session)

        onCleanup(
          startPolling({
            interval: () =>
              model
                .team(session.key)
                ?.workers.some((worker) => worker.sessionID && agentStatus(worker, false) === "working")
                ? WORKING_POLL_MS
                : POLL_MS,
            first: (signal) => refresh(session, signal, feed.publish),
            next: (signal) => poll(session, signal, feed.publish),
            settled: () => syncWorkers(session),
          }),
        )
        onCleanup(feed.close)
      },
    )

    return (
      <div class="flex h-full min-h-0 flex-col overflow-y-auto px-3 py-3 gap-2" data-component="herdr-agents">
        <Show when={view()?.failed}>
          <div class="text-12-regular text-v2-text-text-muted">{ctx.t("load.failed")}</div>
        </Show>
        <Show
          when={view()?.generation !== undefined}
          fallback={<div class="text-13-regular text-v2-text-text-muted">{ctx.t("loading")}</div>}
        >
          <For each={ids()} fallback={<div class="text-13-regular text-v2-text-text-muted">{ctx.t("empty")}</div>}>
            {(id) => <WorkerRow session={props.session} id={id} signal={pane.signal} />}
          </For>
        </Show>
      </div>
    )
  }

  function WorkerRow(props: WorkerProps) {
    const worker = () => model.team(props.session.key)?.workers.find((item) => item.id === props.id)
    const selected = () => model.team(props.session.key)?.selected === props.id
    const data = () => props.session.server.data.session
    const child = () => worker()?.sessionID
    const [attaching, setAttaching] = createSignal(false)

    // A native worker waits on the user while its session has a permission or form request.
    const blocked = () => {
      const id = child()

      if (!id) return false

      return (data().permission.list(id)?.length ?? 0) > 0 || (data().form.list(id)?.length ?? 0) > 0
    }

    createKeyed(child, (id) => syncRequests(props.session, id))

    const attach = async () => {
      if (attaching()) return

      if (terminal().status !== "active") {
        ctx.toast.show({ title: ctx.t("attach.unavailable"), variant: "error" })

        return
      }

      // What the click is about, captured before anything waits: this visit, and the worker as the row shows it.
      const session = props.session
      const visit = session.visit

      const check: AttachCheck = {
        sessionID: session.id,
        worker: props.id,
        generation: model.team(session.key)?.generation,
        terminalName: worker()?.terminalName,
      }

      setAttaching(true)
      // Attaches only what the backend lists now: the click's own snapshot must load and still show this terminal
      // as live. It supersedes a background poll in flight.
      const verified = await refresh(session, props.signal)

      // The plugin or the pane closed while the click waited: nothing is left to attach for.
      if (ctx.signal.aborted || props.signal.aborted) return

      setAttaching(false)
      const now = ctx.sessions.current()

      // The user left the visit that clicked: the click opens nothing, also after coming back.
      if (now?.key !== session.key || now.visit !== visit) return

      if (!verified.ok) {
        ctx.toast.show({ title: ctx.t("attach.unverified"), variant: "error" })

        return
      }

      const target = model.verifiedAttachTarget(session.key, check, verified)

      if (!target) {
        ctx.toast.show({ title: ctx.t("attach.stale"), variant: "error" })

        return
      }

      const live = terminal()

      if (live.status !== "active") {
        ctx.toast.show({ title: ctx.t("attach.unavailable"), variant: "error" })

        return
      }

      // The terminal plugin tells the user why a create fails.
      await live.value.attach(target).catch(() => undefined)
    }

    return (
      <Show when={worker()}>
        {(item) => {
          const kind = () => classify(item())
          const status = () => agentStatus(item(), blocked())

          return (
            <div class="glass-inset flex shrink-0 flex-col gap-2 p-1.5" data-worker={props.id}>
              <div class="flex min-w-0 items-center gap-2">
                <button
                  type="button"
                  class="flex min-h-8 min-w-0 flex-1 items-center gap-2.5 rounded-[var(--glass-radius-row)] px-2 text-start enabled:hover:bg-v2-overlay-simple-overlay-hover"
                  aria-expanded={kind() === "native" ? selected() : undefined}
                  disabled={kind() !== "native"}
                  onClick={() => model.select(props.session.key, selected() ? undefined : props.id)}
                >
                  <span class="agent-light" data-status={status()} aria-hidden="true" />
                  <span class="min-w-0 flex-1 truncate text-13-medium text-v2-text-text-base">
                    <bdi>{agentName(item())}</bdi>
                  </span>
                  <Show
                    when={item().model}
                    fallback={
                      <Show when={item().engine !== "opencode" && item().engine !== "custom"}>
                        <span class="min-w-0 truncate text-12-regular text-v2-text-text-muted">
                          {ctx.t("model.default")}
                        </span>
                      </Show>
                    }
                  >
                    {(name) => (
                      <bdi
                        class="min-w-0 truncate text-12-regular text-v2-text-text-muted"
                        data-slot="agent-model"
                        title={name()}
                      >
                        {name()}
                      </bdi>
                    )}
                  </Show>
                  <span class="shrink-0 text-12-regular text-v2-text-text-muted">{ctx.t(`status.${status()}`)}</span>
                </button>
                <Show when={kind() === "terminal"}>
                  <Button
                    size="small"
                    variant="outline"
                    icon="terminal"
                    disabled={
                      !model.attachTarget(props.session.key, props.id) || attaching() || terminal().status !== "active"
                    }
                    onClick={() => void attach()}
                  >
                    {ctx.t("attach")}
                  </Button>
                </Show>
              </div>
              <Show when={status() === "working" && item().activity}>
                {(activity) => (
                  <div
                    class="min-w-0 truncate px-2 pb-1 text-12-regular text-v2-text-text-muted"
                    data-slot="agent-activity"
                    title={activity().target}
                  >
                    {ctx.t(`activity.${activity().kind}`)} <bdi>{activity().target}</bdi>
                  </div>
                )}
              </Show>
              <Show when={kind() === "native" && selected()}>
                <div class="px-2 pb-1.5">
                  <NativeWorker session={props.session} worker={item()} signal={props.signal} />
                </div>
              </Show>
            </div>
          )
        }}
      </Show>
    )
  }

  function NativeWorker(props: NativeProps) {
    const data = () => props.session.server.data.session
    const key = () => props.session.key
    const name = () => agentName(props.worker)
    const reply = () => model.team(key())?.replies[props.worker.id]
    const text = () => model.team(key())?.drafts[props.worker.id] ?? ""
    const [refused, setRefused] = createSignal(false)

    createKeyed(
      () => props.worker.sessionID,
      (id) => syncMessages(props.session, id),
    )

    const messages = createMemo(() => {
      const id = props.worker.sessionID

      if (!id) return []

      return data()
        .message.list(id)
        .flatMap((message) => {
          const body = messageText(message)
          const from = origin(message)

          if (body === undefined || from === undefined) return []

          return [{ id: message.id, body, from }]
        })
    })

    const shown = () => messages().slice(-MESSAGE_LIMIT)

    // Follows what the worker writes, until the user scrolls up to read.
    const scroll = createAutoScroll({ working: () => agentStatus(props.worker, false) === "working" })

    // Form ids rather than form objects: a list refresh returns new objects, and each card keeps its input and focus.
    const formIDs = createMemo(
      () => {
        const id = props.worker.sessionID

        return id ? (data().form.list(id) ?? []).map((form) => form.id) : []
      },
      [],
      { equals: (previous, next) => previous.join("\u0000") === next.join("\u0000") },
    )

    const pendingForm = (child: string, id: string) =>
      data()
        .form.list(child)
        ?.find((form) => form.id === id)

    const failureText = (error: ReplyError | undefined, worker: string) =>
      error?.kind === "rejected"
        ? ctx.t("reply.rejected", { message: error.message })
        : ctx.t("reply.stale", { name: worker })

    const send = async (body: string) => {
      setRefused(false)
      const session = props.session

      const started = await model.reply(session.key, props.worker.id, body, (input) =>
        session.server.client.experimental.herdr.workerMessage(input),
      )

      if (ctx.signal.aborted) return

      if (!started.ok) {
        setRefused(started.reason === "missing" || started.reason === "unavailable")

        return
      }

      // A refused reply may name a worker session the backend has replaced: the next snapshot shows the live one.
      if (model.team(session.key)?.replies[props.worker.id]?.status === "failed") void poll(session, props.signal)
    }

    const label = (from: Origin) => {
      if (from.kind === "peer") return ctx.t("origin.peer", { from: from.from })

      if (from.kind === "question") return ctx.t("origin.question", { to: from.to })

      if (from.kind === "worker") return ctx.t("origin.worker", { name: name() })

      return ctx.t(`origin.${from.kind}`)
    }

    return (
      <Show
        when={props.worker.sessionID}
        fallback={<div class="text-12-regular text-v2-text-text-muted">{ctx.t("native.notStarted")}</div>}
      >
        {(child) => (
          <div class="flex flex-col gap-2">
            <For each={data().permission.list(child()) ?? []}>
              {(request) => <PermissionCard session={props.session} request={request} />}
            </For>
            <For each={formIDs()}>
              {(id) => (
                <Show when={pendingForm(child(), id)}>
                  {(form) => <FormCard session={props.session} form={form()} />}
                </Show>
              )}
            </For>
            <div class="max-h-96 overflow-y-auto" ref={scroll.scrollRef} onScroll={scroll.handleScroll} data-scrollable>
              <div class="flex flex-col gap-1.5" ref={scroll.contentRef}>
                <Show when={messages().length > MESSAGE_LIMIT}>
                  <div class="text-11-regular text-v2-text-text-muted">
                    {ctx.t("native.more", { count: MESSAGE_LIMIT })}
                  </div>
                </Show>
                <For
                  each={shown()}
                  fallback={<div class="text-12-regular text-v2-text-text-muted">{ctx.t("native.empty")}</div>}
                >
                  {(message) => (
                    <div
                      class="flex flex-col gap-0.5 rounded-[var(--glass-radius-row)] px-2.5 py-1.5"
                      classList={{
                        "bg-v2-overlay-simple-overlay-hover border-s-2 border-v2-border-border-strong":
                          message.from.kind === "user-reply",
                        "bg-[var(--glass-inset)]": message.from.kind !== "user-reply",
                      }}
                      data-origin={message.from.kind}
                    >
                      <div class="text-11-medium text-v2-text-text-muted">{label(message.from)}</div>
                      <div class="text-12-regular text-v2-text-text-base whitespace-pre-wrap break-words" dir="auto">
                        {message.body}
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </div>
            <form
              class="flex flex-col gap-1.5"
              onSubmit={(event) => {
                event.preventDefault()
                void send(text())
              }}
            >
              <textarea
                class="min-h-16 w-full resize-y rounded-[var(--glass-radius-field)] border border-v2-border-border-base bg-[var(--glass-control)] px-2.5 py-1.5 text-12-regular text-v2-text-text-base"
                dir="auto"
                maxLength={8000}
                placeholder={ctx.t("reply.placeholder", { name: name() })}
                value={text()}
                disabled={reply()?.status === "sending"}
                onInput={(event) => model.draft(key(), props.worker.id, event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return

                  event.preventDefault()
                  void send(text())
                }}
              />
              <div class="flex items-center gap-2">
                <Button
                  type="submit"
                  size="small"
                  variant="submit"
                  disabled={text().trim() === "" || reply()?.status === "sending"}
                >
                  {ctx.t("reply.send")}
                </Button>
                <Switch>
                  <Match when={refused()}>
                    <span class="text-12-regular text-v2-state-fg-danger">{ctx.t("reply.unavailable")}</span>
                  </Match>
                  <Match when={reply()?.status === "sending"}>
                    <span class="text-12-regular text-v2-text-text-muted">{ctx.t("reply.sending")}</span>
                  </Match>
                  <Match when={reply()?.status === "sent"}>
                    <span class="text-12-regular text-v2-text-text-muted">{ctx.t("reply.sent")}</span>
                  </Match>
                  <Match when={reply()?.status === "failed" ? reply() : undefined}>
                    {(failed) => (
                      <span class="flex min-w-0 items-center gap-2" role="alert">
                        <span class="min-w-0 text-12-regular text-v2-state-fg-danger break-words">
                          {failureText(failed().error, name())}
                        </span>
                        <Button size="small" variant="ghost" onClick={() => void send(failed().text)}>
                          {ctx.t("reply.retry")}
                        </Button>
                      </span>
                    )}
                  </Match>
                </Switch>
              </div>
            </form>
          </div>
        )}
      </Show>
    )
  }

  function PermissionCard(props: PermissionProps) {
    const [busy, setBusy] = createSignal(false)

    const answer = (decision: "once" | "always" | "reject") => {
      if (busy()) return

      setBusy(true)
      void props.session.server.data.session.permission
        .reply({ sessionID: props.request.sessionID, requestID: props.request.id, decision })
        .catch(() => ctx.toast.show({ title: ctx.t("permission.failed"), variant: "error" }))
        .finally(() => setBusy(false))
    }

    return (
      <div
        class="flex flex-col gap-1.5 rounded-[var(--glass-radius-field)] border border-v2-state-border-warning p-2.5"
        role="group"
      >
        <div class="text-12-medium text-v2-text-text-base">{ctx.t("permission.title")}</div>
        <div class="text-12-regular text-v2-text-text-base break-words" dir="auto">
          {props.request.message ??
            (props.request.action === "herdr_cli" ? ctx.t("permission.cli") : props.request.action)}
        </div>
        <Show when={props.request.resources.length > 0}>
          <div class="font-mono text-11-regular text-v2-text-text-muted break-all">
            {props.request.resources.join(", ")}
          </div>
        </Show>
        <div class="flex flex-wrap gap-1.5">
          <Button size="small" variant="submit" disabled={busy()} onClick={() => answer("once")}>
            {ctx.t("permission.once")}
          </Button>
          <Show when={props.request.save?.length}>
            <Button size="small" variant="outline" disabled={busy()} onClick={() => answer("always")}>
              {ctx.t("permission.always")}
            </Button>
          </Show>
          <Button size="small" variant="ghost-danger" disabled={busy()} onClick={() => answer("reject")}>
            {ctx.t("permission.reject")}
          </Button>
        </div>
      </div>
    )
  }

  function FormCard(props: FormProps) {
    // A card's session and form never change: `For` keys cards by form id within one pane.
    const stored = `${props.session.key}\u0000${props.form.id}`
    const [draft, setDraft] = createSignal<FormDraft>(formDrafts.get(stored) ?? formDraft(props.form.fields))
    const [busy, setBusy] = createSignal(false)

    // Which fields show and what the reply sends follow the backend's rules, `when` conditions and field checks included.
    const form = createMemo(() => formState(props.form.fields, draft()))

    // Field keys rather than field objects: a list refresh returns new objects, and each input keeps its focus.
    const fieldKeys = createMemo(() => form().fields.map((field) => field.key), [], {
      equals: (previous, next) => previous.join("\u0000") === next.join("\u0000"),
    })

    // A required or rejected answer the form does not show, such as a hidden field without a usable default: the user
    // can only dismiss the form.
    const unanswerable = () =>
      [...form().missing, ...form().invalid].some((key) => !form().fields.some((field) => field.key === key))

    const data = () => props.session.server.data.session.form

    const update = (change: (draft: FormDraft) => FormDraft) =>
      setDraft((current) => {
        const next = change(current)
        formDrafts.set(stored, next)

        return next
      })

    // A settled form leaves the list; its draft goes with it. A failed answer keeps the draft for another try.
    const settle = (action: Promise<unknown>) => {
      setBusy(true)
      void action
        .then(() => formDrafts.delete(stored))
        .catch(() => ctx.toast.show({ title: ctx.t("form.failed"), variant: "error" }))
        .finally(() => setBusy(false))
    }

    return (
      <form
        class="flex flex-col gap-1.5 rounded-[var(--glass-radius-field)] border border-v2-state-border-warning p-2.5"
        onSubmit={(event) => {
          event.preventDefault()

          if (busy() || !form().ready) return

          settle(data().reply({ sessionID: props.form.sessionID, formID: props.form.id, answer: form().answer }))
        }}
      >
        <div class="text-12-medium text-v2-text-text-base" dir="auto">
          {props.form.title}
        </div>
        <For each={fieldKeys()}>
          {(key) => (
            <Show when={form().fields.find((field) => field.key === key)}>
              {(field) => (
                <div class="flex flex-col gap-0.5 text-12-regular text-v2-text-text-base">
                  <span dir="auto">
                    {fieldTitle(field())}
                    <Show when={form().missing.includes(key)}>
                      <span class="text-v2-text-text-muted">{` · ${ctx.t("form.required")}`}</span>
                    </Show>
                    <Show when={form().invalid.includes(key)}>
                      <span class="text-v2-state-fg-danger">{` · ${ctx.t("form.invalid")}`}</span>
                    </Show>
                  </span>
                  <Show when={field().description}>
                    {(description) => (
                      <span class="text-11-regular text-v2-text-text-muted" dir="auto">
                        {description()}
                      </span>
                    )}
                  </Show>
                  <FieldInput
                    field={field()}
                    draft={draft()}
                    update={update}
                    open={(url) => ctx.system.openExternal(url)}
                    labels={{
                      open: ctx.t("form.open"),
                      acknowledge: ctx.t("form.acknowledge"),
                      customPlaceholder: ctx.t("form.custom.placeholder"),
                      customAdd: ctx.t("form.custom.add"),
                    }}
                  />
                </div>
              )}
            </Show>
          )}
        </For>
        <Show when={unanswerable()}>
          <div class="text-11-regular text-v2-state-fg-danger" dir="auto">
            {ctx.t("form.unanswerable")}
          </div>
        </Show>
        <div class="flex flex-wrap gap-1.5">
          <Button type="submit" size="small" variant="submit" disabled={busy() || !form().ready}>
            {ctx.t("form.submit")}
          </Button>
          <Button
            size="small"
            variant="ghost"
            disabled={busy()}
            onClick={() => settle(data().cancel({ sessionID: props.form.sessionID, formID: props.form.id }))}
          >
            {ctx.t("form.cancel")}
          </Button>
        </div>
      </form>
    )
  }
}

interface FieldLabels {
  readonly open: string
  readonly acknowledge: string
  readonly customPlaceholder: string
  readonly customAdd: string
}

interface FieldInputProps {
  readonly field: FormField
  readonly draft: FormDraft
  readonly update: (change: (draft: FormDraft) => FormDraft) => void
  readonly open: (url: string) => void
  readonly labels: FieldLabels
}

// The value of a closed select's "no selection" entry; preset options use their index.
const UNSELECTED = "none"

const INPUT =
  "rounded-[var(--glass-radius-row)] border border-v2-border-border-base bg-[var(--glass-control)] px-2 py-1 text-12-regular"

// One control per field type. An external step opens its page and is answered once the user acknowledges it.
function FieldInput(props: FieldInputProps) {
  const field = props.field

  if (field.type === "external")
    return (
      <div class="flex flex-col gap-1">
        <div class="flex min-w-0 items-center gap-1.5">
          <span class="min-w-0 truncate font-mono text-11-regular text-v2-text-text-muted">{field.url}</span>
          <Button size="small" variant="outline" onClick={() => props.open(field.url)}>
            {props.labels.open}
          </Button>
        </div>
        <label class="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={props.draft.acknowledged[field.key] === true}
            onChange={(event) => {
              const checked = event.currentTarget.checked
              props.update((draft) => ({ ...draft, acknowledged: { ...draft.acknowledged, [field.key]: checked } }))
            }}
          />
          <span>{props.labels.acknowledge}</span>
        </label>
      </div>
    )

  if (field.type === "boolean")
    return (
      <input
        type="checkbox"
        checked={props.draft.flag[field.key] === true}
        onChange={(event) => {
          const checked = event.currentTarget.checked
          props.update((draft) => ({ ...draft, flag: { ...draft.flag, [field.key]: checked } }))
        }}
      />
    )

  if (field.type === "number" || field.type === "integer")
    return (
      <input
        class={INPUT}
        type="number"
        step={field.type === "integer" ? 1 : "any"}
        value={props.draft.number[field.key] ?? ""}
        onInput={(event) => {
          const value = event.currentTarget.value
          props.update((draft) => ({ ...draft, number: { ...draft.number, [field.key]: value } }))
        }}
      />
    )

  if (field.type === "multiselect") {
    const chosen = () => props.draft.list[field.key] ?? []
    // The typed answer lives in the form's draft, so a list refresh or a remount keeps it.
    const entry = () => props.draft.entry[field.key] ?? ""

    const toggle = (value: string, selected: boolean) =>
      props.update((draft) => choose(draft, field.key, value, selected))

    // Only the answer the user typed is trimmed; preset values toggle exactly.
    const add = () => props.update((draft) => commitCustom(draft, field.key))

    return (
      <div class="flex flex-col gap-0.5">
        <For each={field.options}>
          {(option) => (
            <label class="flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={chosen().includes(option.value)}
                onChange={(event) => toggle(option.value, event.currentTarget.checked)}
              />
              <span dir="auto">{option.label}</span>
            </label>
          )}
        </For>
        <For each={customChoices(field, props.draft)}>
          {(value) => (
            <label class="flex items-center gap-1.5">
              <input type="checkbox" checked onChange={(event) => toggle(value, event.currentTarget.checked)} />
              <span dir="auto">{value}</span>
            </label>
          )}
        </For>
        <Show when={field.custom}>
          <div class="flex items-center gap-1.5">
            <input
              class={`${INPUT} min-w-0 flex-1`}
              type="text"
              dir="auto"
              placeholder={props.labels.customPlaceholder}
              value={entry()}
              onInput={(event) => {
                const text = event.currentTarget.value
                props.update((draft) => typeCustom(draft, field.key, text))
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return

                // Enter adds the answer instead of submitting the form.
                event.preventDefault()
                add()
              }}
            />
            <Button size="small" variant="outline" disabled={entry().trim() === ""} onClick={add}>
              {props.labels.customAdd}
            </Button>
          </div>
        </Show>
      </div>
    )
  }

  const text = () => props.draft.text[field.key] ?? ""

  const setText = (value: string) =>
    props.update((draft) => ({ ...draft, text: { ...draft.text, [field.key]: value } }))

  // A closed select's options carry their index, so the placeholder never collides with a preset value, an empty one
  // included, and the draft keeps the preset's exact value, surrounding spaces included.
  if (closedSelect(field)) {
    const options = field.options ?? []

    const picked = () => {
      const value = props.draft.select[field.key]
      const index = value === undefined ? -1 : options.findIndex((option) => option.value === value)

      return index < 0 ? UNSELECTED : String(index)
    }

    const pick = (choice: string) => {
      const option = choice === UNSELECTED ? undefined : options[Number(choice)]

      props.update((draft) => ({
        ...draft,
        select: option
          ? { ...draft.select, [field.key]: option.value }
          : Object.fromEntries(Object.entries(draft.select).filter(([key]) => key !== field.key)),
      }))
    }

    return (
      <select class={INPUT} value={picked()} onChange={(event) => pick(event.currentTarget.value)}>
        <option value={UNSELECTED} />
        <For each={options}>{(option, index) => <option value={String(index())}>{option.label}</option>}</For>
      </select>
    )
  }

  return (
    <input
      class={INPUT}
      type="text"
      dir="auto"
      placeholder={field.placeholder}
      value={text()}
      onInput={(event) => setText(event.currentTarget.value)}
    />
  )
}

function fieldTitle(field: FormField) {
  return field.title ?? field.key
}

export default setup
