import type { SessionInfo } from "@opencode/client/promise"
import { Button } from "@opencode/ui/button"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { readHerdrMembership } from "@/herdr/session"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { errorMessage } from "@/shell/layout/helpers"
import { showToast } from "@/shell/notifications/toast"

export function HerdrWorkflowPanel(props: { session: SessionInfo | undefined; working?: () => boolean }) {
  const server = useServerSDK()
  const language = useLanguage()

  type WorkflowView = Awaited<ReturnType<typeof server.api.experimental.herdr.workflow>>

  const [workflow, setWorkflow] = createSignal<WorkflowView | undefined>(undefined)
  const [expanded, setExpanded] = createSignal(false)
  const [approving, setApproving] = createSignal(false)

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
      ([active, sessionID]) => {
        if (!active || !sessionID) {
          setWorkflow(undefined)

          return
        }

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
  const terminals = () => workflow()?.terminals ?? []
  const doneCount = createMemo(() => state()?.packages.filter((item) => item.status === "done").length ?? 0)
  const totalCount = createMemo(() => state()?.packages.length ?? 0)

  const canApprove = createMemo(() => {
    const current = workflow()

    return Boolean(current?.state && !current.state.approved && current.missingAgreements.length === 0)
  })

  return (
    <Show when={state() || terminals().length > 0}>
      <div class="mb-2 rounded-lg border border-v2-border-border-base bg-v2-surface-surface-raised px-3 py-2 text-12-regular text-v2-text-text-base">
        <Show when={state()}>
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
                <div class="flex items-center gap-2">
                  <Show when={!plan().approved && (workflow()?.missingAgreements.length ?? 0) > 0}>
                    <span class="text-11-regular text-v2-text-text-weak">
                      {language.t("herdr.workflow.waiting", {
                        workers: workflow()?.missingAgreements.join(", ") ?? "",
                      })}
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
  )
}
