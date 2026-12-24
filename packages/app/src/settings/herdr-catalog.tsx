import { Herdr } from "@opencode/schema/herdr"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Icon } from "@opencode/ui/icon"
import { uuid } from "@opencode/util/uuid"
import { useQuery } from "@tanstack/solid-query"
import { createEffect, createMemo, For, Show, type JSX, type ParentProps } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"
import { useServer } from "@/runtime/server/current"
import { DialogConfirmRemoval } from "./confirm-removal"
import { addedModels, cliModels, type CliModelGroup, defaultCliCatalog, groupLevels } from "./herdr-catalog-data"
import { settingsScroller } from "./scroller"

export const herdrField =
  "w-full min-w-0 rounded-[var(--glass-radius-field)] bg-[var(--glass-control)] shadow-[var(--glass-shadow-control)] px-2 py-1.5 text-v2-text-text-base"

/** A native select with the app's own chevron: the browser's sits against the edge and cannot be moved. */
export function HerdrSelect(props: JSX.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span class="relative flex min-w-0" dir={props.dir}>
      <select {...props} class={`${herdrField} appearance-none truncate pe-8`} />
      <Icon
        name="chevron-down"
        class="pointer-events-none absolute end-2 top-1/2 -translate-y-1/2 text-v2-icon-icon-muted"
      />
    </span>
  )
}

/** Chooses one of a CLI's models, or none for the CLI's own default. A chosen model that is not listed stays listed. */
export function CliModelSelect(props: {
  models: readonly { readonly id: string; readonly name: string }[]
  value?: string
  change: (model: string | undefined) => void
}) {
  const language = useLanguage()
  let element: HTMLSelectElement | undefined

  const choices = createMemo(() =>
    !props.value || props.models.some((model) => model.id === props.value)
      ? props.models
      : [...props.models, { id: props.value, name: props.value }],
  )

  // The list can arrive after the field is shown, and a select drops its choice when its options are replaced.
  createEffect(() => {
    choices()

    if (element) element.value = props.value ?? ""
  })

  return (
    <HerdrSelect
      ref={(select) => (element = select)}
      dir="ltr"
      onChange={(event) => props.change(event.currentTarget.value || undefined)}
    >
      <option value="">{language.t("herdr.cli.defaultModel")}</option>
      <For each={choices()}>{(model) => <option value={model.id}>{model.name}</option>}</For>
    </HerdrSelect>
  )
}

/**
 * A tool's model and its effort. Antigravity lists every effort as a model of its own, so there one entry stands for
 * them all and the effort chosen beside it picks the ID.
 */
export function CliModelFields(props: {
  label: string
  tool: string | undefined
  models: readonly { readonly id: string; readonly name: string }[]
  model?: string
  effort?: Herdr.Effort
  /** Whether the effort can also be set apart from the model, as for a worker. */
  separateEffort?: boolean
  change: (value: { model?: string; effort?: Herdr.Effort }) => void
}) {
  const language = useLanguage()

  const groups = createMemo<CliModelGroup[]>(() => {
    const listed =
      !props.model || props.models.some((model) => model.id === props.model)
        ? props.models
        : [...props.models, { id: props.model, name: props.model }]

    return props.tool === "antigravity" ? groupLevels(listed) : listed.map((model) => ({ ...model, levels: [] }))
  })

  const group = () =>
    groups().find((item) => item.id === props.model || item.levels.some((level) => level.id === props.model))

  const levels = () => group()?.levels ?? []

  // The CLI applies a separate effort after the model, so it wins over the one in the ID.
  const level = () =>
    levels().find((item) => item.effort === props.effort) ?? levels().find((item) => item.id === props.model)

  const choose = (id: string | undefined) => {
    const next = groups().find((item) => item.id === id)

    if (!next || next.levels.length === 0)
      return props.change({ model: next?.id, effort: levels().length > 0 ? undefined : props.effort })

    const kept = next.levels.find((item) => item.effort === (level()?.effort ?? props.effort))

    props.change({ model: (kept ?? next.levels.find((item) => item.effort === "high") ?? next.levels.at(-1))?.id })
  }

  const efforts = () => {
    if (levels().length > 0) return levels().map((item) => item.effort)

    // An Antigravity model without levels has no effort to choose.
    return props.separateEffort && (props.tool !== "antigravity" || !group()) ? Herdr.Effort.literals : []
  }

  return (
    <>
      <label class="flex flex-col gap-1">
        <span>{props.label}</span>
        <CliModelSelect models={groups()} value={group()?.id} change={choose} />
      </label>
      <Show when={efforts().length > 0}>
        <label class="flex flex-col gap-1">
          <span>{language.t("herdr.cli.effort")}</span>
          <HerdrSelect
            onChange={(event) => {
              const effort = Herdr.Effort.literals.find((item) => item === event.currentTarget.value)
              const id = levels().find((item) => item.effort === effort)?.id

              props.change(id ? { model: id } : { model: props.model, effort })
            }}
          >
            <Show when={levels().length === 0}>
              <option value="" selected={!props.effort}>
                {language.t("herdr.cli.defaultEffort")}
              </option>
            </Show>
            <For each={efforts()}>
              {(effort) => (
                <option value={effort} selected={(level()?.effort ?? props.effort) === effort}>
                  {language.t(`herdr.cli.effort.${effort}`)}
                </option>
              )}
            </For>
          </HerdrSelect>
        </label>
      </Show>
    </>
  )
}

