import { createMemo, lazy, onCleanup, Show, Suspense } from "solid-js"
import { Icon } from "@opencode/ui/icon"
import { Menu } from "@opencode/ui/menu"
import {
  Command,
  Contract,
  createKeyed,
  MenuItem,
  Panel,
  Style,
  type MountedSession,
  type PanelTab,
  type Plugin,
  type SessionRef,
} from "@opencode/plugin/gui"
import type Terminal from "./index"
import { terminalToggleCommand } from "./index"
import { createTerminalModel, type TerminalSession } from "./model"
import { tabHidden, tabTargetable } from "./machine"
import { terminalTabLabel } from "./title"
import { TerminalTabLabel } from "./label"
import quoteStyles from "./quote.css?inline"
import { onIdle, BuiltinCommand, BuiltinSlot } from "@opencode/plugin/gui/builtin"

/** A Herdr worker's live terminal to open in a conversation. */
export interface TerminalAttachRequest {
  /** The coordinator session the worker belongs to; it must be the conversation on screen. */
  readonly sessionID: string
  /** The worker's terminal name on OpenCode's managed `hc` core, as `hc attach` takes it. */
  readonly target: string
  /** The tab's label. Defaults to `target`. */
  readonly title?: string
}

/** Opens Herdr workers' terminals in the conversation on screen. */
export interface TerminalAttach {
  /**
   * Opens and focuses the worker's `hc attach` tab in the conversation on screen, reusing the one that runs. Closing
   * the tab detaches; the worker keeps running.
   *
   * @param request - The worker's session, terminal name and label.
   * @returns The tab's terminal id; undefined when `request.sessionID` is not the conversation on screen, its server
   *   offers no terminals, or the create fails (the user sees why).
   */
  readonly attach: (request: TerminalAttachRequest) => Promise<string | undefined>
}

/** The terminal plugin provides this; the Herdr agents pane opens a worker's terminal through it. */
export const TerminalAttach = Contract.define<TerminalAttach, "terminal.attach">("terminal.attach")

