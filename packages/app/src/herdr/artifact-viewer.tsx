import type { HerdrRenderedReport, HerdrWorkflowResponse } from "@opencode/client/promise"
import { Badge } from "@opencode/ui/badge"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { uuid } from "@opencode/util/uuid"
import { createMemo, For, onCleanup, onMount, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { errorMessage } from "@/shell/layout/helpers"
import { showToast } from "@/shell/notifications/toast"

type ArtifactSource = Pick<HerdrWorkflowResponse, "hasPlan" | "artifacts">

/** What the viewer opens on. Without an `id`, the newest report or the first note. */
export type HerdrArtifactTarget = { readonly kind: "plan" | "report" | "note"; readonly id?: string }

type Artifact = {
  readonly key: string
  readonly kind: HerdrArtifactTarget["kind"]
  readonly id?: string
  readonly title: string
  readonly fileName: string
  /** The server's canonical bytes: shown and exported as they are. */
  readonly markdown: string
  readonly report?: HerdrRenderedReport
}

type ViewerProps = {
  workflow: ArtifactSource
  projectDirectory: string
  target?: HerdrArtifactTarget
}

/**
 * Shows a workflow's plan, reports and notes in a dialog for as long as it is mounted. The artifacts are those of the
 * response it was opened with, so an export always writes the text on the screen.
 */
export function HerdrArtifactViewer(props: ViewerProps & { onClose: () => void }) {
  const dialog = useDialog()
  const id = uuid()
  // The dialog opens a moment later. One whose owner is gone by then must not open.
  const opening = new AbortController()

  onMount(() => {
    void dialog.show(
      () => (
        <ArtifactDialog workflow={props.workflow} projectDirectory={props.projectDirectory} target={props.target} />
      ),
      () => props.onClose(),
      id,
      opening.signal,
    )
  })

  onCleanup(() => {
    opening.abort()
    dialog.close(id)
  })

  return null
}

function ArtifactDialog(props: ViewerProps) {
  const language = useLanguage()
  const platform = usePlatform()
  const artifacts = createMemo(() => listArtifacts(props.workflow))

  const [state, setState] = createStore<{ selected: string | undefined; exporting: boolean }>({
    selected: findTarget(artifacts(), props.target)?.key,
    exporting: false,
  })

  const selected = createMemo(() => artifacts().find((item) => item.key === state.selected) ?? artifacts()[0])
  const plan = () => artifacts().find((item) => item.kind === "plan")
  const reports = () => artifacts().filter((item) => item.kind === "report")
  const notes = () => artifacts().filter((item) => item.kind === "note")

  const exportSelected = async () => {
    const artifact = selected()

    if (!artifact || !platform.saveFile || state.exporting) return

    setState("exporting", true)

    await platform
      .saveFile(
        {
          title: language.t("herdr.export.title", { name: artifact.fileName }),
          defaultPath: joinPath(props.projectDirectory, artifact.fileName),
        },
        artifact.markdown,
      )
      .then((saved) => {
        if (saved) showToast({ variant: "success", title: language.t("herdr.export.saved") })
      })
      .catch((error: Error) => {
        const title = language.t("herdr.export.failed")
        showToast({ variant: "error", title, description: errorMessage(error, title) })
      })
      .finally(() => setState("exporting", false))
  }

  const entry = (item: Artifact, label: JSX.Element) => (
    <button
      type="button"
      data-action={`herdr-viewer-${item.kind}`}
      aria-current={selected() === item ? "true" : undefined}
      class="flex min-h-7 w-full min-w-0 shrink-0 items-center gap-2 rounded-[6px] px-1.5 py-1 text-start text-v2-text-text-muted hover:bg-v2-background-bg-layer-01 hover:text-v2-text-text-base aria-[current]:bg-v2-background-bg-layer-02 aria-[current]:text-v2-text-text-base"
      onClick={() => setState("selected", item.key)}
    >
      {label}
    </button>
  )

  return (
    <Dialog size="x-large">
      <DialogHeader>
        <DialogTitleGroup title={language.t("herdr.viewer.title")} />
      </DialogHeader>
      <DialogBody>
        <div
          data-component="herdr-artifact-viewer"
          class="flex min-h-0 flex-1 flex-col gap-2 px-4 text-[13px] leading-[var(--line-height-base)] text-v2-text-text-base sm:flex-row sm:gap-4"
        >
          {/* Stacked above the text, the list gives up its height first, so a short window still has text to read. */}
          <nav
            aria-label={language.t("herdr.viewer.title")}
            data-scrollable
            class="flex max-h-[clamp(3.5rem,calc(50dvh-9rem),10rem)] min-h-7 flex-col gap-3 overflow-y-auto sm:max-h-none sm:w-56 sm:shrink-0"
          >
            <Show when={plan()}>{(item) => entry(item(), language.t("herdr.project.plan"))}</Show>
            <Show when={reports().length > 0}>
              <section class="flex min-w-0 shrink-0 flex-col gap-0.5">
                <h3 class="px-1.5 font-medium">{language.t("herdr.viewer.reports")}</h3>
                <For each={reports()}>
                  {(item) =>
                    entry(
                      item,
                      <>
                        <bdi class="min-w-0 flex-1 truncate">{item.title}</bdi>
                        <Show when={item.report}>{(report) => <ReportStatus report={report()} />}</Show>
                      </>,
                    )
                  }
                </For>
              </section>
            </Show>
            <Show when={notes().length > 0}>
              <section class="flex min-w-0 shrink-0 flex-col gap-0.5">
                <h3 class="px-1.5 font-medium">{language.t("herdr.project.notes")}</h3>
                <For each={notes()}>{(item) => entry(item, <bdi class="min-w-0 truncate">{item.title}</bdi>)}</For>
              </section>
            </Show>
          </nav>
          {/* Keyed: every artifact starts at its own top. */}
          <Show
            when={selected()}
            keyed
            fallback={<p class="text-v2-text-text-muted">{language.t("herdr.viewer.empty")}</p>}
          >
            {(artifact) => (
              // The report's header scrolls with its text: pinned, its long hash would fill a short window.
              <section data-scrollable class="min-h-16 min-w-0 flex-1 overflow-y-auto sm:min-h-0">
                <Show when={artifact.report}>
                  {(report) => (
                    <div data-slot="herdr-viewer-report" class="mb-2 flex min-w-0 flex-wrap items-center gap-2">
                      <bdi class="font-medium">{report().packageID}</bdi>
                      <ReportStatus report={report()} />
                      <Show when={report().revisionHash}>
                        {(hash) => (
                          <span class="min-w-0 break-all text-v2-text-text-muted">
                            {language.t("herdr.viewer.revision", { hash: hash() })}
                          </span>
                        )}
                      </Show>
                    </div>
                  )}
                </Show>
                <pre
                  dir="auto"
                  data-slot="herdr-viewer-markdown"
                  class="m-0 select-text whitespace-pre-wrap break-words font-mono"
                >
                  {artifact.markdown}
                </pre>
              </section>
            )}
          </Show>
        </div>
      </DialogBody>
      <DialogFooter>
        {/* Only the desktop app has a native save dialog. */}
        <Show when={platform.saveFile}>
          <Button
            data-action="herdr-export"
            variant="contrast"
            disabled={!selected() || state.exporting}
            onClick={() => void exportSelected()}
          >
            {language.t("herdr.export.action")}
          </Button>
        </Show>
      </DialogFooter>
    </Dialog>
  )
}

function ReportStatus(props: { report: HerdrRenderedReport }) {
  const language = useLanguage()

  return (
    <>
      <Show when={props.report.active}>
        <Badge variant="accent">{language.t("herdr.viewer.active")}</Badge>
      </Show>
      <Show when={props.report.verdict}>
        {(verdict) => <Badge variant={verdict() === "FAIL" ? "danger" : "neutral"}>{verdict()}</Badge>}
      </Show>
    </>
  )
}

function listArtifacts(workflow: ArtifactSource): Artifact[] {
  const plan = workflow.hasPlan ? workflow.artifacts.plan : undefined

  return [
    ...(plan
      ? [{ key: "plan", kind: "plan" as const, title: "Plan", fileName: "Plan.md", markdown: plan.markdown }]
      : []),
    ...workflow.artifacts.reports.map((report) => ({
      key: `report:${report.id}`,
      kind: "report" as const,
      id: report.id,
      title: report.packageID,
      fileName: markdownFileName(`Report-${report.id}`),
      markdown: report.markdown,
      report,
    })),
    ...workflow.artifacts.notes.map((note) => ({
      key: `note:${note.id}`,
      kind: "note" as const,
      id: note.id,
      title: note.title,
      fileName: markdownFileName(note.title),
      markdown: note.markdown,
    })),
  ]
}

function findTarget(artifacts: readonly Artifact[], target: HerdrArtifactTarget | undefined) {
  if (!target) return

  const candidates = artifacts.filter((item) => item.kind === target.kind)

  if (target.id !== undefined) return candidates.find((item) => item.id === target.id)

  // The server lists reports oldest first.
  return target.kind === "report" ? candidates.at(-1) : candidates[0]
}

/** Keeps the name valid on every desktop system, and short enough for its 255-byte limit in any script. */
function markdownFileName(name: string) {
  const valid = name.replace(/[<>:"/\\|?*#\u0000-\u001f]+/g, "-")
  const short = Array.from(valid).slice(0, 60).join("")

  return `${short.replace(/^[. ]+|[. ]+$/g, "") || "Note"}.md`
}

function joinPath(directory: string, name: string) {
  const separator = /^(?:[a-z]:)?\\/i.test(directory) ? "\\" : "/"

  return directory.endsWith(separator) ? `${directory}${name}` : `${directory}${separator}${name}`
}
