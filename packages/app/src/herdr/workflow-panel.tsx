import type { SessionInfo } from "@opencode/client/promise"
import { Button } from "@opencode/ui/button"
import { Panel, type PanelSidebar } from "@opencode/plugin/gui"
import { PanelContext } from "@opencode/plugin/gui/host"
import { createEffect, createMemo, createSignal, For, lazy, on, onCleanup, Show, Suspense } from "solid-js"
import { createStore } from "solid-js/store"
import { HerdrArtifactViewer } from "@/herdr/artifact-viewer"
import { herdrProjectDirectory, readHerdrMembership } from "@/herdr/session"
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
  const projects = useServer().ctx.projects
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

  const refresh = async (sessionID: string) => {
    const result = await server.api.experimental.herdr.workflow({ sessionID }).catch(() => undefined)

    if (props.session?.id !== sessionID) return

    setWorkflow(result)
  }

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

  createEffect(
    on(
      () => [enabled(), props.session?.id, Boolean(props.working?.())] as const,
      ([active, sessionID, working]) => {
        if (!active || !sessionID || !working) return

        const timer = setInterval(() => {
          void refresh(sessionID)
        }, 3000)

        onCleanup(() => clearInterval(timer))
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
      showToast({ variant: "success", title: language.t("herdr.workflow.approvedToast") })
    }
  }

  const state = () => workflow()?.state ?? undefined

  // Notes can exist before any plan: such a state has no packages to show, approve or wait for.
  const plan = () => (workflow()?.hasPlan ? state() : undefined)

  const hasPlanOrReports = () => !!plan() || !!workflow()?.artifacts.reports.length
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

  const terminals = () => workflow()?.terminals ?? []
  const doneCount = createMemo(() => state()?.packages.filter((item) => item.status === "done").length ?? 0)
  const totalCount = createMemo(() => state()?.packages.length ?? 0)

  const canApprove = createMemo(() => {
    const current = workflow()

    return Boolean(current && plan() && !plan()?.approved && current.missingAgreements.length === 0)
  })

  const actions = () => (
    <>
      <Show when={hasFiles()}>
        <Button data-action="herdr-workflow-view" size="small" variant="ghost" onClick={openViewer}>
          {language.t(hasPlanOrReports() ? "herdr.viewer.open" : "herdr.viewer.openNotes")}
        </Button>
      </Show>
      <Show when={hasAgents()}>
        <Button data-action="herdr-workflow-agents" size="small" variant="ghost" onClick={openAgents}>
          {language.t("herdr.viewer.agents")}
        </Button>
      </Show>
    </>
  )

  return (
    <>
      <Show when={hasFiles() || terminals().length > 0}>
        <div class="mb-2 rounded-lg border border-v2-border-border-base bg-v2-surface-surface-raised px-3 py-2 text-12-regular text-v2-text-text-base">
          <Show
            when={plan()}
            fallback={
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="font-medium text-v2-text-text-strong">
                  {language.t(hasFiles() ? "herdr.viewer.title" : "herdr.mode")}
                </span>
                <div class="flex flex-wrap items-center gap-2">{actions()}</div>
              </div>
            }
          >
            {(plan) => (
              <>
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    class="flex items-center gap-2 text-start font-medium text-v2-text-text-strong"
                    onClick={() => setExpanded((value) => !value)}
                  >
                    <span>{expanded() ? "▾" : "▸"}</span>
                    <span>{language.t("herdr.workflow.title")}</span>
                    <span class="rounded bg-v2-surface-surface-base px-1.5 py-0.5 text-11-regular text-v2-text-text-weak">
                      {language.t(plan().approved ? "herdr.workflow.locked" : "herdr.workflow.draft")}
                    </span>
                    <span class="text-11-regular text-v2-text-text-weak">
                      {language.t("herdr.workflow.progress", { done: doneCount(), total: totalCount() })}
                    </span>
                    <Show when={plan().batch}>
                      {(batch) => (
                        <span class="rounded bg-v2-surface-surface-base px-1.5 py-0.5 text-11-regular text-v2-text-text-weak">
                          {language.t("herdr.workflow.batch", { status: batch().status })}
                        </span>
                      )}
                    </Show>
                  </button>
                  <div class="flex flex-wrap items-center gap-2">
                    <Show when={!plan().approved && (workflow()?.missingAgreements.length ?? 0) > 0}>
                      <span class="text-11-regular text-v2-text-text-weak">
                        {language.t("herdr.workflow.waiting", {
                          workers: workflow()?.missingAgreements.join(", ") ?? "",
                        })}
                      </span>
                    </Show>
                    {actions()}
                    <Show when={canApprove()}>
                      <Button size="small" variant="contrast" disabled={approving()} onClick={() => void approve()}>
                        {language.t(approving() ? "herdr.workflow.approving" : "herdr.workflow.approve")}
                      </Button>
                    </Show>
                  </div>
                </div>

                <Show when={(workflow()?.objections.length ?? 0) > 0}>
                  <div class="mt-2 rounded border border-v2-border-border-warning-base bg-v2-surface-surface-base px-2 py-1.5 text-11-regular">
                    <div class="font-medium text-v2-text-text-strong">{language.t("herdr.workflow.objections")}</div>
                    <For each={workflow()?.objections ?? []}>
                      {(item) => (
                        <div class="mt-0.5 text-v2-text-text-base">
                          <span class="font-medium">{item.worker}:</span> {item.reason}
                        </div>
                      )}
                    </For>
                  </div>
                </Show>

                <Show when={expanded()}>
                  <div class="mt-2 flex flex-col gap-1 border-t border-v2-border-border-weak pt-2">
                    <For each={plan().packages}>
                      {(pkg) => (
                        <div class="flex items-center justify-between gap-2 text-11-regular">
                          <div class="min-w-0 truncate">
                            <span class="font-mono text-v2-text-text-weak">{pkg.id}</span>{" "}
                            <span class="text-v2-text-text-base">{pkg.title}</span>
                          </div>
                          <div class="flex shrink-0 items-center gap-1.5">
                            <Show when={pkg.retries > 0}>
                              <span class="text-v2-text-text-weak">
                                {language.t("herdr.workflow.retries", { count: pkg.retries })}
                              </span>
                            </Show>
                            <span class="rounded bg-v2-surface-surface-base px-1.5 py-0.5 font-mono text-11-regular">
                              {pkg.status}
                            </span>
                          </div>
                        </div>
                      )}
                    </For>
                    <Show when={(plan().active?.findings.length ?? 0) > 0}>
                      <div class="mt-1 border-t border-v2-border-border-weak pt-1.5 text-11-regular">
                        <div class="font-medium text-v2-text-text-strong">{language.t("herdr.workflow.findings")}</div>
                        <For each={plan().active?.findings ?? []}>
                          {(finding) => (
                            <div class="mt-0.5 text-v2-text-text-weak">
                              <span class="font-mono text-v2-text-text-strong">{finding.id}:</span> {finding.message}
                            </div>
                          )}
                        </For>
                      </div>
                    </Show>
                  </div>
                </Show>
              </>
            )}
          </Show>

          <Show when={terminals().length > 0}>
            <div class="mt-1.5 flex flex-wrap items-center gap-1.5 text-11-regular text-v2-text-text-weak">
              <span class="font-medium text-v2-text-text-base">{language.t("herdr.workflow.hcWorkers")}</span>
              <For each={terminals()}>
                {(term) => (
                  <span class="rounded bg-v2-surface-surface-base px-1.5 py-0.5 font-mono">
                    {term.name} ({term.status ?? term.state})
                  </span>
                )}
              </For>
            </div>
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
