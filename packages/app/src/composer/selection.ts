import { Herdr } from "@opencode/schema/herdr"
import { batch, createEffect, createMemo, on } from "solid-js"
import { createStore } from "solid-js/store"
import type { ComposerControls } from "./adapter"
import { useLocal, type ModelKey, type ModelSelection } from "@/providers/models/selection"
import { useWorkspaceLocation } from "@/workspaces/location"
import { useProviders } from "@/providers/catalog/providers"
import { useData } from "@/runtime/server/current"
import { useLanguage } from "@/runtime/i18n/language"
import { normalizeAgentList, normalizeProviderList } from "@/runtime/server/global-sync/utils"
import { isFreeModel, useModels } from "@/providers/models/models"
import { modelBadge } from "@/usage/limits"
import { createUsageLimits } from "@/usage/model"
import {
  cycleModelVariant,
  durableVariantSelection,
  getConfiguredAgentVariant,
  INHERIT_VARIANT,
  resolveModelVariant,
  variantSelectionFrom,
} from "@/providers/models/variant"
import { cycleModelSpeed } from "@/providers/models/speed"
import type { AgentChoices } from "@/providers/models/selection-machine"
import { useComposerState } from "./persistence"
import { useConfiguredModel } from "@/providers/models/configured"
import { useGlobal } from "@/runtime/server/runtime"
import { composerModelLabelKey, composerModelLabels, composerProviderName } from "./model-label"

const CONVERSATION_AGENT = "conversation"

/** The built-in agents, first in the menu and in this order. */
const BUILTIN_AGENTS = {
  plan: "composer.agent.plan",
  build: "composer.agent.build",
  conversation: "composer.agent.chat",
} as const

/** The Herdr team that does an agent's work while Herdr is on. Any other agent works without a team. */
const HERDR_MODES = new Map<string | undefined, Herdr.Mode>([
  ["plan", "planning"],
  ["build", "programming"],
])

const isBuiltin = (name: string): name is keyof typeof BUILTIN_AGENTS => Object.hasOwn(BUILTIN_AGENTS, name)

export type ComposerHerdrAgents = {
  available: () => boolean
  enabled: () => boolean
  mode: () => Herdr.Selection | undefined
  personas: () => readonly Herdr.CustomPersona[]
  /** The team the messages go to. */
  team: () => Herdr.Profile | undefined
  onSelect: (mode?: Herdr.Selection) => void
}

