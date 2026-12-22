import {
  ClientError,
  type HerdrRenderedReport,
  type HerdrTranslateResponse,
  type HerdrWorkerReport,
  type HerdrWorkflowResponse,
  isServiceUnavailableError,
} from "@opencode/client/promise"
import { agentName } from "@opencode/gui-plugins/herdr-agents/status"
import { Markdown } from "@opencode/session-ui/markdown"
import { Badge } from "@opencode/ui/badge"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { Icon } from "@opencode/ui/icon"
import { Loader } from "@opencode/ui/loader"
import { Select } from "@opencode/ui/select"
import { uuid } from "@opencode/util/uuid"
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import {
  createArtifactTranslationState,
  selectArtifactTranslationView,
  transitionArtifactTranslation,
  type ArtifactReference,
  type ArtifactTranslationEffect,
  type ArtifactTranslationEvent,
} from "@/herdr/artifact-translation-machine"
import { useLanguage, type Locale } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import type { ServerApi } from "@/runtime/server/api"
import { useServerSDK } from "@/runtime/server/client"
import { useServer } from "@/runtime/server/current"
import { useSettings } from "@/settings/model"
import { errorMessage } from "@/shell/layout/helpers"
import { showToast } from "@/shell/notifications/toast"

export type ArtifactSource = Pick<HerdrWorkflowResponse, "hasPlan" | "artifacts">

/** What the viewer opens on. Without an `id`, the newest report or the first note. */
export type HerdrArtifactTarget = { readonly kind: "plan" | "report" | "note"; readonly id?: string }

type Artifact = {
  readonly key: string
  readonly title: string
  readonly fileName: string
  /** The server's canonical bytes: shown and exported as they are. */
  readonly markdown: string
  /** Names this revision, so a translation never reads a newer one. */
  readonly contentHash: string
  readonly report?: HerdrRenderedReport
  readonly answer?: HerdrWorkerReport
} & (
  | { readonly kind: "plan"; readonly id?: undefined }
  | { readonly kind: "report" | "answer" | "note"; readonly id: string }
)

type TranslateRequest = ServerApi["experimental"]["herdr"]["translate"] & {
  readonly modelKey?: () => string
}

