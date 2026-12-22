import type { HerdrWorkflowResponse } from "@opencode/client/promise"
import type { SessionRef } from "@opencode/plugin/gui"
import { createSignal, onCleanup, onMount, Show } from "solid-js"
import { createArtifactReader, useArtifactTranslate } from "@/herdr/artifact-viewer"
import { herdrProjectDirectory } from "@/herdr/session"
import { publishHerdrWorkflow, registerHerdrPoller, subscribeHerdrWorkflow } from "@/herdr/workflow-feed"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { useServer } from "@/runtime/server/current"

const POLL_MS = 3000

/** A session's plan, reports and notes beside its conversation, kept current while they show. */
export default function HerdrFilesPane(props: { session: Pick<SessionRef, "key" | "id"> }) {
  return (
    <Show when={props.session.key} keyed>
      <SessionFiles sessionID={props.session.id} />
    </Show>
  )
}

function SessionFiles(props: { sessionID: string }) {
  const server = useServerSDK()
  const currentServer = useServer()
  const language = useLanguage()
  const [workflow, setWorkflow] = createSignal<HerdrWorkflowResponse>()
  const [failed, setFailed] = createSignal(false)

  // One load at a time: the next starts POLL_MS after the previous answered. A failed one keeps the last files.
  onMount(() => {
    const closed = new AbortController()
    const unregister = registerHerdrPoller(currentServer.key, props.sessionID)

    const unsubscribe = subscribeHerdrWorkflow(currentServer.key, props.sessionID, (next) => {
      setWorkflow(next)
      setFailed(false)
    })

    let timer: ReturnType<typeof setTimeout> | undefined

    const load = async () => {
      const result = await server.api.experimental.herdr
        .workflow({ sessionID: props.sessionID }, { signal: closed.signal })
        .catch(() => undefined)

      if (closed.signal.aborted) return

      if (result) {
        setWorkflow(result)
        publishHerdrWorkflow(currentServer.key, props.sessionID, result)
      }

      setFailed(!result)
      timer = setTimeout(() => void load(), POLL_MS)
    }

    void load()
    onCleanup(() => {
      clearTimeout(timer)
      closed.abort()
      unsubscribe()
      unregister()
    })
  })

  return (
    <div data-component="herdr-files-pane" class="flex h-full min-h-0 flex-col gap-3 py-3">
      <Show when={failed()}>
        <p role="status" class="px-4 text-[13px] text-v2-text-text-muted">
          {language.t("herdr.project.files.failed")}
        </p>
      </Show>
      <Show when={workflow()}>{(current) => <Files sessionID={props.sessionID} workflow={current()} />}</Show>
    </div>
  )
}

function Files(props: { sessionID: string; workflow: HerdrWorkflowResponse }) {
  const translate = useArtifactTranslate()
  const context = useServer().ctx

  const reader = createArtifactReader({
    get sessionID() {
      return props.sessionID
    },
    get workflow() {
      return props.workflow
    },
    get projectDirectory() {
      const session = context.data.session.get(props.sessionID)

      return session ? herdrProjectDirectory(session, context.projects.list()) : ""
    },
    translate,
  })

  return (
    <>
      {reader.body("pane")}
      <div class="flex shrink-0 flex-wrap items-center gap-2 px-4">{reader.actions()}</div>
    </>
  )
}