/** A row that opens to show the settings of what it names. */
export function HerdrItem(
  props: ParentProps<{
    label: string
    detail?: string
    muted?: boolean
    open: boolean
    toggle: () => void
    action?: JSX.Element
  }>,
) {
  // Opening a row can close one above it, which would pull this one out of view.
  const toggle = (button: HTMLElement) => {
    const top = button.getBoundingClientRect().top
    const panel = button.closest<HTMLElement>(".settings-panel")

    props.toggle()

    if (panel) settingsScroller(panel).scrollTop += button.getBoundingClientRect().top - top
  }

  return (
    <div class="border-v2-border-border-base not-first:border-t-[0.5px]">
      <div class="flex items-center gap-3 py-2">
        <button
          type="button"
          class="flex min-w-0 flex-1 items-center gap-2 py-1.5 text-start"
          aria-expanded={props.open}
          onClick={(event) => toggle(event.currentTarget)}
        >
          <Icon
            name="chevron-right"
            class="shrink-0 text-v2-icon-icon-muted"
            // The icon already mirrors in right-to-left text, so turning it down takes the other direction.
            classList={{ "rotate-90 rtl:-rotate-90": props.open }}
          />
          <span
            class="min-w-0 flex-1 truncate font-medium"
            classList={{ "text-v2-text-text-base": !props.muted, "text-v2-text-text-muted": props.muted }}
          >
            {props.label}
          </span>
          <Show when={props.detail}>
            <span class="shrink-0 text-v2-text-text-muted">{props.detail}</span>
          </Show>
        </button>
        {props.action}
      </div>
      <Show when={props.open}>
        <div role="group" aria-label={props.label} class="flex flex-col gap-4 ps-6 pt-1 pb-5">
          {props.children}
        </div>
      </Show>
    </div>
  )
}

export function useCliLabels() {
  const language = useLanguage()

  return (tool: Herdr.Cli) => {
    const engine = Herdr.BuiltInCli.literals.find((id) => id === tool.id)

    return engine ? language.t(`herdr.engine.${engine}`) : tool.name?.trim() || language.t("herdr.catalog.unnamed")
  }
}

/** The models each built-in CLI offers the account signed in to it; empty until it answers, and if it cannot. */
export function useCliOffers() {
  const server = useServer()

  const queries = Herdr.BuiltInCli.literals.map((cli) => ({
    cli,
    query: useQuery(() => ({
      queryKey: [server.ctx.sdk.scope, "herdr-cli-models", cli],
      queryFn: async () => (await server.ctx.sdk.api.experimental.herdr.cliModels({ cli })).models,
      staleTime: 60_000,
    })),
  }))

  return (tool: Herdr.Cli) => {
    const query = queries.find((entry) => entry.cli === tool.id)?.query

    return !query || query.isPending ? [] : (query.data ?? [])
  }
}

export function HerdrCatalog(props: {
  tools: readonly Herdr.Cli[]
  offers: ReturnType<typeof useCliOffers>
  change: (update: (entries: readonly Herdr.Cli[]) => readonly Herdr.Cli[]) => void
}) {
  const dialog = useDialog()
  const language = useLanguage()
  const label = useCliLabels()
  const [state, setState] = createStore<{ id?: string; model: string }>({ model: "" })

  const update = (id: string, fields: Partial<Herdr.Cli>) =>
    props.change((entries) => entries.map((tool) => (tool.id === id ? { ...tool, ...fields } : tool)))

  const remove = (tool: Herdr.Cli) =>
    void dialog.push(() => (
      <DialogConfirmRemoval
        title={language.t("herdr.catalog.remove.title", { name: label(tool) })}
        description={language.t("herdr.catalog.remove.description")}
        action={language.t("herdr.catalog.removeTool")}
        onConfirm={() => {
          if (state.id === tool.id) setState({ id: undefined, model: "" })

          props.change((tools) => tools.filter((item) => item.id !== tool.id))
        }}
      />
    ))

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
      <div>
        <For each={props.tools.map((tool) => tool.id)}>
          {(id) => {
            const tool = () => props.tools.find((entry) => entry.id === id)
            const custom = id.startsWith("cli-")

            const models = createMemo(() => {
              const entry = tool()

              return entry ? cliModels(entry, props.offers(entry)) : []
            })

            const listed = createMemo(() => {
              const entry = tool()

              if (!entry) return []

              const offered = props.offers(entry)

              return offered.length === 0 ? entry.models : addedModels(entry, offered)
            })

            const known = (model: string) =>
              models().some((item) => item.id === model) || !!tool()?.models.includes(model)

            return (
              <Show when={tool()}>
                {(entry) => (
                  <HerdrItem
                    label={label(entry())}
                    open={state.id === id}
                    toggle={() => setState({ id: state.id === id ? undefined : id, model: "" })}
                  >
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
                    <CliModelFields
                      label={language.t("herdr.catalog.defaultModel")}
                      tool={id}
                      models={models()}
                      model={entry().defaultModel}
                      change={(value) => update(id, { defaultModel: value.model })}
                    />
                    <form
                      class="flex items-end gap-2"
                      onSubmit={(event) => {
                        event.preventDefault()
                        const model = state.model.trim()

                        if (!model || known(model) || entry().models.length >= Herdr.maxCliModels) return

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
                          known(state.model.trim()) ||
                          entry().models.length >= Herdr.maxCliModels
                        }
                      >
                        {language.t("herdr.catalog.addModel")}
                      </Button>
                    </form>
                    <Show when={props.offers(entry()).length > 0}>
                      <p class="text-v2-text-text-muted">{language.t("herdr.catalog.offered")}</p>
                    </Show>
                    <For each={listed()}>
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
                    <Button
                      class="self-start"
                      size="small"
                      variant="ghost-danger"
                      aria-label={language.t("herdr.catalog.removeNamed", { name: label(entry()) })}
                      onClick={() => remove(entry())}
                    >
                      {language.t("herdr.catalog.removeTool")}
                    </Button>
                  </HerdrItem>
                )}
              </Show>
            )
          }}
        </For>
      </div>
    </div>
  )
}