type ViewerProps = {
  /** The coordinator the workflow belongs to. */
  sessionID: string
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
  // Read here, not in the dialog: over another dialog, the content renders under that dialog's owner, not this one.
  const translate = useArtifactTranslate()
  const id = uuid()
  // The dialog opens a moment later. One whose owner is gone by then must not open.
  const opening = new AbortController()

  onMount(() => {
    void dialog.show(
      () => (
        <ArtifactDialog
          sessionID={props.sessionID}
          workflow={props.workflow}
          projectDirectory={props.projectDirectory}
          target={props.target}
          translate={translate}
        />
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

/** Asks the current server for a translation, by the model chosen in Settings at that moment. */
export function useArtifactTranslate(): TranslateRequest {
  const sdk = useServerSDK()
  const server = useServer()
  const settings = useSettings()
  const chosen = () => settings.herdr.get(server.key)?.translator

  return Object.assign(
    (
      input: Parameters<ServerApi["experimental"]["herdr"]["translate"]>[0],
      options?: Parameters<ServerApi["experimental"]["herdr"]["translate"]>[1],
    ) => sdk.api.experimental.herdr.translate({ ...input, model: chosen() }, options),
    {
      modelKey: () => {
        const model = chosen()

        return model ? `${model.providerID}/${model.id}` : ""
      },
    },
  )
}

function ArtifactDialog(props: ViewerProps & { translate: TranslateRequest }) {
  const language = useLanguage()
  const reader = createArtifactReader(props)

  return (
    <Dialog size="x-large">
      <DialogHeader>
        <DialogTitleGroup title={language.t("herdr.viewer.title")} />
      </DialogHeader>
      <DialogBody>{reader.body("dialog")}</DialogBody>
      <DialogFooter>{reader.actions()}</DialogFooter>
    </Dialog>
  )
}

/**
 * The file list, the text of the picked file and its actions, for a dialog or a pane beside the conversation. The
 * workflow may change while it shows: the reader keeps their file and place, and a translation goes once its file
 * changed.
 */
export function createArtifactReader(props: ViewerProps & { translate: TranslateRequest }) {
  const language = useLanguage()
  const platform = usePlatform()

  // An unchanged file keeps its object, so a refresh leaves its row, focus and text alone.
  const artifacts = createMemo<readonly Artifact[]>((previous) => {
    const known = new Map(previous.map((item) => [item.key, item]))

    return listArtifacts(props.workflow).map((item) => {
      const existing = known.get(item.key)

      return existing && sameArtifact(existing, item) ? existing : item
    })
  }, [])

  const initial = untrack(() => findTarget(artifacts(), props.target))

  const [state, setState] = createStore<{
    selected: string | undefined
    /** The picked report's package. Closing a round renames its report, and the reader stays on that package. */
    packageID: string | undefined
    /** The language to translate into. The reader's choice stays while they move between files. */
    target: Locale | undefined
    exporting: boolean
  }>({
    selected: initial?.key,
    packageID: initial?.report?.packageID,
    target: untrack(() => (language.locale() === "en" ? undefined : language.locale())),
    exporting: false,
  })

  const selected = createMemo(
    () =>
      artifacts().find((item) => item.key === state.selected) ??
      artifacts().findLast((item) => item.report !== undefined && item.report.packageID === state.packageID) ??
      artifacts()[0],
  )

  const plan = () => artifacts().find((item) => item.kind === "plan")
  const reports = () => artifacts().filter((item) => item.kind === "report")
  const answers = () => artifacts().filter((item) => item.kind === "answer")
  const notes = () => artifacts().filter((item) => item.kind === "note")

  const time = createMemo(() => new Intl.DateTimeFormat(language.intl(), { dateStyle: "medium", timeStyle: "short" }))

  const cachedTranslations = new Map<string, HerdrTranslateResponse>()
  onCleanup(() => cachedTranslations.clear())

  const translation = createArtifactTranslation(async (input, signal) => {
    const key = translationCacheKey(props.sessionID, input.artifact, input.targetLanguage, props.translate.modelKey?.())
    const hit = key ? cachedTranslations.get(key) : undefined

    if (hit) return hit

    const result = await props.translate({ sessionID: props.sessionID, ...input }, { signal })

    if (key && !signal.aborted) {
      if (cachedTranslations.size >= 32) {
        const oldest = cachedTranslations.keys().next().value

        if (oldest !== undefined) cachedTranslations.delete(oldest)
      }

      cachedTranslations.set(key, result)
    }

    return result
  })

  // The stored files are English, so English is never a target.
  const targets = createMemo(() =>
    language.locales.flatMap((locale) => (locale === "en" ? [] : [{ value: locale, label: language.label(locale) }])),
  )

  // A translation belongs to one revision of one file, whether the reader picks another or a refresh brings it.
  createEffect(
    on(selected, (artifact) => {
      if (artifact) translation.dispatch({ type: "artifact.changed", artifactKey: revisionKey(artifact) })
    }),
  )

  const setTarget = (target: Locale) => {
    translation.dispatch({ type: "language.changed", targetLanguage: language.label(target) })
    setState("target", target)
  }

  const translateSelected = () => {
    const artifact = selected()

    if (!artifact || !state.target) return

    translation.dispatch({
      type: "translate.requested",
      artifactKey: revisionKey(artifact),
      artifact: artifactReference(artifact),
      targetLanguage: language.label(state.target),
    })
  }

  // Always the stored English text, also while its translation is on the screen.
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
      class="flex min-h-7 w-full min-w-0 shrink-0 items-center gap-2 rounded-[var(--glass-radius-row)] px-2 py-1 text-start text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base aria-[current]:bg-[var(--glass-control)] aria-[current]:text-v2-text-text-base aria-[current]:shadow-[var(--glass-shadow-control)]"
      onClick={() => setState({ selected: item.key, packageID: item.report?.packageID })}
    >
      {label}
    </button>
  )

  const body = (placement: "dialog" | "pane") => (
    <div
      data-component="herdr-artifact-viewer"
      class="flex min-h-0 flex-1 flex-col gap-4 px-4 text-[13px] leading-[var(--line-height-base)] text-v2-text-text-base"
      classList={{ "sm:flex-row sm:gap-4": placement === "dialog" }}
    >
      {/* Stacked above the text, the list gives up its height first, so a short window still has text to read. */}
      <nav
        aria-label={language.t("herdr.viewer.title")}
        data-scrollable
        class="glass-inset flex max-h-[clamp(3.5rem,calc(50dvh-9rem),14rem)] min-h-7 shrink-0 flex-col gap-3 overflow-y-auto p-2"
        classList={{ "sm:max-h-none sm:w-56 sm:shrink-0": placement === "dialog" }}
      >
        <section class="flex min-w-0 shrink-0 flex-col gap-0.5">
          <Show
            when={plan()}
            fallback={
              <p data-slot="herdr-viewer-no-plan" class="px-2 py-1 text-v2-text-text-muted">
                {language.t("herdr.viewer.noPlan")}
              </p>
            }
          >
            {(item) =>
              entry(
                item(),
                <>
                  <Icon name="file-document" class="shrink-0" />
                  {language.t("herdr.project.plan")}
                </>,
              )
            }
          </Show>
        </section>
        <Show when={reports().length + answers().length > 0}>
          <section class="flex min-w-0 shrink-0 flex-col gap-0.5">
            <h3 class="px-2 text-v2-text-text-faint">{language.t("herdr.viewer.reports")}</h3>
            <For each={answers()}>
              {(item) =>
                entry(
                  item,
                  <>
                    <span class="min-w-0 flex-1 truncate">
                      <bdi>{item.title}</bdi>
                    </span>
                    <Show when={item.answer}>
                      {(answer) => <span class="shrink-0 text-v2-text-text-faint">{time().format(answer().at)}</span>}
                    </Show>
                  </>,
                )
              }
            </For>
            <For each={reports()}>
              {(item) =>
                entry(
                  item,
                  <>
                    <span class="min-w-0 flex-1 truncate">
                      <bdi>{item.title}</bdi>
                    </span>
                    <Show when={item.report}>{(report) => <ReportStatus report={report()} />}</Show>
                  </>,
                )
              }
            </For>
          </section>
        </Show>
        <Show when={notes().length > 0}>
          <section class="flex min-w-0 shrink-0 flex-col gap-0.5">
            <h3 class="px-2 text-v2-text-text-faint">{language.t("herdr.project.notes")}</h3>
            <For each={notes()}>
              {(item) =>
                entry(
                  item,
                  <span class="min-w-0 truncate">
                    <bdi>{item.title}</bdi>
                  </span>,
                )
              }
            </For>
          </section>
        </Show>
      </nav>
      {/* Keyed by file: every file starts at its own top, and a refresh of the open one keeps the reader's place. */}
      <Show
        when={selected()?.key}
        keyed
        fallback={<p class="text-v2-text-text-muted">{language.t("herdr.viewer.empty")}</p>}
      >
        {(_key) => (
          // In a short window a long error shrinks to one line and scrolls, so the text keeps at least two.
          <div class="flex min-h-16 min-w-0 flex-1 flex-col gap-1 sm:min-h-0">
            <Show when={translation.view().failure}>
              {(failure) => (
                <p
                  role="alert"
                  dir="auto"
                  data-slot="herdr-translate-error"
                  data-scrollable
                  class="max-h-20 min-h-5 shrink overflow-y-auto break-words text-v2-state-fg-danger"
                >
                  {failure().reason === "timeout"
                    ? language.t("herdr.translate.timeout")
                    : failure().message || language.t("herdr.translate.failed")}
                </p>
              )}
            </Show>
            {/* The report's header scrolls with its text: pinned, its long hash would fill a short window. */}
            <section data-scrollable class="min-h-10 flex-1 overflow-y-auto">
              <Show when={selected()?.report}>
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
              <Show when={translation.view().text !== undefined && translation.view().translation}>
                {(translated) => (
                  <p data-slot="herdr-translate-model" class="mb-2 break-words text-v2-text-text-muted">
                    {language.t("herdr.translate.model", {
                      model: `${translated().model.providerID}/${translated().model.id}`,
                    })}
                  </p>
                )}
              </Show>
              <div dir="auto" data-slot="herdr-viewer-markdown" class="select-text break-words pb-4">
                <Markdown text={translation.view().text ?? selected()?.markdown ?? ""} />
              </div>
            </section>
          </div>
        )}
      </Show>
    </div>
  )

  const actions = () => (
    <>
      <Show when={selected()}>
        <div class="me-auto flex min-w-0 flex-wrap items-center gap-2">
          <Select
            data-action="herdr-translate-target"
            aria-label={language.t("herdr.translate.target")}
            placeholder={language.t("herdr.translate.placeholder")}
            options={targets()}
            current={targets().find((option) => option.value === state.target)}
            value={(option) => option.value}
            label={(option) => option.label}
            placement="top-start"
            gutter={6}
            onSelect={(option) => option && setTarget(option.value)}
          />
          <Button
            data-action="herdr-translate"
            aria-live="polite"
            disabled={!state.target || translation.view().translating}
            onClick={translateSelected}
          >
            <Show when={translation.view().translating} fallback={language.t("herdr.translate.action")}>
              <Loader class="size-4 shrink-0" />
              {language.t("herdr.translate.translating")}
            </Show>
          </Button>
          <Show when={translation.view().translation}>
            {(translated) => (
              <Button
                data-action="herdr-translate-view"
                variant="ghost"
                onClick={() =>
                  translation.dispatch({
                    type: "view.changed",
                    showing: translated().showing === "translation" ? "original" : "translation",
                  })
                }
              >
                {language.t(
                  translated().showing === "translation"
                    ? "herdr.translate.showOriginal"
                    : "herdr.translate.showTranslation",
                )}
              </Button>
            )}
          </Show>
        </div>
      </Show>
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
    </>
  )

  return { body, actions }
}

/** Runs the translation machine's effects: the request, its abort and its timeout. Nothing it returns is stored. */
function createArtifactTranslation(
  translate: (
    input: { readonly artifact: ArtifactReference; readonly targetLanguage: string },
    signal: AbortSignal,
  ) => Promise<HerdrTranslateResponse>,
) {
  const language = useLanguage()
  const [machine, setMachine] = createSignal(createArtifactTranslationState())
  let controller: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const dispatch = (event: ArtifactTranslationEvent) => {
    const previous = untrack(machine)
    const next = transitionArtifactTranslation(previous, event)

    if (next.state !== previous) setMachine(next.state)
    next.effects.forEach(run)
  }

  const run = (effect: ArtifactTranslationEffect) => {
    if (effect.type === "translate") {
      const request = new AbortController()
      controller = request

      void Promise.try(() =>
        translate({ artifact: effect.artifact, targetLanguage: effect.targetLanguage }, request.signal),
      ).then(
        (result) =>
          dispatch({
            type: "translate.succeeded",
            attempt: effect.attempt,
            text: result.translated,
            model: result.model,
          }),
        (error: Error) =>
          dispatch(
            isTransportTimeout(error)
              ? { type: "translate.timed-out", attempt: effect.attempt }
              : {
                  type: "translate.failed",
                  attempt: effect.attempt,
                  message:
                    isServiceUnavailableError(error) && error.service === "herdr free translation"
                      ? language.t("herdr.translate.freeUnavailable")
                      : errorMessage(error, ""),
                },
          ),
      )

      return
    }

    if (effect.type === "abort") return controller?.abort()

    clearTimeout(timer)

    if (effect.type === "timer.stop") return

    timer = setTimeout(() => dispatch({ type: "translate.timed-out", attempt: effect.attempt }), effect.timeoutMs)
  }

  onCleanup(() => dispatch({ type: "disposed" }))

  return { dispatch, view: createMemo(() => selectArtifactTranslationView(machine())) }
}

/** The app's request queue gives up on a server that sends no response headers, well before the translation's timer. */
function isTransportTimeout(error: Error) {
  return (
    error instanceof ClientError &&
    error.reason === "Transport" &&
    error.cause instanceof Error &&
    error.cause.name === "TimeoutError"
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
      ? [
          {
            key: "plan",
            kind: "plan" as const,
            title: "Plan",
            fileName: "Plan.md",
            markdown: plan.markdown,
            contentHash: plan.contentHash,
          },
        ]
      : []),
    ...workflow.artifacts.reports.map((report) => ({
      key: `report:${report.id}`,
      kind: "report" as const,
      id: report.id,
      title: report.packageID,
      fileName: markdownFileName(`Report-${report.id}`),
      markdown: report.markdown,
      contentHash: report.contentHash,
      report,
    })),
    ...workflow.artifacts.answers.map((answer) => ({
      key: `answer:${answer.worker}`,
      kind: "answer" as const,
      id: answer.worker,
      title: agentName({ id: answer.worker, name: answer.name }),
      fileName: markdownFileName(`Report-${agentName({ id: answer.worker, name: answer.name })}`),
      markdown: answer.markdown,
      contentHash: answer.contentHash,
      answer,
    })),
    ...workflow.artifacts.notes.map((note) => ({
      key: `note:${note.id}`,
      kind: "note" as const,
      id: note.id,
      title: note.title,
      fileName: markdownFileName(note.title),
      markdown: note.markdown,
      contentHash: note.contentHash,
    })),
  ]
}

const revisionKey = (artifact: Artifact) => `${artifact.key}@${artifact.contentHash}`

function sameArtifact(a: Artifact, b: Artifact) {
  return (
    a.contentHash === b.contentHash &&
    a.title === b.title &&
    a.answer?.at === b.answer?.at &&
    a.report?.active === b.report?.active &&
    a.report?.verdict === b.report?.verdict &&
    a.report?.revisionHash === b.report?.revisionHash
  )
}

function artifactReference(artifact: Artifact): ArtifactReference {
  if (artifact.kind === "plan") return { kind: "plan", contentHash: artifact.contentHash }

  if (artifact.kind === "report") {
    return { kind: "report", reportID: artifact.id, contentHash: artifact.contentHash }
  }

  if (artifact.kind === "answer") {
    return { kind: "answer", worker: artifact.id, contentHash: artifact.contentHash }
  }

  return { kind: "note", noteID: artifact.id, contentHash: artifact.contentHash }
}

function translationCacheKey(
  sessionID: string,
  artifact: ArtifactReference,
  targetLanguage: string,
  modelKey: string | undefined,
) {
  if (!artifact.contentHash) return

  if (artifact.kind === "plan") {
    return `${sessionID}\u0000plan@${artifact.contentHash}\u0000${targetLanguage}\u0000${modelKey ?? ""}`
  }

  if (artifact.kind === "report") {
    return `${sessionID}\u0000report:${artifact.reportID}@${artifact.contentHash}\u0000${targetLanguage}\u0000${modelKey ?? ""}`
  }

  if (artifact.kind === "answer") {
    return `${sessionID}\u0000answer:${artifact.worker}@${artifact.contentHash}\u0000${targetLanguage}\u0000${modelKey ?? ""}`
  }

  return `${sessionID}\u0000note:${artifact.noteID}@${artifact.contentHash}\u0000${targetLanguage}\u0000${modelKey ?? ""}`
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
