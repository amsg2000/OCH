import { Herdr } from "@opencode/schema/herdr"
import { Button } from "@opencode/ui/button"
import { uuid } from "@opencode/util/uuid"
import { For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"
import { defaultCliCatalog } from "./herdr-catalog-data"

export const herdrField =
  "w-full min-w-0 rounded-[var(--glass-radius-field)] bg-[var(--glass-control)] shadow-[var(--glass-shadow-control)] px-2 py-1.5 text-v2-text-text-base"

export function useCliLabels() {
  const language = useLanguage()

  return (tool: Herdr.Cli) => {
    const engine = Herdr.BuiltInCli.literals.find((id) => id === tool.id)

    return engine ? language.t(`herdr.engine.${engine}`) : tool.name?.trim() || language.t("herdr.catalog.unnamed")
  }
}

export function HerdrCatalog(props: {
  tools: readonly Herdr.Cli[]
  change: (update: (entries: readonly Herdr.Cli[]) => readonly Herdr.Cli[]) => void
}) {
  const language = useLanguage()
  const label = useCliLabels()
  const [state, setState] = createStore<{ id?: string; model: string }>({ model: "" })

  const update = (id: string, fields: Partial<Herdr.Cli>) =>
    props.change((entries) => entries.map((tool) => (tool.id === id ? { ...tool, ...fields } : tool)))

  const missing = () => defaultCliCatalog().filter((entry) => !props.tools.some((current) => current.id === entry.id))

  return (
    <div class="flex flex-col gap-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <p class="min-w-0 flex-1 basis-48 text-v2-text-text-muted">{language.t("herdr.catalog.description")}</p>
        <div class="flex flex-wrap gap-2">
          <Show when={missing().length > 0}>
            <Button
              size="small"
              variant="ghost"
              disabled={props.tools.length + missing().length > Herdr.maxCliTools}
              onClick={() => props.change((tools) => [...tools, ...missing()])}
            >
              {language.t("herdr.catalog.restore")}
            </Button>
          </Show>
          <Button
            size="small"
            variant="outline"
            disabled={props.tools.length >= Herdr.maxCliTools}
            onClick={() => {
              const id = `cli-${uuid().slice(0, 12)}`

              props.change((tools) => [...tools, { id, models: [] }])
              setState({ id, model: "" })
            }}
          >
            {language.t("herdr.catalog.add")}
          </Button>
        </div>
      </div>
      <For each={props.tools.map((tool) => tool.id)}>
        {(id) => {
          const tool = () => props.tools.find((entry) => entry.id === id)
          const custom = id.startsWith("cli-")

          return (
            <Show when={tool()}>
              {(entry) => (
                <div class="rounded-md border border-v2-border-border-base">
                  <div class="flex items-center justify-between gap-2 px-3 py-2">
                    <button
                      type="button"
                      class="min-w-0 flex-1 truncate px-1 py-1 text-start font-medium"
                      aria-expanded={state.id === id}
                      onClick={() => setState({ id: state.id === id ? undefined : id, model: "" })}
                    >
                      {label(entry())}
                    </button>
                    <Button
                      size="small"
                      variant="ghost-danger"
                      aria-label={language.t("herdr.catalog.removeNamed", { name: label(entry()) })}
                      onClick={() => {
                        if (state.id === id) setState({ id: undefined, model: "" })

                        props.change((tools) => tools.filter((item) => item.id !== id))
                      }}
                    >
                      {language.t("herdr.catalog.remove")}
                    </Button>
                  </div>
                  <Show when={state.id === id}>
                    <div role="group" aria-label={label(entry())} class="flex flex-col gap-3 px-3 pb-3">
                      <Show when={custom}>
                        <label class="flex flex-col gap-1">
                          <span>{language.t("herdr.catalog.name")}</span>
                          <input
                            class={herdrField}
                            maxLength={80}
                            value={entry().name ?? ""}
                            onInput={(event) => update(id, { name: event.currentTarget.value })}
                          />
                        </label>
                        <label class="flex flex-col gap-1">
                          <span>{language.t("herdr.catalog.executable")}</span>
                          <input
                            class={herdrField}
                            dir="ltr"
                            maxLength={1024}
                            value={entry().executable ?? ""}
                            onInput={(event) => update(id, { executable: event.currentTarget.value })}
                          />
                        </label>
                        <label class="flex flex-col gap-1">
                          <span>{language.t("herdr.catalog.arguments")}</span>
                          <textarea
                            class={herdrField}
                            dir="ltr"
                            rows={3}
                            maxLength={4096}
                            value={entry().args ?? ""}
                            onInput={(event) => update(id, { args: event.currentTarget.value })}
                          />
                          <span class="text-v2-text-text-muted">{language.t("herdr.catalog.arguments.help")}</span>
                        </label>
                      </Show>
                      <label class="flex flex-col gap-1">
                        <span>{language.t("herdr.catalog.defaultModel")}</span>
                        <select
                          class={herdrField}
                          onChange={(event) => update(id, { defaultModel: event.currentTarget.value || undefined })}
                        >
                          <option value="" selected={!entry().defaultModel}>
                            {language.t("herdr.cli.defaultModel")}
                          </option>
                          <For each={entry().models}>
                            {(model) => (
                              <option value={model} selected={entry().defaultModel === model}>
                                {model}
                              </option>
                            )}
                          </For>
                        </select>
                      </label>
                      <form
                        class="flex items-end gap-2"
                        onSubmit={(event) => {
                          event.preventDefault()
                          const model = state.model.trim()

                          if (!model || entry().models.includes(model) || entry().models.length >= Herdr.maxCliModels)
                            return

                          update(id, { models: [...entry().models, model] })
                          setState("model", "")
                        }}
                      >
                        <label class="flex min-w-0 flex-1 flex-col gap-1">
                          <span>{language.t("herdr.catalog.modelID")}</span>
                          <input
                            class={herdrField}
                            dir="ltr"
                            maxLength={Herdr.maxModelLength}
                            value={state.model}
                            onInput={(event) => setState("model", event.currentTarget.value)}
                          />
                        </label>
                        <Button
                          type="submit"
                          size="small"
                          variant="outline"
                          disabled={
                            !state.model.trim() ||
                            entry().models.includes(state.model.trim()) ||
                            entry().models.length >= Herdr.maxCliModels
                          }
                        >
                          {language.t("herdr.catalog.addModel")}
                        </Button>
                      </form>
                      <For each={entry().models}>
                        {(model) => (
                          <div class="flex items-center justify-between gap-2 border-t border-v2-border-border-base pt-1">
                            <code class="min-w-0 break-all" dir="ltr">
                              {model}
                            </code>
                            <Button
                              size="small"
                              variant="ghost-danger"
                              aria-label={language.t("herdr.catalog.removeModel", { model })}
                              onClick={() =>
                                update(id, {
                                  models: entry().models.filter((item) => item !== model),
                                  defaultModel: entry().defaultModel === model ? undefined : entry().defaultModel,
                                })
                              }
                            >
                              {language.t("herdr.catalog.remove")}
                            </Button>
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>
                </div>
              )}
            </Show>
          )
        }}
      </For>
    </div>
  )
}
