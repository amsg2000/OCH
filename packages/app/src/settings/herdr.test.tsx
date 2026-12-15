import type { ModelListOutput, ProviderListOutput } from "@opencode/client/promise"
import { Herdr } from "@opencode/schema/herdr"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { createRequire } from "node:module"
import { createComponent, createSignal } from "solid-js"
import { render } from "solid-js/web"

// Bun does not compile Solid JSX. Compile the real components with the same presets as Vite.
const require = createRequire(import.meta.url)

const solid = createRequire(require.resolve("vite-plugin-solid"))

const { transformSync } = solid("@babel/core")

// This file runs with --isolate. Replace the shared hyperscript preload so Solid owns JSX, refs, and effects.
Bun.plugin.clearAll()

Bun.plugin({
  name: "herdr-settings-solid",
  setup(build) {
    build.onLoad({ filter: /\.tsx$/ }, async (args) => ({
      contents: transformSync(await Bun.file(args.path).text(), {
        filename: args.path,
        presets: [solid.resolve("babel-preset-solid"), solid.resolve("@babel/preset-typescript")],
      }).code,
      loader: "js",
    }))
    build.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }))
  },
})

const price = (input: number) => ({ input, output: input, cache: { read: 0, write: 0 } })

const model = (
  providerID: string,
  id: string,
  name: string,
  cost: ModelListOutput["data"][number]["cost"],
): ModelListOutput["data"][number] => ({
  id,
  modelID: id,
  providerID,
  name,
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: [],
  time: { released: 0 },
  cost,
  status: "active",
  enabled: true,
  limit: { context: 128_000, output: 8_192 },
})

const connected: ProviderListOutput["data"] = [
  { id: "opencode", name: "OpenCode Zen", activation: "auto", package: "test" },
  { id: "opencode-go", name: "OpenCode Go", activation: "auto", package: "test" },
  { id: "anthropic", name: "Anthropic", activation: "auto", package: "test" },
]

const loaded: ModelListOutput["data"] = [
  model("opencode", "zen-free", "Zen Free", [price(0)]),
  model("opencode", "zen-paid", "Zen Paid", [price(3)]),
  model("opencode", "zen-tiered", "Zen Tiered", [price(0), { ...price(2), tier: { type: "context", size: 200_000 } }]),
  model("opencode", "zen-unpriced", "Zen Unpriced", []),
  model("opencode-go", "go-free", "Go Free", [price(0)]),
  model("anthropic", "claude", "Claude", [price(5)]),
  model("anthropic", "claude-free", "Claude Free", [price(0)]),
]

// Undefined while the catalog is loading, and after its request failed.
const [catalog, setCatalog] = createSignal<ModelListOutput["data"]>()

// The server, data, provider catalog and server switcher need a connected app runtime. Settings, language and
// platform are the real providers, so every assertion reads what the product actually saved.
mock.module("@/runtime/server/current", () => ({
  useServer: () => ({ key: "local", isLocal: true }),
  useData: () => ({
    location: {
      flags: { list: () => undefined, sync: async () => {} },
      model: { list: catalog },
      syncInfo: async () => {},
    },
  }),
}))

// The real conversion, because it drops price tiers and reports an unknown price as zero.
mock.module("@/providers/catalog/providers", () => ({
  useProviders: () => ({
    connected: () => {
      const models = catalog()

      return models ? [...normalizeProviderList(connected, models).all.values()] : []
    },
  }),
}))

mock.module("@/settings/servers/switcher", () => ({ SettingsServerSwitcher: () => null }))

const { normalizeProviderList } = await import("@/runtime/server/global-sync/utils")

const { LanguageProvider } = await import("@/runtime/i18n/language")

const { PlatformProvider } = await import("@/runtime/platform/platform")

const { SettingsProvider, useSettings } = await import("./model")

const { default: SettingsHerdr } = await import("./herdr")

const removeHerdrSkill = mock(async () => {})

const skill = (digit: string, name: string) => ({
  id: `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`,
  name,
})

const coordinatorSkill = skill("1", "coordinator-skill")

const workerSkill = skill("2", "worker-skill")

const disposers: (() => void)[] = []

beforeEach(() => {
  setCatalog(loaded)
  localStorage.clear()
  removeHerdrSkill.mockClear()
})

afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose())
  document.body.replaceChildren()
})

