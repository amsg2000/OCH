import { Herdr } from "@opencode/schema/herdr"
import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import { Provider } from "@opencode/schema/provider"
import { Button } from "@opencode/ui/button"
import { Collapsible } from "@opencode/ui/collapsible"
import { Icon } from "@opencode/ui/icon"
import { Switch } from "@opencode/ui/switch"
import { uuid } from "@opencode/util/uuid"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useProviders } from "@/providers/catalog/providers"
import { useLanguage } from "@/runtime/i18n/language"
import { useData, useServer } from "@/runtime/server/current"
import { usePlatform } from "@/runtime/platform/platform"
import { SettingsList } from "./list"
import { useSettings } from "./model"
import { SettingsRow } from "./row"
import { SettingsServerSwitcher } from "./servers/switcher"
import { HerdrCatalog, herdrField, useCliLabels } from "./herdr-catalog"
import { defaultCliCatalog } from "./herdr-catalog-data"

const key = (model: { providerID: string; id: string }) =>
  `${encodeURIComponent(model.providerID)}/${encodeURIComponent(model.id)}`

type ModelGroup = { id: string; name: string; entries: { ref: Model.Ref; label: string }[] }

export default function SettingsHerdr(props: { directory?: string }) {
  const language = useLanguage()
  const settings = useSettings()
  const server = useServer()
  const data = useData()
  const providers = useProviders(() => props.directory)
  const cliLabel = useCliLabels()
  const defaults = defaultCliCatalog()

  const [state, setState] = createStore<{ mode: Herdr.Selection; worker?: string }>({
    mode: "planning",
  })

  const saved = () => settings.herdr.get(server.key)
  const custom = createMemo(() => Herdr.customPersona(saved(), state.mode))
  const mode = () => (state.mode === "programming" ? "programming" : "planning")
  const profile = createMemo(() => custom() ?? Herdr.profile(saved(), mode()))

  const behavior = () => {
    const team = custom()

    return team ? (team.behavior ?? "planning") : mode()
  }

  const catalog = () => saved()?.catalog ?? defaults
  const teamLabel = (team: Herdr.CustomPersona) => team.name?.trim() || language.t("herdr.team.unnamed")

  const selectedTeamLabel = () => {
    const team = custom()

    return team ? teamLabel(team) : language.t(`herdr.mode.${mode()}`)
  }

  const workers = createMemo(() => profile().workers.map((worker) => worker.id))
  const selected = createMemo(() => profile().workers.find((worker) => worker.id === state.worker)?.id)
  const flags = () => data.location.flags.list(props.directory ? { directory: props.directory } : undefined)
  createEffect(
    on(
      () => props.directory,
      (directory) => {
        const ref = directory ? { directory } : undefined
        void data.location
          .syncInfo(ref)
          .then(() => data.location.flags.sync(ref))
          .catch(() => undefined)
      },
    ),
  )

  const models = createMemo<ModelGroup[]>(() =>
    providers.connected().flatMap((provider) => {
      const entries = Object.values(provider.models)
        .filter((model) => model.capabilities.toolcall)
        .map((model) => ({
          ref: Model.Ref.make({
            providerID: Provider.ID.make(model.providerID),
            id: Model.ID.make(model.id),
          }),
          label: model.name,
        }))

      return entries.length ? [{ id: provider.id, name: provider.name, entries }] : []
    }),
  )

  // Models known to be free. Reads the server's price lists because the provider catalog keeps one price tier and
  // reports an unknown price as zero, which would make partly paid and unpriced models look free.
  const free = createMemo(() => {
    const list = data.location.model.list(props.directory ? { directory: props.directory } : undefined) ?? []

    const price = (value: number) => Money.USDPerMillionTokens.make(value)

    return new Set(
      list.flatMap((model) => {
        const cost = model.cost.map((tier) => ({
          input: price(tier.input),
          output: price(tier.output),
          cache: { read: price(tier.cache.read), write: price(tier.cache.write) },
        }))

        return Model.isFree({ cost }) ? [key(model)] : []
      }),
    )
  })

  const badgedModels = createMemo(() =>
    models().map((group) => ({
      ...group,
      // A native option holds only text, so the badge is part of its label.
      entries: group.entries.map((entry) =>
        free().has(key(entry.ref))
          ? { ...entry, label: `${entry.label} · ${language.t("herdr.coordinator.freeBadge")}` }
          : entry,
      ),
    })),
  )

  const coordinatorModels = createMemo(() => badgedModels().filter((group) => Model.isOpenCodeProvider(group.id)))

  const coordinatorWarning = () => {
    const coordinator = Herdr.coordinator(saved())

    if (!coordinator) return undefined

    if (!Model.isOpenCodeProvider(coordinator.providerID)) return language.t("herdr.coordinator.foreignWarning")

    // Any price not known to be free may cost money. That includes a catalog that is loading or failed to load: a failed
    // request leaves the list undefined, the same as a pending one.
    if (free().has(key(coordinator))) return undefined

    return language.t("herdr.coordinator.paidWarning")
  }

  const translatorMayCost = () => {
    const translator = saved()?.translator

    return translator !== undefined && !free().has(key(translator))
  }

  const change = (update: (profile: Herdr.Profile) => Herdr.Profile) =>
    settings.herdr.set(server.key, custom()?.id ?? mode(), update)

  const changeTeam = (id: string, fields: Pick<Herdr.CustomPersona, "name" | "behavior">) =>
    settings.herdr.setPersonas(server.key, (personas) =>
      personas.map((persona) => (persona.id === id ? { ...persona, ...fields } : persona)),
    )

  const lead = createMemo(() => Herdr.lead(profile()))
  // A custom CLI runs once per task and has no conversation to send to.
  const leads = () => profile().workers.filter((worker) => !worker.disabled && worker.engine !== "custom")

  const openTeam = (mode: Herdr.Selection) => setState({ mode, worker: undefined })

  const changeWorker = (id: string, fields: Partial<Herdr.Persona>) =>
    change((current) => ({
      ...current,
      workers: current.workers.map((worker) => (worker.id === id ? { ...worker, ...fields } : worker)),
    }))

  const label = (worker: Herdr.Persona) => {
    if (worker.name?.trim()) return worker.name

    if (worker.id === "architect") return language.t("herdr.worker.architect")

    if (worker.id === "analyst") return language.t("herdr.worker.analyst")

    if (worker.id === "critic") return language.t("herdr.worker.critic")

    if (worker.id === "implementer") return language.t("herdr.worker.implementer")

    if (worker.id === "reviewer") return language.t("herdr.worker.reviewer")

    return language.t("herdr.worker.unnamed")
  }

  const ModelField = (input: {
    label: string
    inherited: string
    models: ModelGroup[]
    value?: Model.Ref
    change: (value: Model.Ref | undefined) => void
  }) => {
    // The stored selection remains in the list while the catalog is loading or its provider is unavailable.
    const catalog = createMemo(
      () => new Map(input.models.flatMap((group) => group.entries.map((entry) => [key(entry.ref), entry.ref]))),
    )

    const value = () => (input.value ? key(input.value) : "")

    return (
      <select
        class={herdrField}
        aria-label={input.label}
        onChange={(event) => input.change(catalog().get(event.currentTarget.value))}
      >
        <option value="" selected={value() === ""}>
          {input.inherited}
        </option>
        <Show when={input.value && !catalog().has(value()) ? input.value : undefined}>
          {(model) => (
            <option value={value()} selected>
              {model().id}
            </option>
          )}
        </Show>
        <For each={input.models}>
          {(group) => (
            <optgroup label={group.name}>
              <For each={group.entries}>
                {(entry) => (
                  <option value={key(entry.ref)} selected={value() === key(entry.ref)}>
                    {entry.label}
                  </option>
                )}
              </For>
            </optgroup>
          )}
        </For>
      </select>
    )
  }

  return (
    <>
      <div class="settings-tab-header">
        <div class="settings-tab-header-row">
          <div class="flex min-w-0 flex-col gap-1">
            <h2 class="settings-tab-title">{language.t("herdr.settings")}</h2>
            <p class="text-11-regular text-v2-text-text-muted">{language.t("herdr.settings.description")}</p>
          </div>
          <div class="settings-tab-header-actions">
            <SettingsServerSwitcher />
          </div>
        </div>
      </div>
      <div class="settings-tab-body settings-tab-body--sectioned">
        <Show when={flags() !== undefined && flags()?.herdr !== true}>
          <p class="pb-3 text-v2-text-text-muted">{language.t("herdr.unavailable")}</p>
        </Show>
        <section aria-label={language.t("herdr.coordinator")}>
          <SettingsList>
            <SettingsRow
              title={language.t("herdr.coordinator")}
              description={
                <>
                  <p>{language.t("herdr.coordinator.description")}</p>
                  <Show when={coordinatorWarning()}>
                    {(warning) => (
                      <p role="status" class="pt-1 text-v2-state-fg-warning">
                        {warning()}
                      </p>
                    )}
                  </Show>
                </>
              }
            >
              <ModelField
                label={language.t("herdr.coordinator")}
                inherited={language.t("herdr.model.session")}
                models={coordinatorModels()}
                value={Herdr.coordinator(saved())}
                change={(coordinator) => settings.herdr.setCoordinator(server.key, coordinator)}
              />
            </SettingsRow>
            <div class="pt-3">
              <h3 class="font-medium" dir="auto">
                {language.t("herdr.coordinator.instructions", { team: selectedTeamLabel() })}
              </h3>
              <InstructionFields
                owner={custom()?.id ?? mode()}
                value={profile()}
                change={(fields) => change((current) => ({ ...current, ...fields }))}
              />
            </div>
          </SettingsList>
        </section>
        <section aria-label={language.t("herdr.translator")}>
          <SettingsList>
            <SettingsRow
              title={language.t("herdr.translator")}
              description={
                <>
                  <p>{language.t("herdr.translator.description")}</p>
                  <Show when={translatorMayCost()}>
                    <p role="status" class="pt-1 text-v2-state-fg-warning">
                      {language.t("herdr.translator.paidWarning")}
                    </p>
                  </Show>
                </>
              }
            >
              <ModelField
                label={language.t("herdr.translator")}
                inherited={language.t("herdr.translator.automatic")}
                models={badgedModels()}
                value={saved()?.translator}
                change={(translator) => settings.herdr.setTranslator(server.key, translator)}
              />
            </SettingsRow>
          </SettingsList>
        </section>
        <section aria-label={language.t("herdr.system")}>
          <SettingsList>
            <div class="flex flex-col gap-4 py-5">
              <h3 class="font-medium">{language.t("herdr.system")}</h3>
              <div role="group" aria-label={language.t("herdr.mode")} class="flex flex-wrap gap-2">
                <For each={Herdr.Mode.literals}>
                  {(id) => (
                    <Button
                      size="small"
                      variant={!custom() && mode() === id ? "neutral" : "ghost"}
                      aria-pressed={!custom() && mode() === id}
                      onClick={() => openTeam(id)}
                    >
                      {language.t(`herdr.mode.${id}`)}
                    </Button>
                  )}
                </For>
                <For each={saved()?.personas?.map((persona) => persona.id)}>
                  {(id) => {
                    const persona = () => Herdr.customPersona(saved(), id)

                    return (
                      <Show when={persona()}>
                        {(entry) => (
                          <Button
                            size="small"
                            variant={custom()?.id === id ? "neutral" : "ghost"}
                            aria-pressed={custom()?.id === id}
                            onClick={() => openTeam(id)}
                          >
                            <bdi class="max-w-48 truncate">{teamLabel(entry())}</bdi>
                          </Button>
                        )}
                      </Show>
                    )
                  }}
                </For>
                <Button
                  size="small"
                  variant="outline"
                  disabled={(saved()?.personas?.length ?? 0) >= Herdr.maxPersonas}
                  onClick={() => {
                    const id = `persona-${uuid().slice(0, 12)}`
                    settings.herdr.setPersonas(server.key, (personas) => [...personas, { id, workers: [] }])
                    openTeam(id)
                  }}
                >
                  {language.t("herdr.team.add")}
                </Button>
              </div>
              <Show
                when={custom()}
                fallback={<p class="text-v2-text-text-muted">{language.t(`herdr.mode.${mode()}.description`)}</p>}
              >
                {(persona) => (
                  <div class="flex flex-wrap items-end gap-3">
                    <label class="flex min-w-48 flex-1 flex-col gap-1">
                      <span>{language.t("herdr.team.name")}</span>
                      <input
                        class={herdrField}
                        maxLength={80}
                        value={persona().name ?? ""}
                        onInput={(event) => changeTeam(persona().id, { name: event.currentTarget.value })}
                      />
                    </label>
                    <label class="flex flex-col gap-1">
                      <span>{language.t("herdr.team.behavior")}</span>
                      <select
                        class={herdrField}
                        onChange={(event) =>
                          changeTeam(persona().id, {
                            behavior: Herdr.Mode.literals.find((id) => id === event.currentTarget.value),
                          })
                        }
                      >
                        <For each={Herdr.Mode.literals}>
                          {(id) => (
                            <option value={id} selected={(persona().behavior ?? "planning") === id}>
                              {language.t(`herdr.mode.${id}`)}
                            </option>
                          )}
                        </For>
                      </select>
                    </label>
                    <Button
                      size="small"
                      variant="ghost-danger"
                      onClick={() => {
                        settings.herdr.setPersonas(server.key, (personas) =>
                          personas.filter((entry) => entry.id !== persona().id),
                        )
                        openTeam("planning")
                      }}
                    >
                      {language.t("herdr.team.remove")}
                    </Button>
                  </div>
                )}
              </Show>
              <section class="flex flex-col gap-3">
                <div class="flex items-center justify-between gap-2">
                  <h4 class="text-v2-text-text-base font-medium">{language.t("herdr.workers")}</h4>
                  <Button
                    size="small"
                    variant="outline"
                    disabled={workers().length >= Herdr.maxWorkers}
                    onClick={() => {
                      const id = `worker-${uuid().slice(0, 12)}`
                      change((current) => ({
                        ...current,
                        workers: [...current.workers, { id, engine: "opencode" }],
                      }))
                      setState("worker", id)
                    }}
                  >
                    {language.t("herdr.worker.add")}
                  </Button>
                </div>
                <Show when={workers().length > 0}>
                  <p class="text-v2-text-text-muted">{language.t("herdr.worker.offDescription")}</p>
                </Show>
                <Show when={leads().length > 0}>
                  <SettingsList>
                    <SettingsRow title={language.t("herdr.relay")} description={language.t("herdr.relay.description")}>
                      <Switch
                        hideLabel
                        checked={lead() !== undefined}
                        onChange={(relay) => change((current) => ({ ...current, relay }))}
                      >
                        {language.t("herdr.relay")}
                      </Switch>
                    </SettingsRow>
                    <Show when={lead()}>
                      {(selected) => (
                        <SettingsRow
                          title={language.t("herdr.relay.lead")}
                          description={language.t("herdr.relay.lead.description")}
                        >
                          <select
                            class={herdrField}
                            aria-label={language.t("herdr.relay.lead")}
                            onChange={(event) => {
                              const id = event.currentTarget.value
                              change((current) => ({ ...current, lead: id }))
                            }}
                          >
                            <For each={leads()}>
                              {(worker) => (
                                <option value={worker.id} selected={worker.id === selected().id}>
                                  {`${label(worker)} (@${worker.id})`}
                                </option>
                              )}
                            </For>
                          </select>
                        </SettingsRow>
                      )}
                    </Show>
                  </SettingsList>
                </Show>
                <For each={workers()}>
                  {(id) => {
                    const worker = () => profile().workers.find((item) => item.id === id)

                    const cli = createMemo(() => {
                      const current = worker()
                      const id = current && Herdr.cliID(current)

                      return id ? catalog().find((item) => item.id === id) : undefined
                    })

                    const engineLabel = () => {
                      if (worker()?.engine === "opencode") return language.t("herdr.engine.opencode")

                      const entry = cli()

                      return entry ? cliLabel(entry) : language.t("herdr.catalog.missing")
                    }

                    return (
                      <Show when={worker()}>
                        {(persona) => (
                          <div class="rounded-md border border-v2-border-border-base">
                            <div class="flex items-center gap-2 px-3 py-2">
                              <button
                                type="button"
                                class="flex min-w-0 flex-1 items-center justify-between gap-2 py-1 text-start"
                                aria-expanded={selected() === id}
                                onClick={() => setState("worker", selected() === id ? undefined : id)}
                              >
                                <span
                                  classList={{
                                    "text-v2-text-text-base": !persona().disabled,
                                    "text-v2-text-text-muted": !!persona().disabled,
                                  }}
                                >
                                  {label(persona())}
                                </span>
                                <span class="text-v2-text-text-muted">
                                  {persona().disabled ? language.t("herdr.worker.off") : engineLabel()}
                                </span>
                              </button>
                              <Switch
                                hideLabel
                                checked={!persona().disabled}
                                onChange={(checked) => changeWorker(id, { disabled: checked ? undefined : true })}
                              >
                                {language.t("herdr.worker.enabledNamed", { name: label(persona()) })}
                              </Switch>
                              <Button
                                size="small"
                                variant="ghost-danger"
                                aria-label={language.t("herdr.worker.removeNamed", { name: label(persona()) })}
                                onClick={() => {
                                  if (selected() === id) setState("worker", undefined)

                                  change((current) => ({
                                    ...current,
                                    workers: current.workers.filter((item) => item.id !== id),
                                  }))
                                }}
                              >
                                {language.t("herdr.worker.remove")}
                              </Button>
                            </div>
                            <Show when={selected() === id}>
                              <div role="group" aria-label={label(persona())} class="flex flex-col gap-3 px-3 pb-3">
                                <label class="flex flex-col gap-1">
                                  <span>{language.t("herdr.worker.name")}</span>
                                  <input
                                    class={herdrField}
                                    value={persona().name ?? ""}
                                    placeholder={label(persona())}
                                    maxLength={80}
                                    onInput={(event) =>
                                      changeWorker(id, {
                                        name: event.currentTarget.value,
                                      })
                                    }
                                  />
                                </label>
                                <InstructionFields
                                  owner={`${custom()?.id ?? mode()}/${id}`}
                                  value={persona()}
                                  change={(fields) => changeWorker(id, fields)}
                                />
                                <label class="flex flex-col gap-1">
                                  <span>{language.t("herdr.engine")}</span>
                                  <select
                                    class={herdrField}
                                    onChange={(event) => {
                                      const value = event.currentTarget.value
                                      const entry = catalog().find((item) => item.id === value)
                                      const engine = Herdr.BuiltInCli.literals.find((item) => item === value)

                                      changeWorker(id, {
                                        engine: entry ? (engine ?? "custom") : "opencode",
                                        cliID: entry && !engine ? entry.id : undefined,
                                        cliModel: entry?.defaultModel,
                                        effort: undefined,
                                        autoApprove: undefined,
                                      })
                                    }}
                                  >
                                    <option value="opencode" selected={persona().engine === "opencode"}>
                                      {language.t("herdr.engine.opencode")}
                                    </option>
                                    <Show when={persona().engine !== "opencode" && !cli()}>
                                      <option value="" selected disabled>
                                        {language.t("herdr.catalog.missing")}
                                      </option>
                                    </Show>
                                    <For each={catalog()}>
                                      {(tool) => (
                                        <option value={tool.id} selected={Herdr.cliID(persona()) === tool.id}>
                                          {cliLabel(tool)}
                                        </option>
                                      )}
                                    </For>
                                  </select>
                                </label>
                                <Show
                                  when={persona().engine !== "opencode"}
                                  fallback={
                                    <>
                                      <ModelField
                                        label={language.t("herdr.worker.model")}
                                        inherited={language.t("herdr.model.coordinator")}
                                        models={models()}
                                        value={persona().model}
                                        change={(model) => changeWorker(id, { model })}
                                      />
                                      <Show when={!persona().model}>
                                        <p class="text-v2-text-text-muted">
                                          {language.t("herdr.model.coordinatorHint")}
                                        </p>
                                      </Show>
                                    </>
                                  }
                                >
                                  <p class="text-v2-text-text-muted">{language.t("herdr.cli.account")}</p>
                                  <label class="flex flex-col gap-1">
                                    <span>{language.t("herdr.worker.model")}</span>
                                    <select
                                      class={herdrField}
                                      dir="ltr"
                                      onChange={(event) =>
                                        changeWorker(id, {
                                          cliModel: event.currentTarget.value || undefined,
                                        })
                                      }
                                    >
                                      <option value="" selected={!persona().cliModel}>
                                        {language.t("herdr.cli.defaultModel")}
                                      </option>
                                      <For
                                        each={[
                                          ...(cli()?.models ?? []),
                                          ...[persona().cliModel].filter(
                                            (model): model is string => !!model && !cli()?.models.includes(model),
                                          ),
                                        ]}
                                      >
                                        {(model) => (
                                          <option value={model} selected={persona().cliModel === model}>
                                            {model}
                                          </option>
                                        )}
                                      </For>
                                    </select>
                                  </label>
                                  <Show when={persona().engine !== "custom"}>
                                    <label class="flex flex-col gap-1">
                                      <span>{language.t("herdr.cli.effort")}</span>
                                      <select
                                        class={herdrField}
                                        onChange={(event) =>
                                          changeWorker(id, {
                                            effort: Herdr.Effort.literals.find(
                                              (item) => item === event.currentTarget.value,
                                            ),
                                          })
                                        }
                                      >
                                        <option value="" selected={!persona().effort}>
                                          {language.t("herdr.cli.defaultEffort")}
                                        </option>
                                        <For each={Herdr.Effort.literals}>
                                          {(effort) => (
                                            <option value={effort} selected={persona().effort === effort}>
                                              {language.t(`herdr.cli.effort.${effort}`)}
                                            </option>
                                          )}
                                        </For>
                                      </select>
                                    </label>
                                  </Show>
                                  {/* A planning team's workers only read, so there is nothing to approve. */}
                                  <Show when={persona().engine === "claude" && behavior() === "programming"}>
                                    <div data-action="herdr-auto-approve" class="flex flex-col gap-1">
                                      <Switch
                                        checked={!!persona().autoApprove}
                                        onChange={(checked) =>
                                          changeWorker(id, { autoApprove: checked ? true : undefined })
                                        }
                                      >
                                        {language.t("herdr.cli.autoApprove")}
                                      </Switch>
                                      <p class="text-v2-text-text-muted">
                                        {language.t("herdr.cli.autoApprove.description")}
                                      </p>
                                    </div>
                                  </Show>
                                </Show>
                              </div>
                            </Show>
                          </div>
                        )}
                      </Show>
                    )
                  }}
                </For>
              </section>
            </div>
          </SettingsList>
        </section>
        <section aria-label={language.t("herdr.catalog.title")}>
          <SettingsList>
            <Collapsible class="py-3">
              <h3>
                <Collapsible.Trigger class="group justify-between text-start">
                  <span class="text-v2-text-text-base">{language.t("herdr.catalog.title")}</span>
                  <Icon name="chevron-down" class="text-v2-icon-icon-muted group-aria-expanded:rotate-180" />
                </Collapsible.Trigger>
              </h3>
              <Collapsible.Content class="py-2">
                <HerdrCatalog
                  tools={catalog()}
                  change={(update) => settings.herdr.setCatalog(server.key, update(catalog()))}
                />
              </Collapsible.Content>
            </Collapsible>
          </SettingsList>
        </section>
      </div>
    </>
  )
}