const setup: Plugin.Setup<typeof Terminal> = (ctx) => {
  const sessions = ctx.sessions
  const layout = ctx.layout
  const key = (id: string) => `${ctx.id}:${id}`
  const model = createTerminalModel({ storage: ctx.storage, layout, toast: ctx.toast, t: ctx.t, tab: key })

  onCleanup(model.dispose)
  ctx.add(Style, quoteStyles)
  // The host withdraws the listener with the plugin.
  ctx.workspaces.on("remove", model.remove)

  const current = () => {
    const session = sessions.current()

    if (!session) return

    return { session, terminal: model.load(session) }
  }

  // Servers without persistent terminals get no terminal commands, like the TUI.
  const enabled = createMemo(() => {
    const session = sessions.current()

    return !!session && model.available(session.server)
  })

  // Opens a terminal's tab in the session's side panel and focuses it.
  const show = (session: MountedSession, terminal: TerminalSession, id: string) => {
    terminal.select(id)
    terminal.requestFocus(id)
    // A narrow screen shows the terminal view; a wide one adds the tab without replacing the preview tab.
    layout.open(key(id), session, layout.narrow() ? undefined : { tab: "select" })
  }

  // `new` selects the terminal and asks it to take focus, unless the user moved on while it was created. Then opening
  // its tab, which asks for focus again, gives that up.
  const reveal = (
    session: MountedSession,
    terminal: TerminalSession,
    created: Promise<string | undefined>,
    routed?: () => boolean,
  ) =>
    created.then((id) => {
      // A caller whose visit ended opens nothing, even when another caller's request made the terminal.
      if (!id || ctx.signal.aborted || (routed && !routed())) return undefined
      const focused = terminal.focusRequested(id)

      layout.open(key(id), session, layout.narrow() ? undefined : { tab: "select" })

      if (!focused) terminal.cancelFocus()

      return id
    })

  const create = (session: MountedSession, terminal: TerminalSession, herdr = false) =>
    void reveal(session, terminal, terminal.new(herdr))

  ctx.provide(TerminalAttach, {
    attach(request) {
      const target = current()

      // Only the conversation on screen opens a worker's terminal, and only for its own session: a request from a
      // conversation the user left, or for another one, attaches nowhere.
      if (!target || target.session.id !== request.sessionID || !enabled()) return Promise.resolve(undefined)
      const asked = target.session

      // A create that answers once the user routed elsewhere, or came back on a new visit, selects nothing.
      const routed = () => {
        const now = sessions.current()

        return now?.key === asked.key && now.visit === asked.visit
      }

      return reveal(asked, target.terminal, target.terminal.attach(request, routed), routed)
    },
  })

  const isHerdr = (session: SessionRef) => !!session.server.data.session.get(session.id)?.metadata?.herdr

  ctx.add(BuiltinSlot, {
    at: "session.location.branch.menu",
    render: (input) => (
      <Show when={model.available(input.session.server)}>
        <Menu.Item onSelect={() => create(input.session, model.load(input.session))}>
          <Icon name="terminal" class="text-v2-icon-icon-muted" />
          {ctx.t("location.open")}
        </Menu.Item>
        <Show when={isHerdr(input.session)}>
          <Menu.Item onSelect={() => create(input.session, model.load(input.session), true)}>
            <Icon name="terminal" class="text-v2-icon-icon-muted" />
            {ctx.t("command.herdr")}
          </Menu.Item>
        </Show>
      </Show>
    ),
  })

  const herdrEnabled = () => {
    const session = sessions.current()

    return !!session && isHerdr(session) && enabled()
  }

  ctx.add(
    Command,
    (): Command => ({
      id: "herdr",
      title: ctx.t("command.herdr"),
      group: ctx.t("command.category"),
      section: "terminal",
      enabled: herdrEnabled(),
      run() {
        if (!herdrEnabled()) return
        const target = current()

        if (target) create(target.session, target.terminal, true)
      },
    }),
  )

  ctx.add(
    Command,
    (): Command => ({
      ...terminalToggleCommand,
      title: ctx.t("command.toggle"),
      group: ctx.t("command.category.view"),
      section: "terminal",
      featured: true,
      slash: { name: "terminal", after: "open" },
      editable: true,
      enabled: enabled(),
      run() {
        const target = current()

        if (!target) return

        const id = target.terminal.active()

        if (!id) return create(target.session, target.terminal)

        // A visible tab hides with its pane; a narrow screen has no strip, so there the command only shows it.
        if (!layout.narrow() && layout.state(key(id), target.session) === "visible") {
          target.terminal.cancelFocus()
          layout.hide(key(id), target.session)

          return
        }

        show(target.session, target.terminal, id)
      },
    }),
  )

  ctx.add(
    Command,
    (): Command => ({
      id: "new",
      title: ctx.t("command.new"),
      description: ctx.t("command.new.description"),
      group: ctx.t("command.category"),
      section: "terminal",
      bind: "ctrl+alt+t",
      editable: true,
      enabled: enabled(),
      run() {
        const target = current()

        if (target) create(target.session, target.terminal)
      },
    }),
  )

  ctx.add(
    BuiltinCommand,
    (): BuiltinCommand => ({
      id: "close",
      title: ctx.t("close"),
      group: ctx.t("command.category"),
      section: "terminal",
      bind: "mod+w",
      follows: "tab.close",
      hidden: true,
      scope: '[data-component="terminal"]',
      enabled: enabled(),
      run() {
        const target = current()
        const id = target?.terminal.active()

        if (target && id) target.terminal.close(id)
      },
    }),
  )

  ctx.add(MenuItem, (): MenuItem | undefined => {
    if (!enabled()) return

    return {
      menu: "session.panel",
      id: "new",
      title: ctx.t("tab.title"),
      icon: "terminal",
      keybind: "terminal.new",
      order: 20,
      run() {
        const target = current()

        if (target) create(target.session, target.terminal)
      },
    }
  })

  const TerminalPanel = lazy(() => import("./panel"))

  // Warms the panel chunk so the first terminal tab has no blank frame. ghostty-web still loads on the first terminal.
  onCleanup(onIdle(() => void TerminalPanel.preload()))
  // A terminal tab stored in a strip renders with its session at startup, so its chunk loads with the app.
  createKeyed(
    () => sessions.list().some((session) => layout.stored(session).length > 0),
    () => void TerminalPanel.preload(),
  )

  // Tab objects per session and terminal, reused so strip updates and session switches do not rebuild a trigger.
  const tabs = new Map<string, Map<string, PanelTab>>()

  // Drops the tab objects of sessions whose shell tab closed.
  createKeyed(
    () => [...sessions.list().map((session) => session.key), sessions.current()?.key].join("\u0000"),
    () => {
      const keep = new Set([...sessions.list().map((session) => session.key), sessions.current()?.key])
      tabs.forEach((_cache, cacheKey) => {
        if (!keep.has(cacheKey)) tabs.delete(cacheKey)
      })
    },
  )

  const tab = (session: SessionRef, id: string): PanelTab => {
    const terminal = () => model.load(session)
    const info = () => terminal().get(id)
    const label = () => terminalTabLabel({ title: info()?.title, t: ctx.t })

    return {
      id,
      get title() {
        return label()
      },
      // Listed only to hold the restored selection until the panel has something to show for it: the server's list,
      // or why it failed.
      get hidden() {
        return tabHidden(terminal().view())
      },
      group: "terminal",
      label: () => (
        <TerminalTabLabel
          label={label()}
          title={info()?.title ?? ""}
          // A tab shown for a list that failed has no terminal to rename yet.
          rename={info() ? (title) => terminal().rename(id, title) : undefined}
          close={() => terminal().close(id)}
        />
      ),
    }
  }

  ctx.add(Panel, {
    id: "main",
    region: "side",
    // A tab whose terminal the server no longer lists (closed here or elsewhere, or exited) leaves the strip.
    transient: true,
    mobile: {
      get title() {
        return ctx.t("tab.title")
      },
      order: 30,
      kind: "menu",
      icon: "terminal",
      cached: true,
    },
    // One tab per terminal of the session. Until the server lists them, the stored tabs stay listed (hidden while
    // loading) so restore keeps them.
    list: (input) => {
      const ids = model.load(input.session).tabs(input.open)

      if (ids.length === 0) {
        tabs.delete(input.session.key)

        return []
      }

      const cache = tabs.get(input.session.key) ?? new Map<string, PanelTab>()
      tabs.set(input.session.key, cache)
      cache.forEach((_tab, id) => {
        if (!ids.includes(id)) cache.delete(id)
      })

      return ids.map((id) => {
        const existing = cache.get(id)

        if (existing) return existing

        const created = tab(input.session, id)
        cache.set(id, created)

        return created
      })
    },
    render: (props) => (
      <Suspense>
        <TerminalPanel model={model} session={props.session} screen={props.screen} tab={() => props.tab.id} />
      </Suspense>
    ),
    close: (input) => {
      const terminal = model.load(input.session)

      tabs.get(input.session.key)?.delete(input.tab.id)

      if (terminal.get(input.tab.id)) terminal.close(input.tab.id)
    },
    // Before the server lists the session's terminals, a restored tab is selected on trust; `active` honours the
    // selection once it is listed.
    focus: (input) => {
      const terminal = model.load(input.session)

      if (!tabTargetable(terminal.view(), input.tab.id)) return

      terminal.select(input.tab.id)

      if (!input.restored) terminal.requestFocus(input.tab.id)
    },
    enter: (input) => {
      const terminal = model.load(input.session)

      if (tabTargetable(terminal.view(), input.tab.id)) terminal.requestFocus(input.tab.id)
    },
  })
}

export default setup