export function createComposerControls(
  input: {
    model?: ModelSelection
    sessionID?: () => string | undefined
    herdr?: ComposerHerdrAgents
  } = {},
) {
  const local = useLocal()
  const language = useLanguage()
  const sdk = useWorkspaceLocation()
  const data = useData()
  const providers = useProviders(() => sdk().directory)
  const models = useGlobal().models
  const usage = createUsageLimits({ model: () => (input.model ?? local.model).current(), sessionID: input.sessionID })

  const modelLabels = createMemo(() =>
    composerModelLabels(
      providers.all(),
      providers.connected().map((provider) => provider.id),
    ),
  )

  const loading = () => {
    const selection = input.model ?? local.model

    return (
      !selection.ready() || data.location.agent.list({ directory: sdk().directory }) === undefined || !providers.ready()
    )
  }

  // Until this Location's catalog loads, the default Location's or one visited earlier nearly always lists the same
  // model, so it names the chips; the loaded names then replace them in place.
  const preview = createMemo(() => {
    if (!loading()) return
    const expected = (input.model ?? local.model).preview?.()

    if (!expected) return

    const catalogs = providers.ready()
      ? [
          {
            all: providers.all(),
            connected: providers.connected().map((provider) => provider.id),
          },
        ]
      : [undefined, ...data.session.list().map((item) => item.location)].map((location) => {
          const provider = data.location.provider.list(location)
          const catalog = data.location.model.list(location)

          if (!provider || !catalog) return
          const normalized = normalizeProviderList(provider, catalog)

          return { all: normalized.all, connected: normalized.connected }
        })

    const match = catalogs
      .map(
        (catalog) =>
          catalog && {
            ...catalog,
            model: catalog.all.get(expected.model.providerID)?.models[expected.model.modelID],
          },
      )
      .find((item) => !!item?.model)

    if (!match?.model) return
    const variants = Object.keys(match.model.variants ?? {})

    return {
      provider: composerProviderName(expected.model.providerID, match.all, match.connected),
      model: match.model.name.replace("(latest)", "").trim(),
      label: composerModelLabels(match.all, match.connected).get(
        composerModelLabelKey(expected.model.providerID, expected.model.modelID),
      ),
      // Usage limits aren't known yet, but a free model reads as free from the first frame.
      badge: isFreeModel({ provider: { id: expected.model.providerID }, cost: match.model.cost })
        ? ({ kind: "free" } as const)
        : undefined,
      variants,
      variant:
        resolveModelVariant({
          variants,
          selected: expected.selected,
          configured: undefined,
          preferred: models.store.variant?.[`${expected.model.providerID}/${expected.model.modelID}`],
        }) ?? "default",
    }
  })

  return createMemo<ComposerControls>(() => {
    const selection = input.model ?? local.model
    const key = selection.key()
    const current = selection.current()

    const baseOptions = local.agent.list().map((agent) => agent.name)
    const herdr = input.herdr
    const herdrAvailable = herdr ? herdr.available() : false
    const herdrActive = herdrAvailable && herdr ? herdr.enabled() : false
    const herdrMode = herdr?.mode()
    const personas = herdrAvailable && herdr ? herdr.personas() : []
    const activePersona = herdrActive ? personas.find((item) => item.id === herdrMode) : undefined
    const currentAgent = local.agent.current()?.name ?? ""

    const names = [
      ...Object.keys(BUILTIN_AGENTS).filter((name) => baseOptions.includes(name)),
      ...baseOptions.filter((name) => !isBuiltin(name)),
    ]

    // Plan and Build go to the Herdr team while Herdr is on, and to the OpenCode model alone while it is off.
    const items = [
      ...names.map((name) => ({ id: name, label: isBuiltin(name) ? language.t(BUILTIN_AGENTS[name]) : name })),
      ...(herdrActive ? personas : []).map((persona) => ({
        id: persona.id,
        label: persona.name?.trim() || language.t("herdr.team.unnamed"),
      })),
    ]

    const effectiveAgent =
      currentAgent === CONVERSATION_AGENT
        ? CONVERSATION_AGENT
        : herdrActive
          ? herdrMode === "planning"
            ? "plan"
            : herdrMode === "programming"
              ? "build"
              : activePersona?.behavior === "programming"
                ? "build"
                : activePersona
                  ? "plan"
                  : currentAgent
          : currentAgent

    const selectedAgentItem =
      effectiveAgent === CONVERSATION_AGENT ? effectiveAgent : (activePersona?.id ?? effectiveAgent)

    const selectAgent = (value: string | undefined) => {
      const persona = personas.find((item) => item.id === value)

      if (persona) {
        local.agent.set(persona.behavior === "programming" ? "build" : "plan")
        herdr?.onSelect(persona.id)

        return
      }

      local.agent.set(value)

      // Chat leaves the team as it is, so going back to Plan or Build returns to it.
      if (!herdrActive || value === CONVERSATION_AGENT) return

      herdr?.onSelect(HERDR_MODES.get(value))
    }

    return {
      agents: {
        available: normalizeAgentList(data.location.agent.list({ directory: sdk().directory }) ?? []),
        options: baseOptions,
        items,
        selectedItem: selectedAgentItem,
        current: effectiveAgent,
        visible: local.agent.visible(),
        select: selectAgent,
        team: herdrActive && effectiveAgent !== CONVERSATION_AGENT ? herdr?.team() : undefined,
      },
      model: {
        selection,
        providerName:
          key &&
          composerProviderName(
            key.providerID,
            providers.all(),
            providers.connected().map((provider) => provider.id),
          ),
        label: key && modelLabels().get(composerModelLabelKey(key.providerID, key.modelID)),
        paid: providers.paid().length > 0,
        badge: modelBadge(current, { free: !!current && isFreeModel(current), info: usage() }),
        // The session's model applies only to its agent, so resolve agents before showing a model.
        loading: loading(),
        preview: preview(),
      },
    }
  })
}