type ImportError =
  | `herdr.rules.error.${"invalid" | "tooLarge" | "failed"}`
  | `herdr.skill.error.${Exclude<Herdr.SkillImport["status"], "imported">}`
  | "herdr.persona.budgetExceeded"

/** The text of a rules file, or undefined when it is not valid UTF-8, holds a NUL byte, or has no content. */
function decodeRules(content: ArrayBuffer) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(content)

    return text.trim() && !text.includes("\0") ? text : undefined
  } catch {
    return undefined
  }
}

function InstructionFields(props: {
  owner: string
  value: Herdr.Instructions
  change: (fields: Herdr.Instructions) => void
}) {
  const language = useLanguage()
  const platform = usePlatform()
  const server = useServer()
  const [busy, setBusy] = createSignal<"rules" | "skills">()
  const [error, setError] = createSignal<{ owner: string; kind: "rules" | "skills"; message: ImportError }>()
  // A read rules file that waits for the user to choose what happens to the rules already there.
  const [pending, setPending] = createSignal<{ owner: string; name: string; text: string }>()
  let mounted = true

  onCleanup(() => (mounted = false))

  // Team and worker IDs repeat across servers.
  const owner = () => `${server.key}\0${props.owner}`

  const errorFor = (kind: "rules" | "skills") => {
    const current = error()

    return current?.owner === owner() && current.kind === kind ? current.message : undefined
  }

  const choice = () => {
    const current = pending()

    return current?.owner === owner() ? current : undefined
  }

  const fits = (fields: Herdr.Instructions) =>
    Herdr.estimatedPersonaBytes({ ...props.value, ...fields }) <= Herdr.maxPersonaBytes

  const applyRules = (rules: string) => {
    if (rules.length > Herdr.maxInstructionLength) {
      setError({ owner: owner(), kind: "rules", message: "herdr.rules.error.tooLarge" })

      return
    }

    if (!fits({ rules })) {
      setError({ owner: owner(), kind: "rules", message: "herdr.persona.budgetExceeded" })

      return
    }

    setError(undefined)
    setPending(undefined)
    props.change({ rules })
  }

  const importRules = async () => {
    const started = owner()

    if (!platform.openAttachmentPickerDialog || busy()) return

    setBusy("rules")
    setError(undefined)
    setPending(undefined)

    // Stays undefined when the user cancels the picker.
    let picked: { name: string; text: string | undefined } | undefined

    const opened = await platform
      .openAttachmentPickerDialog(
        { title: language.t("herdr.rules.import"), multiple: false, extensions: ["md", "txt"] },
        async (file) => {
          picked = { name: file.name, text: decodeRules(await file.arrayBuffer()) }
        },
      )
      .then(
        () => ({ picked }),
        () => undefined,
      )

    if (!mounted) return

    setBusy(undefined)

    if (owner() !== started) return

    if (!opened) {
      setError({ owner: started, kind: "rules", message: "herdr.rules.error.failed" })

      return
    }

    if (!opened.picked) return

    const text = opened.picked.text

    if (text === undefined) {
      setError({ owner: started, kind: "rules", message: "herdr.rules.error.invalid" })

      return
    }

    // A file over the limit fits neither choice, so it is refused before the user is asked.
    if (props.value.rules?.trim() && text.length <= Herdr.maxInstructionLength) {
      setPending({ owner: started, name: opened.picked.name, text })

      return
    }

    applyRules(text)
  }

  const importFolder = async () => {
    const started = owner()

    if (!platform.importHerdrSkill || busy()) return

    setBusy("skills")
    setError(undefined)

    const result = await platform
      .importHerdrSkill(language.t("herdr.skill.import"))
      .catch(() => ({ status: "failed" }) as const)

    if (!mounted) return

    setBusy(undefined)

    if (!result || owner() !== started) return

    if (result.status !== "imported") {
      setError({ owner: started, kind: "skills", message: `herdr.skill.error.${result.status}` })

      return
    }

    const importedSkills = [...(props.value.importedSkills ?? []), result.skill]

    // The refused copy stays on disk, like every managed folder that Settings stops using.
    if (!fits({ importedSkills })) {
      setError({ owner: started, kind: "skills", message: "herdr.persona.budgetExceeded" })

      return
    }

    props.change({ importedSkills })
  }

  const ImportAlert = (input: { kind: "rules" | "skills" }) => (
    <Show when={errorFor(input.kind)}>
      {(message) => (
        <p role="alert" class="text-v2-text-text-danger">
          {language.t(message())}
        </p>
      )}
    </Show>
  )

  return (
    <div class="flex flex-col gap-3 py-3">
      <For each={["rules", "skills"] as const}>
        {(kind) => (
          <>
            <label class="flex min-w-0 flex-col gap-1">
              <span>{language.t(`herdr.persona.${kind}`)}</span>
              <textarea
                class={herdrField}
                rows={3}
                dir="auto"
                maxLength={Herdr.maxInstructionLength}
                value={props.value[kind] ?? ""}
                onInput={(event) => props.change({ [kind]: event.currentTarget.value })}
              />
            </label>
            <Show when={kind === "rules" && platform.openAttachmentPickerDialog}>
              <div class="flex min-w-0 flex-col items-start gap-2">
                <Button
                  size="small"
                  variant="outline"
                  disabled={!!busy()}
                  aria-busy={busy() === "rules"}
                  onClick={() => void importRules()}
                >
                  {language.t("herdr.rules.import")}
                </Button>
                <Show when={choice()}>
                  {(file) => (
                    <div
                      role="group"
                      aria-label={language.t("herdr.rules.import")}
                      class="flex max-w-full flex-wrap items-center gap-2"
                    >
                      <bdi class="max-w-48 truncate">{file().name}</bdi>
                      <Button size="small" variant="outline" onClick={() => applyRules(file().text)}>
                        {language.t("herdr.rules.replace")}
                      </Button>
                      <Button
                        size="small"
                        variant="outline"
                        onClick={() =>
                          applyRules(props.value.rules?.trim() ? `${props.value.rules}\n\n${file().text}` : file().text)
                        }
                      >
                        {language.t("herdr.rules.append")}
                      </Button>
                      <Button
                        size="small"
                        variant="ghost"
                        onClick={() => {
                          setError(undefined)
                          setPending(undefined)
                        }}
                      >
                        {language.t("common.cancel")}
                      </Button>
                    </div>
                  )}
                </Show>
                <ImportAlert kind="rules" />
              </div>
            </Show>
          </>
        )}
      </For>
      <Show when={props.value.importedSkills?.length || (server.isLocal && platform.importHerdrSkill)}>
        <section class="flex min-w-0 flex-col gap-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h4 class="font-medium">{language.t("herdr.skill.imported")}</h4>
            <Show when={server.isLocal && platform.importHerdrSkill}>
              <Button
                size="small"
                variant="outline"
                disabled={!!busy() || (props.value.importedSkills?.length ?? 0) >= Herdr.maxImportedSkills}
                aria-busy={busy() === "skills"}
                onClick={() => void importFolder()}
              >
                {language.t(busy() === "skills" ? "herdr.skill.importing" : "herdr.skill.import")}
              </Button>
            </Show>
          </div>
          <ImportAlert kind="skills" />
          <For each={props.value.importedSkills}>
            {(skill) => (
              <div class="flex min-w-0 items-center justify-between gap-2 border-t border-v2-border-border-base pt-1">
                <bdi class="truncate">{skill.name}</bdi>
                <Button
                  size="small"
                  variant="ghost-danger"
                  aria-label={language.t("herdr.skill.removeNamed", { name: skill.name })}
                  onClick={() =>
                    props.change({ importedSkills: props.value.importedSkills?.filter((item) => item.id !== skill.id) })
                  }
                >
                  {language.t("herdr.skill.remove")}
                </Button>
              </div>
            )}
          </For>
        </section>
      </Show>
    </div>
  )
}
