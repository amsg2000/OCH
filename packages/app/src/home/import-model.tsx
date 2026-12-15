import type { ModelRef } from "@opencode/client/promise"
import { useDialog } from "@opencode/ui/context/dialog"
import { onCleanup, onMount } from "solid-js"
import { isFreeModel, useModels } from "@/providers/models/models"
import { DialogSelectModel } from "@/providers/models/select-dialog"
import type { ModelSelection } from "@/providers/models/selection"
import { useData } from "@/runtime/server/current"
import type { ServerConnection } from "@/runtime/server/registry"
import { SettingsServerDataScope } from "@/settings/server-scope"
import { LocationProvider } from "@/workspaces/location"

type ImportModelProps = {
  server: ServerConnection.Any
  directory: string
  onSelect: (model: ModelRef) => void
}

/**
 * Opens the dialogs that pick the connected model for an old plan the free ones could not read. Home sits outside any
 * server's context, so this stays mounted to own the contexts of every dialog opened from the first.
 */
export function ImportModelPicker(props: ImportModelProps) {
  return (
    <SettingsServerDataScope server={props.server} directory={props.directory}>
      <LocationProvider directory={props.directory}>
        <ImportModelDialogs directory={props.directory} onSelect={props.onSelect} />
      </LocationProvider>
    </SettingsServerDataScope>
  )
}

function ImportModelDialogs(props: Pick<ImportModelProps, "directory" | "onSelect">) {
  const dialog = useDialog()
  const data = useData()
  const models = useModels()
  let disposed = false
  onCleanup(() => (disposed = true))

  const pick = () => void dialog.show(() => <DialogSelectModel model={selection} hideManage />)

  const selection = createImportModelSelection(models, {
    picked: (model) => props.onSelect(model),
    connected: pick,
  })

  const open = async () => {
    const ref = { directory: props.directory }
    await Promise.allSettled([data.location.provider.sync(ref), data.location.model.sync(ref)])

    if (disposed) return

    if (selection.list().length > 0) return pick()

    const { DialogConnectProvider } = await import("@/providers/connect/dialog")

    if (!disposed) void dialog.show(() => <DialogConnectProvider directory={props.directory} selection={selection} />)
  }

  onMount(() => void open())

  return null
}

/**
 * Adapts a one-time choice to the `ModelSelection` contract of `DialogSelectModel`, which may call `set` and
 * `variant.set` back-to-back: both land in one microtask, so one pick starts one import.
 *
 * The connect dialog may apply a provider's default model by itself. Only the picker marks its picks as `recent`, so
 * anything else is a new connection, which shows the picker instead of starting an import that may cost money.
 */
export function createImportModelSelection(
  models: Pick<ReturnType<typeof useModels>, "ready" | "listed" | "favorite" | "setVisibility">,
  on: { picked: (model: ModelRef) => void; connected: () => void },
): ModelSelection {
  let pending: ModelRef | undefined

  // The free models were already asked.
  const list = () => models.listed().filter((item) => !isFreeModel(item))

  return {
    ready: models.ready,
    key: () => undefined,
    current: () => undefined,
    recent: () => [],
    favorite: {
      list: () =>
        models.favorite
          .list()
          .flatMap(
            (key) => list().find((item) => item.id === key.modelID && item.provider.id === key.providerID) ?? [],
          ),
      toggle: models.favorite.toggle,
    },
    list,
    cycle() {},
    set: (key, options) => {
      if (!key) return

      if (!options?.recent) return on.connected()

      if (!pending)
        queueMicrotask(() => {
          const model = pending
          pending = undefined

          if (model) on.picked(model)
        })

      pending = { providerID: key.providerID, id: key.modelID }
    },
    visible: () => true,
    setVisibility: models.setVisibility,
    variant: {
      configured: () => undefined,
      current: () => undefined,
      list: () => [],
      set: (variant) => {
        if (pending && variant) pending = { ...pending, variant }
      },
      cycle() {},
    },
  }
}