function setup() {
  let settings!: ReturnType<typeof useSettings>
  const container = document.body.appendChild(document.createElement("div"))

  const Screen = () => {
    settings = useSettings()

    return createComponent(SettingsHerdr, {})
  }

  disposers.push(
    render(
      () =>
        createComponent(PlatformProvider, {
          value: {
            platform: "web",
            openExternal() {},
            restart: async () => {},
            notify: async () => {},
            removeHerdrSkill,
          },
          get children() {
            return createComponent(LanguageProvider, {
              locale: "en",
              get children() {
                return createComponent(SettingsProvider, {
                  get children() {
                    return createComponent(Screen, {})
                  },
                })
              },
            })
          },
        }),
      container,
    ),
  )

  // Storage keeps an in-memory copy that outlives localStorage.clear(), so an earlier test's choice could return.
  settings.herdr.setCoordinator("local", undefined)

  const click = (match: (button: HTMLButtonElement) => boolean) => {
    const button = [...container.querySelectorAll("button")].find(match)

    if (!button) throw new Error("button not found")

    button.click()
  }

  const select = (label: string) => {
    const element = [...container.querySelectorAll("select")].find((item) => item.getAttribute("aria-label") === label)

    if (!element) throw new Error(`select not found: ${label}`)

    return element
  }

  return {
    settings,
    groups: (label: string) =>
      [...select(label).querySelectorAll("optgroup")].map((group) => ({
        name: group.label,
        models: [...group.querySelectorAll("option")].map((option) => option.textContent),
      })),
    // The options outside every provider group: inherit, then a saved model the groups do not list.
    ungrouped: (label: string) =>
      [...select(label).querySelectorAll("option")].flatMap((option) =>
        option.closest("optgroup") ? [] : [option.textContent],
      ),
    choose: (label: string, text: string) => {
      const element = select(label)
      const option = [...element.querySelectorAll("option")].find((item) => item.textContent === text)

      if (!option) throw new Error(`option not found: ${text}`)

      element.value = option.value
      element.dispatchEvent(new Event("change", { bubbles: true }))
    },
    warning: () => container.querySelector('[role="status"]')?.textContent,
    saved: () => settings.herdr.get("local"),
    clickText: (text: string) => click((button) => button.textContent?.trim() === text),
    clickLabel: (label: string) => click((button) => button.getAttribute("aria-label") === label),
    expandWorker: () => click((button) => button.hasAttribute("aria-expanded")),
  }
}

const profile: Herdr.Profile = {
  importedSkills: [coordinatorSkill],
  workers: [{ id: "worker-one", name: "One", engine: "opencode", importedSkills: [workerSkill] }],
}

describe("Herdr Settings imported skill folders", () => {
  test("removing a coordinator skill keeps its managed folder", () => {
    const view = setup()
    view.settings.herdr.set("local", "planning", () => profile)

    view.clickLabel("Remove imported skill coordinator-skill")

    expect(view.saved()?.planning?.importedSkills).toEqual([])
    expect(view.saved()?.planning?.workers[0]?.importedSkills).toEqual([workerSkill])
    expect(removeHerdrSkill).toHaveBeenCalledTimes(0)
  })

  test("removing a worker skill keeps its managed folder", () => {
    const view = setup()
    view.settings.herdr.set("local", "planning", () => profile)

    view.expandWorker()
    view.clickLabel("Remove imported skill worker-skill")

    expect(view.saved()?.planning?.workers[0]?.importedSkills).toEqual([])
    expect(view.saved()?.planning?.importedSkills).toEqual([coordinatorSkill])
    expect(removeHerdrSkill).toHaveBeenCalledTimes(0)
  })

  test("deleting a worker keeps its managed folders", () => {
    const view = setup()
    view.settings.herdr.set("local", "planning", () => profile)

    view.clickLabel("Remove worker One")

    expect(view.saved()?.planning?.workers).toEqual([])
    expect(removeHerdrSkill).toHaveBeenCalledTimes(0)
  })

  test("deleting a custom team keeps the managed folders of its profile and workers", () => {
    const view = setup()
    view.settings.herdr.setPersonas("local", () => [{ ...profile, id: "persona-team", name: "Docs team" }])

    view.clickText("Docs team")
    view.clickText("Remove team")

    expect(view.saved()?.personas).toEqual([])
    expect(removeHerdrSkill).toHaveBeenCalledTimes(0)
  })
})

const ref = (providerID: string, id: string) =>
  Model.Ref.make({ providerID: Provider.ID.make(providerID), id: Model.ID.make(id) })

