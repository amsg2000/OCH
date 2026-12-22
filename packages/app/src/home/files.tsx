import { Button } from "@opencode/ui/button"
import { toaster } from "@opencode/ui/toast"
import { isServiceUnavailableError } from "@opencode/client/promise"
import { Herdr } from "@opencode/schema/herdr"
import { uuid } from "@opencode/util/uuid"
import type { ModelRef } from "@opencode/client/promise"
import { createEffect, createMemo, createSignal, lazy, onCleanup, Show, Suspense } from "solid-js"
import { HerdrProjectFiles } from "@/herdr/project-files"
import { herdrMembership } from "@/herdr/session"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { ServerProvider } from "@/runtime/server/current"
import { ServerConnection } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"
import { useSettings } from "@/settings/model"
import { errorMessage } from "@/shell/layout/helpers"
import { showToast } from "@/shell/notifications/toast"
import { useDirectoryPicker } from "@/workspaces/selection/picker"
import type { HomeController } from "./model"

const ImportModelPicker = lazy(async () => {
  const { ImportModelPicker } = await import("./import-model")

  return { default: ImportModelPicker }
})

// A folder the server has not opened before loads its models in the background.
const MODEL_RETRIES = 10

const MODEL_RETRY_MS = 2_000

/** The selected project's Herdr plans, reports and notes, with the import of an old project's plan. */
export function HomeFiles(props: { home: Pick<HomeController, "server" | "project"> }) {
  const settings = useSettings()
  const platform = usePlatform()
  const global = useGlobal()
  const language = useLanguage()
  const pickDirectory = useDirectoryPicker()
  // The free models refuse or run out at times. A model the user picks may cost money, so it is never used unasked.
  const [choosing, setChoosing] = createSignal<{ conn: ServerConnection.Any; directory: string }>()
  const [importing, setImporting] = createSignal<string>()
  // Counts finished imports: a new one reads the files again even when its project was already selected.
  const [imports, setImports] = createSignal(0)

  // These builds always have Herdr. In others the server's Herdr settings or the project folder's flag turn it on.
  const herdrBuild =
    import.meta.env.OPENCODE_HERDR_RELEASE === "true" ||
    Herdr.isRelease(platform.version) ||
    Herdr.isDevelopment(platform.version)

  const server = () => props.home.server.focused()

  const location = () => {
    const conn = server()

    return conn && global.serverCtx(ServerConnection.key(conn))?.data.location
  }

  const folder = () => {
    const directory = props.home.project.selected()?.worktree

    return directory ? { directory } : undefined
  }

  const configured = () => {
    const conn = server()

    return herdrBuild || (!!conn && !!settings.herdr.get(ServerConnection.key(conn)))
  }

  // Home is the first screen, so nothing else has loaded the flags of the selected project.
  createEffect(() => {
    if (configured() || props.home.server.focusedContext()?.sdk.connection.status() !== "connected") return
    const target = location()
    const ref = folder()

    if (!target || target.flags.list(ref)) return
    // A folder that cannot answer, such as a deleted one, keeps the server's own flags.
    void target
      .syncInfo(ref)
      .then(() => target.flags.sync(ref))
      .catch(() => undefined)
  })

  const enabled = () => configured() || !!(location()?.flags.list(folder())?.herdr ?? location()?.flag("herdr"))

  const scope = createMemo(
    () => {
      const project = props.home.project.selected()

      return project?.id ? { projectID: project.id, directory: project.worktree, imports: imports() } : undefined
    },
    undefined,
    {
      equals: (a, b) => a?.projectID === b?.projectID && a?.directory === b?.directory && a?.imports === b?.imports,
    },
  )

  let left = false
  let refusal: number | undefined

  // The offer to choose a model opens from here, so it goes when Home does.
  onCleanup(() => {
    left = true

    if (refusal !== undefined) toaster.dismiss(refusal)
  })

  const importFrom = async (conn: ServerConnection.Any, directory: string, model?: ModelRef) => {
    const key = ServerConnection.key(conn)
    const ctx = global.serverCtx(key)
    const member = herdrMembership(settings.herdr.get(key), "programming")

    if (!ctx || !member || importing()) return
    setImporting(directory)

    const pending = showToast({
      variant: "loading",
      title: language.t("herdr.project.import.pending"),
      description: language.t("herdr.project.import.searching", { folder: directory }),
      persistent: true,
    })

    const membership = { ...member, activation: uuid() }

    const request = (retries: number): ReturnType<typeof ctx.sdk.api.experimental.herdr.importProject> =>
      ctx.sdk.api.experimental.herdr.importProject({ directory, membership, model }).catch(async (cause: unknown) => {
        if (retries === 0 || !isServiceUnavailableError(cause) || cause.service !== "herdr models") throw cause
        await new Promise((resolve) => setTimeout(resolve, MODEL_RETRY_MS))

        return request(retries - 1)
      })

    await request(MODEL_RETRIES)
      .then(
        (result) => {
          // Also selects the project, so its files show below.
          props.home.project.add(conn, [directory])
          setImports((count) => count + 1)
          showToast({
            variant: "success",
            title: language.t(result.existing ? "herdr.project.import.existing" : "herdr.project.import.done", {
              plan: result.plan,
            }),
            description: language.t("herdr.project.import.counts", {
              packages: result.packages,
              reports: result.reports,
              notes: result.notes,
            }),
          })
        },
        (cause: unknown) => {
          const reason = errorMessage(cause, language.t("common.requestFailed"))

          if (left || !isServiceUnavailableError(cause)) {
            showToast({ title: language.t("herdr.project.import.failed"), description: reason })

            return
          }

          refusal = showToast({
            title: language.t(model ? "herdr.project.import.failed" : "herdr.project.import.refused"),
            description: `${reason} ${language.t("herdr.project.import.chooseHint")}`,
            persistent: true,
            actions: [
              {
                label: language.t("herdr.project.import.choose"),
                onClick: () => setChoosing({ conn, directory }),
              },
              { label: language.t("common.dismiss"), onClick: "dismiss" },
            ],
          })
        },
      )
      .finally(() => {
        toaster.dismiss(pending)
        setImporting(undefined)
      })
  }

  const choose = () => {
    const conn = server()

    if (!conn) return
    pickDirectory({
      server: conn,
      title: language.t("herdr.project.import.pick"),
      onSelect: (result) => {
        const directory = Array.isArray(result) ? result[0] : result

        if (directory) void importFrom(conn, directory)
      },
    })
  }

  return (
    <>
      <Show when={choosing()} keyed>
        {(target) => (
          <Suspense>
            <ImportModelPicker
              server={target.conn}
              directory={target.directory}
              onSelect={(model) => void importFrom(target.conn, target.directory, model)}
            />
          </Suspense>
        )}
      </Show>
      <Show when={enabled() && server()} keyed>
        {(conn) => (
          <section
            data-slot="home-files"
            class="flex min-w-0 flex-col gap-2 pt-8 pb-16 text-[13px] leading-[var(--line-height-base)] text-v2-text-text-base"
          >
            <div class="flex h-7 items-center justify-between gap-2 px-2">
              <h2 class="text-v2-text-text-muted [font-weight:530]">{language.t("herdr.project.files")}</h2>
              <Button
                data-action="home-files-import"
                variant="ghost-muted"
                size="normal"
                icon="folder"
                class="h-7 px-2 [font-weight:530]"
                disabled={!!importing()}
                onClick={choose}
              >
                {language.t(importing() ? "herdr.project.import.pending" : "herdr.project.import")}
              </Button>
            </div>
            <ServerProvider conn={conn}>
              <div class="flex min-w-0 flex-col gap-2 px-2">
                {/* Keyed: every project owns its requests, results and note drafts. */}
                <Show
                  when={scope()}
                  keyed
                  fallback={<p class="text-v2-text-text-muted">{language.t("herdr.project.files.pick")}</p>}
                >
                  {(current) => <HerdrProjectFiles scope={current} />}
                </Show>
              </div>
            </ServerProvider>
          </section>
        )}
      </Show>
    </>
  )
}