export function createComposerModelSelection(input: {
  agent: () => { name: string; model?: ModelKey; variant?: string } | undefined
  defaultModel?: () => ModelKey | undefined
}) {
  const sdk = useWorkspaceLocation()
  const models = useModels()
  const local = useLocal()
  const prompt = useComposerState()
  const configuredModel = useConfiguredModel()
  const [remembered, setRemembered] = createStore<Record<string, ModelKey | undefined>>({})
  createEffect(
    on(
      () => input.agent()?.name,
      (name, previous) => {
        if (!name || !previous || name === previous) return
        batch(() => {
          const model = prompt.model.current()
          setRemembered(previous, model ? { providerID: model.providerID, modelID: model.modelID } : undefined)
          prompt.model.set(remembered[name] ? { ...remembered[name] } : undefined)
        })
      },
    ),
  )
  const providers = useProviders(() => sdk().directory)
  const connected = createMemo(() => new Set(providers.connected().map((item) => item.id)))

  const valid = (model: Pick<ModelKey, "providerID" | "modelID">) => {
    const provider = providers.all().get(model.providerID)

    return !!provider?.models[model.modelID] && connected().has(model.providerID)
  }

  const recent = () => models.recent.list().find(valid)

  const fallback = () =>
    providers.connected().flatMap((provider) => {
      const modelID = Object.values(provider.models)[0]?.id

      return modelID ? [{ providerID: provider.id, modelID }] : []
    })[0]

  const key = () => {
    if (!configuredModel.ready()) return

    return [
      prompt.model.current(),
      input.defaultModel?.(),
      input.agent()?.model,
      configuredModel(),
      recent(),
      fallback(),
    ].find((item): item is ModelKey => !!item && valid(item))
  }

  const current = () => {
    const item = key()

    return item && valid(item) ? models.find(item) : undefined
  }

  const recentModels = createMemo(() =>
    models.recent
      .list()
      .map(models.find)
      .filter((item): item is NonNullable<typeof item> => !!item),
  )

  const favoriteModels = createMemo(() =>
    models.favorite
      .list()
      .map(models.find)
      .filter((item): item is NonNullable<typeof item> => !!item),
  )

  const currentKey = () => {
    const item = current()

    return item && { providerID: item.provider.id, modelID: item.id }
  }

  const selection = {
    trackSessionCommit: local.model.trackSessionCommit,
    remembered: (): AgentChoices =>
      Object.fromEntries(
        Object.entries(remembered).flatMap(([name, model]) =>
          model ? [[name, { providerID: model.providerID, modelID: model.modelID, variant: INHERIT_VARIANT }]] : [],
        ),
      ),
    ready: Object.assign(() => models.ready() && configuredModel.ready(), { promise: models.ready.promise }),
    key,
    current,
    standard() {
      const item = currentKey()

      return item && models.find(models.standard(item))
    },
    recent: recentModels,
    favorite: { list: favoriteModels, toggle: models.favorite.toggle },
    list: models.listed,
    speed: {
      list() {
        const item = currentKey()

        return item ? models.speed.list(item) : []
      },
      current() {
        const item = currentKey()

        return item && models.speed.of(item)
      },
      set(value: string | undefined) {
        batch(() => {
          const item = currentKey()
          const target = item && models.speed.model(item, value)

          if (!target) return
          models.speed.remember(target, value)
          selection.set(target)
        })
      },
      cycle() {
        const items = selection.speed.list()

        if (items.length === 0) return
        selection.speed.set(cycleModelSpeed(selection.speed.current(), items))
      },
    },
    cycle(direction: 1 | -1) {
      const items = recentModels()
      const item = selection.standard()

      if (!item) return
      const index = items.findIndex((entry) => entry.provider.id === item.provider.id && entry.id === item.id)

      const next =
        items[
          index === -1 ? (direction === 1 ? 0 : items.length - 1) : (index + direction + items.length) % items.length
        ]

      if (next) selection.set({ providerID: next.provider.id, modelID: next.id })
    },
    set(picked: ModelKey | undefined, options?: { recent?: boolean }) {
      batch(() => {
        if (picked && !valid(picked)) return
        // A model runs at the speed last used with it.
        const item = picked && models.speed.remembered(picked)
        const previous = currentKey()
        const prompted = prompt.model.current()

        // Keep explicit choices across speeds, but resolve inherited variants for the target.
        const same =
          item &&
          previous &&
          models.standard(previous).modelID === models.standard(item).modelID &&
          previous.providerID === item.providerID

        prompt.model.set(
          item ? { ...item, variant: same && prompted && valid(prompted) ? prompted.variant : undefined } : undefined,
        )

        if (!item) return
        models.setVisibility(item, true)

        if (options?.recent) models.recent.push(item)
      })
    },
    visible: models.visible,
    setVisibility: models.setVisibility,
    variant: {
      configured(model = current()) {
        if (!model) return

        const key = { providerID: model.provider.id, modelID: model.id }
        const target = { ...key, baseModelID: models.standard(key).modelID, variants: model.variants }
        const global = configuredModel()

        return (
          getConfiguredAgentVariant({ agent: input.agent(), model: target }) ??
          getConfiguredAgentVariant({ agent: { model: global, variant: global?.variant }, model: target })
        )
      },
      current(item?: ModelKey) {
        const model = item ? models.find(item) : current()
        const same = !item || (current()?.provider.id === item.providerID && current()?.id === item.modelID)
        const prompted = prompt.model.current()
        const configured = this.configured(model)

        return resolveModelVariant({
          variants: Object.keys(model?.variants ?? {}),
          selected: same && prompted && valid(prompted) ? variantSelectionFrom(prompted.variant) : INHERIT_VARIANT,
          configured,
          preferred: model
            ? models.variant.get(
                { providerID: model.provider.id, modelID: model.id },
                { siblingFallback: configured === undefined },
              )
            : undefined,
        })
      },
      list() {
        return Object.keys(current()?.variants ?? {})
      },
      set(value: string | undefined) {
        batch(() => {
          const model = current()

          if (!model) return
          prompt.model.set({ providerID: model.provider.id, modelID: model.id, variant: value ?? null })
          models.variant.set({ providerID: model.provider.id, modelID: model.id }, value)
        })
      },
      cycle() {
        const variants = this.list()

        if (variants.length === 0) return
        this.set(
          cycleModelVariant({
            variants,
            selected: durableVariantSelection(this.current()),
            configured: undefined,
          }),
        )
      },
    },
  }

  return selection satisfies ModelSelection
}