const coordinatorField = "Coordinator model"

const workerField = "Worker model"

const paidWarning = "This model may incur OpenCode usage costs. Artifact translation still uses only free models."

const foreignWarning = "Unsupported model. The coordinator runs only OpenCode models. Change it to an OpenCode model."

describe("Herdr Settings coordinator model", () => {
  test("lists only OpenCode providers and badges models whose every price tier is zero", () => {
    const view = setup()

    expect(view.groups(coordinatorField)).toEqual([
      { name: "OpenCode Zen", models: ["Zen Free · Free", "Zen Paid", "Zen Tiered", "Zen Unpriced"] },
      { name: "OpenCode Go", models: ["Go Free · Free"] },
    ])
    expect(view.warning()).toBeUndefined()
  })

  test.each([
    ["paid", "zen-paid", "Zen Paid"],
    ["partly paid", "zen-tiered", "Zen Tiered"],
    ["unknown-price", "zen-unpriced", "Zen Unpriced"],
  ])("warns about costs for an explicit %s OpenCode model", (_, id, name) => {
    const view = setup()

    view.choose(coordinatorField, name)

    expect(view.saved()?.coordinator).toEqual(ref("opencode", id))
    expect(view.warning()).toBe(paidWarning)

    view.choose(coordinatorField, "Go Free · Free")

    expect(view.saved()?.coordinator).toEqual(ref("opencode-go", "go-free"))
    expect(view.warning()).toBeUndefined()
  })

  test("warns about costs for a saved OpenCode model the catalog no longer lists", () => {
    const view = setup()
    view.settings.herdr.setCoordinator("local", ref("opencode", "zen-gone"))

    expect(view.ungrouped(coordinatorField)).toEqual(["Use session model", "zen-gone"])
    expect(view.warning()).toBe(paidWarning)
  })

  test("keeps a legacy foreign coordinator visible and flags it until an OpenCode model replaces it", () => {
    const view = setup()
    // Free, so only its provider can be the reason for the warning.
    view.settings.herdr.set("local", "planning", () => ({ ...profile, coordinator: ref("anthropic", "claude-free") }))

    expect(view.ungrouped(coordinatorField)).toEqual(["Use session model", "claude-free"])
    expect(view.groups(coordinatorField).map((group) => group.name)).toEqual(["OpenCode Zen", "OpenCode Go"])
    expect(view.warning()).toBe(foreignWarning)

    view.choose(coordinatorField, "Zen Free · Free")

    expect(Herdr.coordinator(view.saved())).toEqual(ref("opencode", "zen-free"))
    expect(view.warning()).toBeUndefined()
  })

  test("warns about costs when prices are unavailable, until the catalog shows the model is free", () => {
    setCatalog(undefined)
    const view = setup()

    expect(view.warning()).toBeUndefined()

    view.settings.herdr.setCoordinator("local", ref("opencode", "zen-paid"))

    expect(view.ungrouped(coordinatorField)).toEqual(["Use session model", "zen-paid"])
    expect(view.warning()).toBe(paidWarning)

    setCatalog(loaded)

    expect(view.warning()).toBe(paidWarning)

    setCatalog(undefined)
    view.settings.herdr.setCoordinator("local", ref("opencode", "zen-free"))

    expect(view.warning()).toBe(paidWarning)

    setCatalog(loaded)

    expect(view.warning()).toBeUndefined()
  })

  test("flags a foreign coordinator when prices are unavailable", () => {
    setCatalog(undefined)
    const view = setup()
    view.settings.herdr.setCoordinator("local", ref("anthropic", "claude"))

    expect(view.warning()).toBe(foreignWarning)
  })
})

describe("Herdr Settings worker model", () => {
  test("offers every connected provider without badges or warnings", () => {
    const view = setup()
    view.settings.herdr.set("local", "planning", () => profile)
    view.expandWorker()

    expect(view.groups(workerField)).toEqual([
      { name: "OpenCode Zen", models: ["Zen Free", "Zen Paid", "Zen Tiered", "Zen Unpriced"] },
      { name: "OpenCode Go", models: ["Go Free"] },
      { name: "Anthropic", models: ["Claude", "Claude Free"] },
    ])

    view.choose(workerField, "Claude")

    expect(view.saved()?.planning?.workers[0]?.model).toEqual(ref("anthropic", "claude"))
    expect(view.warning()).toBeUndefined()
  })
})
