import type { SessionInfo } from "@opencode/client/promise"
import { agentName, agentStatus } from "@opencode/gui-plugins/herdr-agents/status"
import { Badge } from "@opencode/ui/badge"
import { Button } from "@opencode/ui/button"
import { Icon } from "@opencode/ui/icon"
import { Panel, type PanelSidebar } from "@opencode/plugin/gui"
import { PanelContext } from "@opencode/plugin/gui/host"
import { createEffect, createMemo, createSignal, For, lazy, on, onCleanup, Show, Suspense, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import { HerdrArtifactViewer } from "@/herdr/artifact-viewer"
import { herdrProjectDirectory, readHerdrMembership } from "@/herdr/session"
import { hasHerdrPoller, publishHerdrWorkflow, subscribeHerdrWorkflow } from "@/herdr/workflow-feed"
import { useLanguage } from "@/runtime/i18n/language"
import { usePluginHost } from "@/runtime/plugin/host"
import { Contribution } from "@/runtime/plugin/render"
import { useServerSDK } from "@/runtime/server/client"
import { useServer } from "@/runtime/server/current"
import { useCommand } from "@/shell/commands/command"
import { errorMessage } from "@/shell/layout/helpers"
import { showToast } from "@/shell/notifications/toast"

const MobilePanelDrawer = lazy(async () => {
  const { MobilePanelDrawer } = await import("@/shell/mobile-panel-drawer")

  return { default: MobilePanelDrawer }
})

const AGENTS_PLUGIN = "herdr-agents"

/** The plugin's pane of agents; it has another for the files. */
const AGENTS_PANEL = "panel"

/** Published by the built-in Herdr Agents plugin, and off where its pane is not available. */
const AGENTS_COMMAND = `${AGENTS_PLUGIN}.toggle`

/** Published by the same plugin: the plan, reports and notes beside the conversation. */
const FILES_COMMAND = `${AGENTS_PLUGIN}.files`

export function HerdrWorkflowPanel(props: { session: SessionInfo | undefined; working?: () => boolean }) {
  const server = useServerSDK()
  const currentServer = useServer()
  const projects = currentServer.ctx.projects
  const command = useCommand()
  const plugins = usePluginHost()
  const language = useLanguage()

  type WorkflowView = Awaited<ReturnType<typeof server.api.experimental.herdr.workflow>>

  const [workflow, setWorkflow] = createSignal<WorkflowView | undefined>(undefined)
  const [expanded, setExpanded] = createSignal(false)
  const [approving, setApproving] = createSignal(false)
  // The viewer keeps the response it was opened on, so a refresh never changes the text being read or exported.
  const [viewing, setViewing] = createSignal<{ sessionID: string; workflow: WorkflowView; projectDirectory: string }>()

  // The Agents pane on a narrow screen. `shown` outlasts `open` by the closing motion; then the pane stops loading.
  const [drawer, setDrawer] = createStore({ loaded: false, open: false, shown: false })
  const narrow = () => plugins.context(AGENTS_PLUGIN)?.layout.narrow() ?? false

  const enabled = createMemo(() => {
    const info = props.session

    return Boolean(info && !info.parentID && readHerdrMembership(info.metadata))
  })

  const refresh = async (sessionID: string, signal?: AbortSignal) => {
    const result = await server.api.experimental.herdr.workflow({ sessionID }, { signal }).catch(() => undefined)

    if (signal?.aborted || props.session?.id !== sessionID) return

    if (result) publishHerdrWorkflow(currentServer.key, sessionID, result)
    setWorkflow(result)
  }

  createEffect(
    on(
      () => [enabled(), props.session?.id] as const,
      ([active, sessionID]) => {
        if (!active || !sessionID) return

        const unsubscribe = subscribeHerdrWorkflow(currentServer.key, sessionID, (next) => {
          if (props.session?.id === sessionID) setWorkflow(next)
        })

        onCleanup(unsubscribe)
      },
    ),
  )

  createEffect(
    on(
      () => [enabled(), props.session?.id, props.session?.time.updated] as const,
      ([active, sessionID], previous) => {
        // Another session's files must not stay on screen, or open, while this session's load.
        if (!active || sessionID !== previous?.[1]) {
          setWorkflow(undefined)
          setViewing(undefined)
          setDrawer("open", false)
        }

        if (!active || !sessionID) return

        void refresh(sessionID)
      },
    ),
  )

  const requests = currentServer.ctx.data.session

  // A worker waits for the user while its session has a permission request or a form open.
  const agents = createMemo(() =>
    (workflow()?.workers ?? []).map((worker) => {
      const id = worker.sessionID
      const waiting = !!id && !!(requests.permission.list(id)?.length || requests.form.list(id)?.length)

      return {
        id: worker.id,
        name: agentName(worker),
        model: worker.model,
        activity: worker.activity,
        status: agentStatus(worker, waiting),
      }
    }),
  )

  // Fetches each worker's open requests once; the data store keeps them current from events.
  createEffect(
    on(
      () => (workflow()?.workers ?? []).flatMap((worker) => (worker.sessionID ? [worker.sessionID] : [])).join("\n"),
      (ids) =>
        ids
          .split("\n")
          .filter(Boolean)
          .forEach((id) => {
            void requests.permission.sync(id).catch(() => undefined)
            void requests.form.sync(id).catch(() => undefined)
          }),
    ),
  )

  // Workers go on after the coordinator's own turn ends, so their lights stay current while any of them works.
  const working = createMemo(
    () =>
      Boolean(props.working?.()) || agents().some((agent) => agent.status === "working" || agent.status === "waiting"),
  )

  createEffect(
    on(
      () => [enabled(), props.session?.id, working()] as const,
      ([active, sessionID, busy]) => {
        if (!active || !sessionID || !busy) return

        const closed = new AbortController()
        let timer: ReturnType<typeof setTimeout> | undefined

        const schedule = () => {
          const interval = untrack(agents).some((agent) => agent.activity) ? 1000 : 3000

          timer = setTimeout(async () => {
            if (closed.signal.aborted) return

            if (!hasHerdrPoller(currentServer.key, sessionID)) await refresh(sessionID, closed.signal)

            if (!closed.signal.aborted) schedule()
          }, interval)
        }

        schedule()
        onCleanup(() => {
          clearTimeout(timer)
          closed.abort()
        })
      },
    ),
  )

  // A wide window shows the pane in its side region again.
  createEffect(
    on(narrow, (active) => {
      if (!active) setDrawer("open", false)
    }),
  )

  const approve = async () => {
    const sessionID = props.session?.id

    if (!sessionID || approving()) return

    setApproving(true)

    const result = await server.api.experimental.herdr
      .approve({ sessionID })
      .catch((error: Error) => {
        const title = language.t("herdr.workflow.approveFailedToast")
        showToast({
          variant: "error",
          title,
          description: errorMessage(error, title),
        })

        return undefined
      })
      .finally(() => setApproving(false))

    if (result) {
      setWorkflow(result)
      publishHerdrWorkflow(currentServer.key, sessionID, result)

      showToast({ variant: "success", title: language.t("herdr.workflow.approvedToast") })
    }
  }

  const state = () => workflow()?.state ?? undefined

  // Notes can exist before any plan: such a state has no packages to show, approve or wait for.
  const plan = () => (workflow()?.hasPlan ? state() : undefined)

  const hasPlanOrReports = () =>
    !!plan() || !!workflow()?.artifacts.reports.length || !!workflow()?.artifacts.answers.length

  const hasFiles = () => hasPlanOrReports() || !!workflow()?.artifacts.notes.length
  const available = (id: string) => command.options.some((item) => item.id === id && !item.disabled)
  const hasAgents = createMemo(() => available(AGENTS_COMMAND))

  // Beside the conversation where there is a side region; a narrow screen, or the plugin turned off, gets the dialog.
  const openViewer = () => {
    if (!narrow() && available(FILES_COMMAND)) {
      command.trigger(FILES_COMMAND)

      return
    }

    const current = workflow()
    const session = props.session

    if (!current || !session) return

    setViewing({
      sessionID: session.id,
      workflow: current,
      projectDirectory: herdrProjectDirectory(session, projects.list()),
    })
  }

  // The command opens the pane in the side region, which a narrow screen does not have.
  const openAgents = () => {
    if (narrow()) {
      setDrawer({ loaded: true, open: true, shown: true })

      return
    }

    command.trigger(AGENTS_COMMAND)
  }

  // Plan records name workers by id.
  const names = (ids: readonly string[]) =>
    ids.map((id) => agents().find((agent) => agent.id === id)?.name ?? agentName({ id })).join(", ")

  const doneCount = createMemo(() => state()?.packages.filter((item) => item.status === "done").length ?? 0)
  const totalCount = createMemo(() => state()?.packages.length ?? 0)

  const canApprove = createMemo(() => {
    const current = workflow()

    return Boolean(current && plan() && !plan()?.approved && current.missingAgreements.length === 0)
  })

  const lights = () => (
    <For each={agents()}>
      {(agent) => (
        <span data-agent={agent.id} class="flex min-w-0 items-center gap-2">
          <span class="agent-light" data-status={agent.status} aria-hidden="true" />
          <bdi class="max-w-full shrink-0 truncate">{agent.name}</bdi>
          <Show when={agent.model}>
            <bdi class="min-w-0 truncate text-v2-text-text-muted" data-slot="agent-model">
              {agent.model}
            </bdi>
          </Show>
          <span class="sr-only">{language.t(`herdr.agent.${agent.status}`)}</span>
          <Show when={agent.status === "working" && agent.activity}>
            {(activity) => (
              <span
                class="min-w-0 truncate text-v2-text-text-muted"
                data-slot="agent-activity"
                title={activity().target}
              >
                {language.t(`herdr.activity.${activity().kind}`)} <bdi>{activity().target}</bdi>
              </span>
            )}
          </Show>
        </span>
      )}
    </For>
  )

  const chip =
    "flex min-h-6 min-w-0 flex-wrap items-center gap-x-4 gap-y-1 rounded-full px-2 text-start text-12-regular text-v2-text-text-base"

  return (
    <>
      <Show when={hasFiles() || agents().length > 0}>
        <div
          data-component="herdr-team"
          class="glass-raised mb-2 flex flex-col gap-1 p-1.5 text-12-regular text-v2-text-text-base"
        >
          <div class="flex items-center justify-between gap-2">
            <Show when={hasAgents()} fallback={<div class={chip}>{lights()}</div>}>
              <button
                type="button"
                data-action="herdr-workflow-agents"
                title={language.t("herdr.viewer.agents")}
                class={`${chip} hover:bg-v2-overlay-simple-overlay-hover`}
                onClick={openAgents}
              >
                <Show when={agents().length > 0} fallback={language.t("herdr.viewer.agents")}>
                  {lights()}
                </Show>
              </button>
            </Show>
            <Show when={hasFiles()}>
              <Button
                data-action="herdr-workflow-view"
                size="small"
                variant="ghost"
                class="shrink-0 whitespace-nowrap"
                onClick={openViewer}
              >
                <Icon name="file-document" />
                {language.t(hasPlanOrReports() ? "herdr.viewer.open" : "herdr.viewer.openNotes")}
              </Button>
            </Show>
          </div>

          <Show when={plan()}>
            {(plan) => (
              <div class="glass-inset flex flex-col px-1 py-1">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    aria-expanded={expanded()}
                    class="flex min-h-6 items-center gap-2 rounded-[var(--glass-radius-row)] px-1.5 text-start hover:bg-v2-overlay-simple-overlay-hover"
                    onClick={() => setExpanded((value) => !value)}
                  >
                    <Icon
                      name={expanded() ? "outline-chevron-down" : "outline-chevron-right"}
                      class="text-v2-icon-icon-muted"
                      classList={{ "rtl:-scale-x-100": !expanded() }}
                    />
                    <span class="text-12-medium">{language.t("herdr.workflow.title")}</span>
                    <Badge variant={plan().approved ? "accent" : "neutral"}>
                      {language.t(plan().approved ? "herdr.workflow.locked" : "herdr.workflow.draft")}
                    </Badge>
                    <span class="text-v2-text-text-muted">
                      {language.t("herdr.workflow.progress", { done: doneCount(), total: totalCount() })}
                    </span>
                    <Show when={plan().batch}>
                      {(batch) => (
                        <span class="text-v2-text-text-muted">
                          {language.t("herdr.workflow.batch", { status: batch().status })}
                        </span>
                      )}
                    </Show>
                  </button>
                  <div class="flex flex-wrap items-center gap-2 px-1.5">
                    <Show when={!plan().approved && (workflow()?.missingAgreements.length ?? 0) > 0}>
                      <span class="text-v2-text-text-muted">
                        {language.t("herdr.workflow.waiting", { workers: names(workflow()?.missingAgreements ?? []) })}
                      </span>
                    </Show>
                    <Show when={canApprove()}>
                      <Button size="small" variant="contrast" disabled={approving()} onClick={() => void approve()}>
                        {language.t(approving() ? "herdr.workflow.approving" : "herdr.workflow.approve")}
                      </Button>
                    </Show>
                  </div>
                </div>

                <Show when={(workflow()?.objections.length ?? 0) > 0}>
                  <div class="px-1.5 py-1.5">
                    <div class="text-12-medium text-v2-state-fg-warning">{language.t("herdr.workflow.objections")}</div>
                    <For each={workflow()?.objections ?? []}>
                      {(item) => (
                        <div class="mt-0.5">
                          <bdi class="text-12-medium">{names([item.worker])}:</bdi> <bdi>{item.reason}</bdi>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>

                <Show when={expanded()}>
                  <div class="flex max-h-60 flex-col gap-1 overflow-y-auto px-1.5 pt-1.5 pb-1" data-scrollable>
                    <For each={plan().packages}>
                      {(pkg) => (
                        <div class="flex items-center justify-between gap-2">
                          <div class="min-w-0 truncate">
                            <span class="font-mono text-v2-text-text-muted">{pkg.id}</span> <bdi>{pkg.title}</bdi>
                          </div>
                          <div class="flex shrink-0 items-center gap-1.5">
                            <Show when={pkg.retries > 0}>
                              <span class="text-v2-text-text-muted">
                                {language.t("herdr.workflow.retries", { count: pkg.retries })}
                              </span>
                            </Show>
                            <Badge>{pkg.status}</Badge>
                          </div>
                        </div>
                      )}
                    </For>
                    <Show when={(plan().active?.findings.length ?? 0) > 0}>
                      <div class="mt-1 border-t border-v2-border-border-muted pt-1.5">
                        <div class="text-12-medium">{language.t("herdr.workflow.findings")}</div>
                        <For each={plan().active?.findings ?? []}>
                          {(finding) => (
                            <div class="mt-0.5 text-v2-text-text-muted">
                              <span class="font-mono text-v2-text-text-base">{finding.id}:</span>{" "}
                              <bdi>{finding.message}</bdi>
                            </div>
                          )}
                        </For>
                      </div>
                    </Show>
                  </div>
                </Show>
              </div>
            )}
          </Show>
        </div>
      </Show>
      {/* Outside the bar: a failed refresh hides the bar, and must not close what the user is reading. */}
      <Show when={viewing()} keyed>
        {(open) => (
          <HerdrArtifactViewer
            sessionID={open.sessionID}
            workflow={open.workflow}
            projectDirectory={open.projectDirectory}
            onClose={() => setViewing(undefined)}
          />
        )}
      </Show>
      <Show when={drawer.loaded}>
        <Suspense>
          <MobilePanelDrawer
            title={language.t("herdr.viewer.agents")}
            open={drawer.open}
            onOpenChange={(open) => setDrawer("open", open)}
            onContentPresentChange={(present) => {
              if (!present && !drawer.open) setDrawer("shown", false)
            }}
          >
            <Show when={drawer.shown}>
              <AgentsPane title={language.t("herdr.viewer.agents")} visible={drawer.open} />
            </Show>
          </MobilePanelDrawer>
        </Suspense>
      </Show>
    </>
  )
}

// The Agents pane has no inner sidebar.
const NO_SIDEBAR: PanelSidebar = {
  opened: () => false,
  width: () => 0,
  transition: () => false,
  resize() {},
  toggle() {},
  side: () => "start",
  move() {},
}

/** The Herdr Agents plugin's own pane, rendered outside the side region. */
function AgentsPane(props: { title: string; visible: boolean }) {
  const plugins = usePluginHost()

  const pane = createMemo(
    () => {
      const context = plugins.context(AGENTS_PLUGIN)
      const session = context?.sessions.current()
      const screen = context?.screen.current()

      const panel = plugins
        .items(Panel)
        .find((item) => item.plugin === AGENTS_PLUGIN && item.value.id === AGENTS_PANEL)?.value

      return session && screen && panel ? { session, screen, panel } : undefined
    },
    undefined,
    {
      equals: (previous, next) =>
        previous?.session === next?.session && previous?.screen === next?.screen && previous?.panel === next?.panel,
    },
  )

  return (
    <Show when={pane()} keyed>
      {(current) => (
        <PanelContext.Provider
          value={{
            visible: () => props.visible,
            present: () => true,
            placement: () => "mobile",
            reserve: () => false,
            animate: () => true,
            sidebar: NO_SIDEBAR,
            open: () => [],
          }}
        >
          <Contribution plugin={AGENTS_PLUGIN}>
            {() =>
              current.panel.render({
                tab: { id: current.panel.id, title: props.title },
                session: current.session,
                screen: current.screen,
              })
            }
          </Contribution>
        </PanelContext.Provider>
      )}
    </Show>
  )
}
