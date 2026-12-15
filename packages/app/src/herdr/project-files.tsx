import type { HerdrProjectWorkflowItem, HerdrWorkflowResponse } from "@opencode/client/promise"
import { Button } from "@opencode/ui/button"
import { Loader } from "@opencode/ui/loader"
import { TextInput } from "@opencode/ui/text-input"
import { Textarea } from "@opencode/ui/textarea"
import { createSignal, For, Match, onCleanup, onMount, Show, Switch, type Accessor, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { HerdrArtifactViewer, type HerdrArtifactTarget } from "@/herdr/artifact-viewer"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { useServer } from "@/runtime/server/current"
import { sessionLabel } from "@/session/title"
import { sessionHref } from "@/shell/routes/session"

export type ProjectScope = { readonly projectID: string; readonly directory: string }

type Note = NonNullable<NonNullable<HerdrWorkflowResponse["state"]>["notes"]>[number]

type NoteDraft = { readonly noteID?: string; readonly title: string; readonly content: string }

/** A save is unconfirmed when no full answer came in time: the server may or may not have saved the note. */
type SaveResult = "saved" | "failed" | "unconfirmed"

/** A save that did not succeed after its editor was closed. */
type SaveProblem = { readonly title: string; readonly result: Exclude<SaveResult, "saved"> }

type Load<T> =
  | { readonly status: "loading" }
  | { readonly status: "failed" }
  | { readonly status: "ready"; readonly value: T }

// As long as the request queue waits for response headers. The queue does not limit the body, so this covers both.
const NOTE_SAVE_TIMEOUT_MS = 60_000

const fileAction = "rounded-[4px] text-start enabled:hover:text-v2-text-text-base enabled:hover:underline"

const card = "flex min-w-0 flex-col gap-3 rounded-lg border border-v2-border-border-base p-3"

/**
 * The saved plans, reports and notes of one project's Herdr coordinators. It reads its project once: key it by the
 * project to show another one.
 */
export function HerdrProjectFiles(props: { scope: ProjectScope }) {
  const sdk = useServerSDK()
  const language = useLanguage()

  const coordinators = createLoad(async (signal) => {
    const scope = props.scope

    const result = await sdk.api.experimental.herdr.projectWorkflows(
      scope.projectID === "global"
        ? { projectID: scope.projectID, directory: scope.directory }
        : { projectID: scope.projectID },
      { signal },
    )

    return result.items
  })

  return (
    <LoadView load={coordinators} failed={language.t("herdr.project.files.failed")}>
      {(items) => (
        <For each={items()} fallback={<p class="text-v2-text-text-muted">{language.t("herdr.project.files.empty")}</p>}>
          {(item) => <CoordinatorFiles item={item} projectDirectory={props.scope.directory} />}
        </For>
      )}
    </LoadView>
  )
}

function CoordinatorFiles(props: { item: HerdrProjectWorkflowItem; projectDirectory: string }) {
  const server = useServer()
  const sdk = useServerSDK()
  const language = useLanguage()
  // The open editor and the note it edits; a new note has none.
  const [editor, setEditor] = createSignal<{ readonly note?: Note }>()
  const [problems, setProblems] = createSignal<readonly SaveProblem[]>([])
  // The viewer keeps the response it was opened on.
  const [viewing, setViewing] = createSignal<{ workflow: HerdrWorkflowResponse; target: HerdrArtifactTarget }>()

  const openEditor = (note?: Note) => {
    setProblems([])
    setEditor({ note })
  }

  const workflow = createLoad((signal) =>
    sdk.api.experimental.herdr.workflow({ sessionID: props.item.sessionID }, { signal }),
  )

  const loaded = () => {
    const state = workflow.state()

    return state.status === "ready" ? state.value : undefined
  }

  const view = (target: HerdrArtifactTarget) => {
    const current = loaded()

    if (current) setViewing({ workflow: current, target })
  }

  // A response carries every note saved before it, so saves run one at a time, also when Cancel closed the editor of an
  // earlier one: sent together, a late response would replace the list with an older one.
  let last = Promise.resolve()

  const save = (note: NoteDraft): Promise<SaveResult> => {
    const sessionID = props.item.sessionID

    const result = last
      .then(async () => {
        const response = await withinSaveTimeout((signal) =>
          sdk.api.experimental.herdr.saveNote({ sessionID, ...note }, { signal }),
        )

        if (response) {
          workflow.replace(response)

          return "saved" as const
        }

        // Shows the note if the server saved it. The next save's response replaces this read, whichever comes first.
        workflow.refresh()

        return "unconfirmed" as const
      })
      .catch(() => "failed" as const)

    last = result.then(() => undefined)

    return result
  }

  return (
    <article data-slot="herdr-project-coordinator" class={card}>
      <h3 class="min-w-0 truncate font-medium">
        <a href={sessionHref(server.key, props.item.sessionID)} class="hover:underline">
          <bdi>{sessionLabel({ title: props.item.title })}</bdi>
        </a>
      </h3>
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-v2-text-text-muted">
        <Show when={props.item.hasPlan}>
          <button
            type="button"
            data-slot="herdr-project-plan"
            data-action="herdr-view-plan"
            class={`flex flex-wrap items-center gap-2 ${fileAction}`}
            disabled={!loaded()?.hasPlan || !loaded()?.artifacts.plan}
            onClick={() => view({ kind: "plan" })}
          >
            <span class="text-v2-text-text-base">{language.t("herdr.project.plan")}</span>
            <span>{language.t(props.item.approved ? "herdr.workflow.locked" : "herdr.workflow.draft")}</span>
            <span>
              {language.t("herdr.workflow.progress", {
                done: props.item.packagesDone,
                total: props.item.packagesTotal,
              })}
            </span>
          </button>
        </Show>
        <button
          type="button"
          data-slot="herdr-project-reports"
          data-action="herdr-view-reports"
          class={fileAction}
          disabled={!loaded()?.artifacts.reports.length}
          onClick={() => view({ kind: "report" })}
        >
          {language.plural("herdr.project.reports", props.item.reportCount)}
        </button>
      </div>
      <LoadView load={workflow} failed={language.t("herdr.project.notes.failed")}>
        {(current) => (
          <div data-slot="herdr-project-notes" class="flex min-w-0 flex-col gap-2">
            <div class="flex h-7 items-center justify-between gap-2">
              <h4 class="font-medium">{language.t("herdr.project.notes")}</h4>
              <Show when={!editor()}>
                <Button data-action="herdr-note-new" size="small" variant="ghost" onClick={() => openEditor()}>
                  {language.t("herdr.project.note.new")}
                </Button>
              </Show>
            </div>
            <For
              each={current().state?.notes ?? []}
              fallback={<p class="text-v2-text-text-muted">{language.t("herdr.project.notes.empty")}</p>}
            >
              {(note) => (
                <div data-slot="herdr-project-note" class="flex min-w-0 items-start justify-between gap-2">
                  <div class="min-w-0 flex-1">
                    <button
                      type="button"
                      dir="auto"
                      data-action="herdr-view-note"
                      aria-label={language.t("herdr.viewer.openNamed", { title: note.title })}
                      class={`block max-w-full break-words ${fileAction}`}
                      disabled={!current().artifacts.notes.some((item) => item.id === note.id)}
                      onClick={() => view({ kind: "note", id: note.id })}
                    >
                      {note.title}
                    </button>
                    <div dir="auto" class="line-clamp-3 whitespace-pre-wrap break-words text-v2-text-text-muted">
                      {note.content}
                    </div>
                  </div>
                  <Show when={!editor()}>
                    <Button
                      data-action="herdr-note-edit"
                      size="small"
                      variant="ghost"
                      aria-label={language.t("herdr.project.note.editNamed", { title: note.title })}
                      onClick={() => openEditor(note)}
                    >
                      {language.t("common.edit")}
                    </Button>
                  </Show>
                </div>
              )}
            </For>
            <For each={problems()}>
              {(problem) => (
                <p role="alert" data-slot="herdr-note-problem" class="break-words text-v2-state-fg-danger">
                  {language.t(
                    problem.result === "failed"
                      ? "herdr.project.note.saveFailedNamed"
                      : "herdr.project.note.saveUnconfirmedNamed",
                    { title: problem.title },
                  )}
                </p>
              )}
            </For>
            <Show when={editor()} keyed>
              {(open) => (
                <NoteEditor
                  note={open.note}
                  save={save}
                  close={() => setEditor(undefined)}
                  onProblem={(problem) => setProblems((items) => [...items, problem])}
                />
              )}
            </Show>
          </div>
        )}
      </LoadView>
      <Show when={viewing()} keyed>
        {(open) => (
          <HerdrArtifactViewer
            sessionID={props.item.sessionID}
            workflow={open.workflow}
            target={open.target}
            projectDirectory={props.projectDirectory}
            onClose={() => setViewing(undefined)}
          />
        )}
      </Show>
    </article>
  )
}

function NoteEditor(props: {
  note: Note | undefined
  save: (note: NoteDraft) => Promise<SaveResult>
  close: () => void
  /** Reports a save that did not succeed after this editor was closed. */
  onProblem: (problem: SaveProblem) => void
}) {
  const language = useLanguage()

  const [state, setState] = createStore<{
    title: string
    content: string
    phase: "editing" | "saving" | "failed" | "unconfirmed" | "closed"
  }>({ title: props.note?.title ?? "", content: props.note?.content ?? "", phase: "editing" })

  const canSave = () => state.phase !== "saving" && !!state.title.trim() && !!state.content.trim()

  const save = () => {
    if (!canSave()) return

    setState("phase", "saving")
    const title = state.title

    void props.save({ noteID: props.note?.id, title, content: state.content }).then((result) => {
      // Cancel may have closed this editor while the save was on its way.
      if (state.phase !== "saving") return result === "saved" ? undefined : props.onProblem({ title, result })

      if (result === "saved") return props.close()
      setState("phase", result)
    })
  }

  onCleanup(() => setState("phase", "closed"))

  return (
    <div data-slot="herdr-note-editor" class="flex min-w-0 flex-col gap-2">
      <label class="flex min-w-0 flex-col gap-1">
        <span>{language.t("herdr.project.note.title")}</span>
        <TextInput
          dir="auto"
          maxLength={200}
          value={state.title}
          disabled={state.phase === "saving"}
          onInput={(event) => setState("title", event.currentTarget.value)}
        />
      </label>
      <label class="flex min-w-0 flex-col gap-1">
        <span>{language.t("herdr.project.note.content")}</span>
        <Textarea
          dir="auto"
          rows={6}
          maxLength={16_000}
          value={state.content}
          disabled={state.phase === "saving"}
          onInput={(event) => setState("content", event.currentTarget.value)}
        />
      </label>
      <Show when={state.phase === "failed" || state.phase === "unconfirmed"}>
        <p role="alert" class="text-v2-state-fg-danger">
          {language.t(
            state.phase === "failed" ? "herdr.project.note.saveFailed" : "herdr.project.note.saveUnconfirmed",
          )}
        </p>
      </Show>
      <div class="flex justify-end gap-2">
        <Button data-action="herdr-note-cancel" size="small" variant="ghost" onClick={() => props.close()}>
          {language.t("common.cancel")}
        </Button>
        <Button data-action="herdr-note-save" size="small" variant="contrast" disabled={!canSave()} onClick={save}>
          {language.t(state.phase === "saving" ? "common.saving" : "common.save")}
        </Button>
      </div>
    </div>
  )
}

/**
 * The answer to `request`, or undefined when it is not complete within NOTE_SAVE_TIMEOUT_MS. The request queue limits
 * only the wait for response headers; the abort here also closes a response body that stalls after them. The wait ends
 * before the abort, so a request that rejects because of it still counts as unanswered.
 */
async function withinSaveTimeout<T>(request: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController()
  const expired = Promise.withResolvers<undefined>()

  const timer = setTimeout(() => {
    expired.resolve(undefined)
    controller.abort()
  }, NOTE_SAVE_TIMEOUT_MS)

  return Promise.race([request(controller.signal), expired.promise]).finally(() => clearTimeout(timer))
}

/**
 * Runs `request` while its owner lives. A new run, a replacement and the owner's cleanup abort the current run, and an
 * aborted run never reaches the screen, even when its transport ignores the signal.
 */
function createLoad<T>(request: (signal: AbortSignal) => Promise<T>) {
  const [state, setState] = createSignal<Load<T>>({ status: "loading" })
  const set = (next: Load<T>) => setState(() => next)
  let controller = new AbortController()
  let disposed = false

  const run = (failed: () => void) => {
    if (disposed) return

    controller.abort()
    const current = new AbortController()
    controller = current
    void request(current.signal).then(
      (value) => {
        if (!current.signal.aborted) set({ status: "ready", value })
      },
      () => {
        if (!current.signal.aborted) failed()
      },
    )
  }

  const start = () => {
    set({ status: "loading" })
    run(() => set({ status: "failed" }))
  }

  onMount(start)
  onCleanup(() => {
    disposed = true
    controller.abort()
  })

  return {
    state,
    start,
    /** Reads again behind the current value, which stays when the read fails. */
    refresh: () => run(() => {}),
    replace(value: T) {
      controller.abort()
      set({ status: "ready", value })
    },
  }
}

function LoadView<T>(props: {
  load: { readonly state: Accessor<Load<T>>; readonly start: () => void }
  failed: string
  children: (value: Accessor<T>) => JSX.Element
}) {
  const language = useLanguage()

  const ready = () => {
    const state = props.load.state()

    return state.status === "ready" ? state : undefined
  }

  return (
    <Switch
      fallback={
        <div role="status" aria-label={language.t("common.loading")} class="flex h-7 items-center">
          <Loader />
        </div>
      }
    >
      <Match when={props.load.state().status === "failed"}>
        <div role="alert" class="flex flex-wrap items-center gap-2 text-v2-state-fg-danger">
          <span>{props.failed}</span>
          <Button size="small" variant="neutral" onClick={() => props.load.start()}>
            {language.t("common.retry")}
          </Button>
        </div>
      </Match>
      <Match when={ready()}>{(state) => props.children(() => state().value)}</Match>
    </Switch>
  )
}
