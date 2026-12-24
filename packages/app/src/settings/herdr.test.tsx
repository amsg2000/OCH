import type { HerdrCliModel, ModelListOutput, ProviderListOutput } from "@opencode/client/promise"
import { Herdr } from "@opencode/schema/herdr"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { Schema } from "effect"
import { createRequire } from "node:module"
import { createComponent, createSignal } from "solid-js"
import { render } from "solid-js/web"
import type { Platform } from "@/runtime/platform/platform"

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

const [serverKey, setServerKey] = createSignal("local")

// What each CLI answers when the settings ask for its models. By default none is installed.
const cliModels = mock((_input: { cli: Herdr.BuiltInCli }): readonly HerdrCliModel[] => [])

// The server, data, provider catalog and server switcher need a connected app runtime. Settings, language and
// platform are the real providers, so every assertion reads what the product actually saved.
mock.module("@/runtime/server/current", () => ({
  useServer: () => ({
    get key() {
      return serverKey()
    },
    isLocal: true,
    ctx: {
      sdk: {
        scope: "local",
        api: {
          experimental: {
            herdr: { cliModels: async (input: { cli: Herdr.BuiltInCli }) => ({ models: cliModels(input) }) },
          },
        },
      },
    },
  }),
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

const { DialogProvider } = await import("@opencode/ui/context/dialog")

const { LanguageProvider } = await import("@/runtime/i18n/language")

const { PlatformProvider } = await import("@/runtime/platform/platform")

const { SettingsProvider, useSettings } = await import("./model")

const { default: SettingsHerdr } = await import("./herdr")

const { defaultCliCatalog } = await import("./herdr-catalog-data")

const { teamTemplates } = await import("./herdr-templates")

const removeHerdrSkill = mock(async () => {})

type PickerOptions = Parameters<NonNullable<Platform["openAttachmentPickerDialog"]>>[0]

// What the user picks in the native dialogs. Undefined and null are a cancelled dialog.
const pickRules = mock((_options: PickerOptions): Promise<File | undefined> => Promise.resolve(undefined))

const pickSkill = mock((): Promise<Herdr.SkillImport | null> => Promise.resolve(null))

// Like the Desktop picker: it waits for the callback, and rejects when the callback does.
const openAttachmentPickerDialog: NonNullable<Platform["openAttachmentPickerDialog"]> = async (options, onFile) => {
  const file = await pickRules(options)

  if (file) await onFile(file)
}

const skill = (digit: string, name: string) => ({
  id: `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`,
  name,
})

const coordinatorSkill = skill("1", "coordinator-skill")

const workerSkill = skill("2", "worker-skill")

const disposers: (() => void)[] = []

beforeEach(() => {
  setCatalog(loaded)
  setServerKey("local")
  localStorage.clear()
  cliModels.mockImplementation(() => [])
  removeHerdrSkill.mockClear()
  pickRules.mockClear()
  pickSkill.mockClear()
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
            importHerdrSkill: () => pickSkill(),
            openAttachmentPickerDialog,
          },
          get children() {
            return createComponent(LanguageProvider, {
              locale: "en",
              get children() {
                return createComponent(SettingsProvider, {
                  get children() {
                    return createComponent(DialogProvider, {
                      get children() {
                        return createComponent(QueryClientProvider, {
                          client: new QueryClient(),
                          get children() {
                            return createComponent(Screen, {})
                          },
                        })
                      },
                    })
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
  settings.herdr.setTranslator("local", undefined)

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
    chosen: (label: string) =>
      [...select(label).querySelectorAll("option")].find((option) => option.selected)?.textContent,
    toggle: (label: string) => {
      const input = [...container.querySelectorAll<HTMLElement>('[role="switch"], input[type="checkbox"]')].find(
        (item) => (item.closest("[data-component]") ?? item.parentElement)?.textContent?.includes(label),
      )

      if (!input) throw new Error(`switch not found: ${label}`)

      input.click()
    },
    warning: () => container.querySelector('[role="status"]')?.textContent,
    saved: () => settings.herdr.get("local"),
    clickText: (text: string) => click((button) => button.textContent?.trim() === text),
    clickLabel: (label: string) => click((button) => button.getAttribute("aria-label") === label),
    expandWorker: () => click((button) => button.hasAttribute("aria-expanded")),
    openInstructions: () =>
      click((button) => button.hasAttribute("aria-expanded") && !!button.textContent?.startsWith("Instructions for")),
    // Opening a dialog is deferred, so its buttons exist from the next task.
    answer: async (text: string) => {
      await settle()

      const button = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
        (item) => item.textContent?.trim() === text,
      )

      if (!button) throw new Error(`dialog button not found: ${text}`)

      button.click()

      // It stays in the page through its exit animation, where the next answer would find it.
      while (document.querySelector('[role="dialog"]')) await settle()
    },
    openWorker: (name: string) =>
      click((button) => button.hasAttribute("aria-expanded") && !!button.textContent?.startsWith(name)),
  }
}

const profile: Herdr.Profile = {
  importedSkills: [coordinatorSkill],
  workers: [{ id: "worker-one", name: "One", engine: "opencode", importedSkills: [workerSkill] }],
}

describe("Herdr Settings CLI models", () => {
  const field = (label: string) => {
    const element = [...document.querySelectorAll("label")]
      .find((item) => item.querySelector("span")?.textContent === label)
      ?.querySelector("select")

    if (!element) throw new Error(`field not found: ${label}`)

    return element
  }

  const options = () => [...field("Worker model").options].map((option) => option.textContent)

  test("a worker chooses among the models its CLI offers now, the ones the user added, and its current one", async () => {
    cliModels.mockImplementation((input) =>
      input.cli === "codex"
        ? [
            { id: "gpt-new", name: "GPT New" },
            { id: "gpt-6.2-sol", name: "GPT-6.2-Sol" },
          ]
        : [],
    )
    const view = setup()
    view.settings.herdr.setCatalog("local", [{ id: "codex", models: ["gpt-6.2-sol", "gpt-6-sol", "my-model"] }])
    view.settings.herdr.set("local", "planning", () => ({
      workers: [{ id: "builder", name: "Builder", engine: "codex", cliModel: "gpt-retired" }],
    }))
    await settle()
    await settle()
    view.openWorker("Builder")

    expect(options()).toEqual(["Use CLI default model", "GPT New", "GPT-6.2-Sol", "my-model", "gpt-retired"])
    expect(field("Worker model").value).toBe("gpt-retired")

    field("Worker model").value = "gpt-new"
    field("Worker model").dispatchEvent(new Event("change", { bubbles: true }))

    expect(view.saved()?.planning?.workers[0]?.cliModel).toBe("gpt-new")
    expect(field("Worker model").value).toBe("gpt-new")
  })

  test("a chosen model stays chosen when the CLI's list arrives after the worker was opened", async () => {
    cliModels.mockImplementation(() => [{ id: "gpt-new" }, { id: "gpt-6-sol", name: "GPT-6-Sol" }])
    const view = setup()
    view.settings.herdr.setCatalog("local", [{ id: "codex", models: ["gpt-6.2-sol", "gpt-6-sol"] }])
    view.settings.herdr.set("local", "planning", () => ({
      workers: [{ id: "builder", name: "Builder", engine: "codex", cliModel: "gpt-6-sol" }],
    }))
    view.openWorker("Builder")

    expect(options()).toEqual(["Use CLI default model", "gpt-6.2-sol", "gpt-6-sol"])
    await settle()
    await settle()

    expect(options()).toEqual(["Use CLI default model", "gpt-new", "GPT-6-Sol"])
    expect(field("Worker model").value).toBe("gpt-6-sol")
  })
  test("an Antigravity model is listed once, and its effort is chosen in one place", async () => {
    cliModels.mockImplementation((input) =>
      input.cli === "antigravity"
        ? [
            { id: "gemini-4-neon-high", name: "Gemini Neon (High)" },
            { id: "gemini-4-neon-low", name: "Gemini Neon (Low)" },
            { id: "gemini-helium-low", name: "Gemini Helium (Low)" },
            { id: "gemini-helium-medium", name: "Gemini Helium (Medium)" },
            { id: "gemini-pro-orchestrator", name: "Gemini Pro Orchestrator" },
          ]
        : [],
    )
    const view = setup()
    view.settings.herdr.setCatalog("local", [{ id: "antigravity", models: [] }])
    view.settings.herdr.set("local", "planning", () => ({
      workers: [
        { id: "builder", name: "Builder", engine: "antigravity", cliModel: "gemini-4-neon-high", effort: "low" },
      ],
    }))
    await settle()
    await settle()
    view.openWorker("Builder")

    const worker = () => view.saved()?.planning?.workers[0]
    const efforts = () => [...field("Reasoning effort").options].map((option) => option.textContent)

    const choose = (label: string, value: string) => {
      field(label).value = value
      field(label).dispatchEvent(new Event("change", { bubbles: true }))
    }

    expect(options()).toEqual(["Use CLI default model", "Gemini Neon", "Gemini Helium", "Gemini Pro Orchestrator"])
    expect(efforts()).toEqual(["Low", "High"])
    // Antigravity applies the separate effort last, so that is what a worker saved with both runs at.
    expect(field("Reasoning effort").value).toBe("low")

    choose("Reasoning effort", "high")
    expect(worker()).toMatchObject({ cliModel: "gemini-4-neon-high" })
    expect(worker()?.effort).toBeUndefined()

    choose("Worker model", "gemini-helium")
    expect(worker()?.cliModel).toBe("gemini-helium-medium")
    expect(efforts()).toEqual(["Low", "Medium"])

    choose("Worker model", "gemini-pro-orchestrator")
    expect(worker()?.cliModel).toBe("gemini-pro-orchestrator")
    expect(() => field("Reasoning effort")).toThrow()
  })
})

describe("Herdr Settings ready teams", () => {
  test("fill an empty team, and are not offered once it has anything of its own", async () => {
    const view = setup()
    view.settings.herdr.setPersonas("local", () => [])
    view.clickText("Add team")
    view.clickLabel("Use the TechDraw team")

    const [team] = view.saved()?.personas ?? []
    expect(team?.id).toStartWith("persona-")
    expect(team).toMatchObject({ name: "TechDraw", behavior: "programming", lead: "designer" })
    expect(team?.workers.map((worker) => worker.id)).toEqual(["designer", "drafter", "checker"])
    expect(() => view.clickLabel("Use the FreeCAD team")).toThrow("button not found")
  })

  test("are valid teams that use models the settings list", () => {
    const catalog = defaultCliCatalog()

    for (const template of teamTemplates) {
      const team = Schema.decodeUnknownSync(Herdr.CustomPersona)({ ...template.team, id: "persona-test" })

      expect(team.workers.some((worker) => worker.id === team.lead)).toBe(true)

      for (const worker of team.workers)
        expect(catalog.find((tool) => tool.id === worker.engine)?.models).toContain(worker.cliModel ?? "")
    }
  })
})

describe("Herdr Settings imported skill folders", () => {
  test("removing a coordinator skill keeps its managed folder", () => {
    const view = setup()
    view.settings.herdr.set("local", "planning", () => profile)

    view.openInstructions()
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

  test("deleting a worker asks first and keeps its managed folders", async () => {
    const view = setup()
    view.settings.herdr.set("local", "planning", () => profile)

    view.openWorker("One")
    view.clickLabel("Remove worker One")
    await view.answer("Cancel")

    expect(view.saved()?.planning?.workers).toEqual(profile.workers)

    view.clickLabel("Remove worker One")
    await view.answer("Remove worker")

    expect(view.saved()?.planning?.workers).toEqual([])
    expect(removeHerdrSkill).toHaveBeenCalledTimes(0)
  })

  test("deleting a custom team asks first and keeps the managed folders of its profile and workers", async () => {
    const view = setup()
    view.settings.herdr.setPersonas("local", () => [{ ...profile, id: "persona-team", name: "Docs team" }])

    view.clickText("Docs team")
    view.clickText("Remove team")
    await view.answer("Cancel")

    expect(view.saved()?.personas).toHaveLength(1)

    view.clickText("Remove team")
    await view.answer("Remove team")

    expect(view.saved()?.personas).toEqual([])
    expect(removeHerdrSkill).toHaveBeenCalledTimes(0)
  })
})

const ref = (providerID: string, id: string) =>
  Model.Ref.make({ providerID: Provider.ID.make(providerID), id: Model.ID.make(id) })

const coordinatorField = "Coordinator model"

const workerField = "Worker model"

const paidWarning = "This model may incur OpenCode usage costs."

const foreignWarning = "Unsupported model. The coordinator runs only OpenCode models. Change it to an OpenCode model."

const translatorField = "Translation model"

const automatic = "Free OpenCode models (automatic)"

const translatorWarning =
  "Each translation sends the file or message to this model and may cost money or count toward your plan."

describe("Herdr Settings message relay", () => {
  const relay = "Send my messages to the workers"
  const mainWorker = "Main worker"

  const team = (view: ReturnType<typeof setup>) => {
    view.settings.herdr.set("local", "planning", () => ({
      workers: [
        { id: "one", engine: "opencode" },
        { id: "two", engine: "claude" },
        { id: "three", engine: "codex" },
        { id: "four", engine: "custom", cliID: "other" },
        { id: "five", engine: "codex", disabled: true },
      ],
    }))
  }

  test("goes to the first CLI worker until the user picks one that can take messages", () => {
    const view = setup()
    team(view)

    expect(view.ungrouped(mainWorker)).toEqual(["Worker (@one)", "Worker (@two)", "Worker (@three)"])
    expect(view.chosen(mainWorker)).toBe("Worker (@two)")

    view.choose(mainWorker, "Worker (@three)")

    expect(view.saved()?.planning?.lead).toBe("three")
    expect(view.chosen(mainWorker)).toBe("Worker (@three)")
  })

  test("turning it off leaves the messages to the coordinator", () => {
    const view = setup()
    team(view)

    view.toggle(relay)

    expect(view.saved()?.planning?.relay).toBe(false)
    expect(() => view.ungrouped(mainWorker)).toThrow()
  })
})

describe("Herdr Settings translation model", () => {
  test("lists every connected provider's models, and starts with the free ones chosen automatically", () => {
    const view = setup()

    expect(view.ungrouped(translatorField)).toEqual([automatic])
    expect(view.groups(translatorField).map((group) => group.name)).toEqual([
      "OpenCode Zen",
      "OpenCode Go",
      "Anthropic",
    ])
    expect(view.groups(translatorField)[2]?.models).toEqual(["Claude", "Claude Free · Free"])
    expect(view.warning()).toBeUndefined()
  })

  test("saves the choice apart from the coordinator, warns unless it is free, and goes back to automatic", () => {
    const view = setup()

    view.choose(translatorField, "Claude")

    expect(view.saved()?.translator).toEqual(ref("anthropic", "claude"))
    expect(view.saved()?.coordinator).toBeUndefined()
    expect(view.warning()).toBe(translatorWarning)

    view.choose(translatorField, "Zen Free · Free")

    expect(view.saved()?.translator).toEqual(ref("opencode", "zen-free"))
    expect(view.warning()).toBeUndefined()

    view.choose(translatorField, automatic)

    expect(view.saved()?.translator).toBeUndefined()
  })
})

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

type Target = "coordinator" | "worker"

const team = (target: Target, fields: Herdr.Instructions): Herdr.Profile => {
  const one = { id: "worker-one", name: "One", engine: "opencode" } as const
  const two = { id: "worker-two", name: "Two", engine: "opencode" } as const

  if (target === "coordinator") return { ...fields, workers: [one, two] }

  return { workers: [{ ...one, ...fields }, two] }
}

function openFields(target: Target, fields: Herdr.Instructions) {
  const view = setup()
  view.settings.herdr.set("local", "planning", () => team(target, fields))

  if (target === "worker") view.openWorker("One")

  if (target === "coordinator") view.openInstructions()

  const area = () => {
    const element = document.querySelector(
      target === "coordinator" ? 'section[aria-label^="Instructions for"]' : '[role="group"][aria-label="One"]',
    )

    if (!element) throw new Error(`${target} fields not found`)

    return element
  }

  const button = (text: string) => [...area().querySelectorAll("button")].find((item) => item.textContent === text)

  const press = (text: string) => {
    const element = button(text)

    if (!element) throw new Error(`button not found: ${text}`)

    element.click()
  }

  return {
    view,
    press,
    asks: () => !!button("Replace") && !!button("Append"),
    alert: () => area().querySelector('[role="alert"]')?.textContent,
    text: () => area().textContent,
    rulesField: () => area().querySelector("textarea")?.value,
    saved: () => view.saved()?.planning,
    importRules: async (content: string | Uint8Array<ArrayBuffer>) => {
      pickRules.mockImplementationOnce(() => Promise.resolve(new File([content], "rules.md")))
      press("Import rules")
      await settle()
    },
    importSkill: async (result: Herdr.SkillImport) => {
      pickSkill.mockImplementationOnce(() => Promise.resolve(result))
      press("Import skill folder")
      await settle()
    },
  }
}

// An import only chains promises after its dialog answers, so all of it has run by the next task.
const settle = () => Bun.sleep(0)

const invalidRules = "Choose a non-empty UTF-8 text file."

const tooLargeRules = "Not imported. Rules can have up to 8,000 characters in total."

const overBudget = "Not imported. The rules, skills, and imported skills of one worker or team can total up to 64 KB."

const sizedSkill = (bytes: number) => ({ ...skill("3", "sized-skill"), bytes })

const targets: Target[] = ["coordinator", "worker"]

describe.each(targets)("Herdr Settings rules import for a %s", (target) => {
  test("fills empty rules without asking", async () => {
    const fields = openFields(target, { skills: "Keep" })

    await fields.importRules("Be brief.")

    expect(pickRules.mock.calls[0]?.[0]).toMatchObject({ extensions: ["md", "txt"], multiple: false })
    expect(fields.saved()).toEqual(team(target, { rules: "Be brief.", skills: "Keep" }))
    expect(fields.rulesField()).toBe("Be brief.")
    expect(fields.asks()).toBe(false)
    expect(fields.alert()).toBeUndefined()
  })

  test.each([
    ["Replace", "New"],
    ["Append", "Old\n\nNew"],
  ])("changes existing rules only after %s", async (action, rules) => {
    const fields = openFields(target, { rules: "Old" })

    await fields.importRules("New")

    expect(fields.asks()).toBe(true)
    expect(fields.saved()).toEqual(team(target, { rules: "Old" }))

    fields.press(action)

    expect(fields.saved()).toEqual(team(target, { rules }))
    expect(fields.asks()).toBe(false)
    expect(fields.alert()).toBeUndefined()
  })

  test("cancelling the picker changes nothing", async () => {
    const fields = openFields(target, { rules: "Old" })

    fields.press("Import rules")
    await settle()

    expect(pickRules).toHaveBeenCalledTimes(1)
    expect(fields.saved()).toEqual(team(target, { rules: "Old" }))
    expect(fields.asks()).toBe(false)
    expect(fields.alert()).toBeUndefined()
  })

  test("cancelling the choice changes nothing", async () => {
    const fields = openFields(target, { rules: "Old" })

    await fields.importRules("New")
    fields.press("Cancel")

    expect(fields.saved()).toEqual(team(target, { rules: "Old" }))
    expect(fields.asks()).toBe(false)
    expect(fields.alert()).toBeUndefined()
  })

  test.each([
    ["invalid UTF-8", new Uint8Array([0x41, 0xff, 0x42])],
    ["a NUL byte", new Uint8Array([0x41, 0x00, 0x42])],
    ["no bytes", new Uint8Array()],
    ["only whitespace", new Uint8Array([0x20, 0x0a])],
  ])("refuses a file with %s", async (_, content) => {
    const fields = openFields(target, { rules: "Old" })

    await fields.importRules(content)

    expect(fields.alert()).toBe(invalidRules)
    expect(fields.asks()).toBe(false)
    expect(fields.saved()).toEqual(team(target, { rules: "Old" }))
  })

  test("reports a file that cannot be read", async () => {
    const fields = openFields(target, { rules: "Old" })
    pickRules.mockImplementationOnce(() => Promise.reject(new Error("denied")))

    fields.press("Import rules")
    await settle()

    expect(fields.alert()).toBe("Could not read the rules file.")
    expect(fields.saved()).toEqual(team(target, { rules: "Old" }))
  })

  test.each([[undefined], ["Old"]])("refuses a file over the length limit when the rules are %p", async (rules) => {
    const fields = openFields(target, { rules })

    await fields.importRules("a".repeat(Herdr.maxInstructionLength + 1))

    expect(fields.alert()).toBe(tooLargeRules)
    expect(fields.asks()).toBe(false)
    expect(fields.saved()).toEqual(team(target, { rules }))
  })

  test("refuses a small append that takes the rules over the length limit and still offers Replace", async () => {
    const rules = "a".repeat(Herdr.maxInstructionLength - 1)
    const fields = openFields(target, { rules })

    await fields.importRules("New")
    fields.press("Append")

    expect(fields.alert()).toBe(tooLargeRules)
    expect(fields.saved()).toEqual(team(target, { rules }))

    fields.press("Replace")

    expect(fields.alert()).toBeUndefined()
    expect(fields.saved()).toEqual(team(target, { rules: "New" }))
  })

  test("refuses rules that take the persona over its budget", async () => {
    const importedSkills = [sizedSkill(Herdr.maxPersonaBytes - 4)]
    const fields = openFields(target, { rules: "Old", importedSkills })

    await fields.importRules("Newer")
    fields.press("Replace")

    expect(fields.alert()).toBe(overBudget)
    expect(fields.saved()).toEqual(team(target, { rules: "Old", importedSkills }))

    fields.press("Append")

    expect(fields.alert()).toBe(overBudget)
    expect(fields.saved()).toEqual(team(target, { rules: "Old", importedSkills }))
  })

  test("asks before touching rules typed while the file was being read", async () => {
    const fields = openFields(target, {})
    const picked = Promise.withResolvers<File | undefined>()
    pickRules.mockImplementationOnce(() => picked.promise)

    fields.press("Import rules")
    fields.view.settings.herdr.set("local", "planning", () => team(target, { rules: "Typed" }))
    picked.resolve(new File(["New"], "rules.md"))
    await settle()

    expect(fields.asks()).toBe(true)
    expect(fields.saved()).toEqual(team(target, { rules: "Typed" }))
  })
})

describe.each(targets)("Herdr Settings skill budget for a %s", (target) => {
  test("accepts a skill that exactly fills the budget and refuses one byte more", async () => {
    const before = { rules: "Keep", importedSkills: [coordinatorSkill] }
    const fields = openFields(target, before)

    await fields.importSkill({ status: "imported", skill: sizedSkill(Herdr.maxPersonaBytes - 3) })

    expect(fields.alert()).toBe(overBudget)
    expect(fields.saved()).toEqual(team(target, before))
    expect(removeHerdrSkill).toHaveBeenCalledTimes(0)

    const fitting = sizedSkill(Herdr.maxPersonaBytes - 4)
    await fields.importSkill({ status: "imported", skill: fitting })

    expect(fields.alert()).toBeUndefined()
    expect(fields.saved()).toEqual(team(target, { ...before, importedSkills: [coordinatorSkill, fitting] }))
  })

  test("keeps a legacy skill without a recorded size", async () => {
    const fields = openFields(target, { importedSkills: [workerSkill] })

    expect(fields.text()).toContain("worker-skill")
    expect(fields.alert()).toBeUndefined()

    await fields.importRules("New")
    await fields.importSkill({ status: "imported", skill: sizedSkill(10) })

    expect(fields.alert()).toBeUndefined()
    expect(fields.saved()).toEqual(team(target, { rules: "New", importedSkills: [workerSkill, sizedSkill(10)] }))
  })
})

describe("Herdr Settings import that ends after its owner was left", () => {
  const before: Herdr.Instructions = { skills: "Keep", importedSkills: [coordinatorSkill] }

  const leave = {
    server: (_view: ReturnType<typeof setup>) => void setServerKey("other"),
    team: (view: ReturnType<typeof setup>) => {
      view.clickText("Build")
      view.openWorker("One")
    },
    worker: (view: ReturnType<typeof setup>) => view.openWorker("Two"),
  }

  const cases: [Target, keyof typeof leave][] = [
    ["coordinator", "server"],
    ["coordinator", "team"],
    ["worker", "server"],
    ["worker", "team"],
    ["worker", "worker"],
  ]

  // Rules start empty, so an unguarded import would write them without asking.
  const start = (target: Target) => {
    const fields = openFields(target, before)
    fields.view.settings.herdr.set("local", "programming", () => team(target, before))
    fields.view.settings.herdr.set("other", "planning", () => team(target, before))

    return fields
  }

  const expectUnchanged = (target: Target, view: ReturnType<typeof setup>) => {
    expect(view.settings.herdr.get("local")?.planning).toEqual(team(target, before))
    expect(view.settings.herdr.get("local")?.programming).toEqual(team(target, before))
    expect(view.settings.herdr.get("other")?.planning).toEqual(team(target, before))
    expect(document.querySelector('[role="alert"]')).toBeNull()
  }

  test.each(cases)("drops %s rules after a switch of %s", async (target, change) => {
    const fields = start(target)
    const picked = Promise.withResolvers<File | undefined>()
    pickRules.mockImplementationOnce(() => picked.promise)

    fields.press("Import rules")
    leave[change](fields.view)
    picked.resolve(new File(["New"], "rules.md"))
    await settle()

    expect(pickRules).toHaveBeenCalledTimes(1)
    expectUnchanged(target, fields.view)
  })

  test.each(cases)("drops a %s skill after a switch of %s", async (target, change) => {
    const fields = start(target)
    const picked = Promise.withResolvers<Herdr.SkillImport | null>()
    pickSkill.mockImplementationOnce(() => picked.promise)

    fields.press("Import skill folder")
    leave[change](fields.view)
    picked.resolve({ status: "imported", skill: sizedSkill(10) })
    await settle()

    expect(pickSkill).toHaveBeenCalledTimes(1)
    expectUnchanged(target, fields.view)
  })

  test("hides a waiting choice from the other owner", async () => {
    const fields = openFields("coordinator", { rules: "Old" })
    fields.view.settings.herdr.set("local", "programming", () => team("coordinator", { rules: "Other" }))

    await fields.importRules("New")
    fields.view.clickText("Build")

    expect(fields.asks()).toBe(false)
    expect(fields.view.saved()?.programming).toEqual(team("coordinator", { rules: "Other" }))
  })
})

describe("Herdr Settings worker switch", () => {
  const toggle = () =>
    [...document.querySelectorAll('[data-component="switch"]')]
      .find((item) => item.textContent?.includes("Use worker One"))
      ?.querySelector("input")

  test("turns a worker off and back on and keeps its settings", () => {
    const view = setup()
    view.settings.herdr.set("local", "planning", () => profile)

    expect(toggle()?.checked).toBe(true)
    toggle()?.click()
    expect(view.saved()?.planning?.workers).toEqual([{ ...profile.workers[0], disabled: true }])
    expect(document.body.textContent).toContain("Off")
    toggle()?.click()
    expect(view.saved()?.planning?.workers[0]?.disabled).toBeUndefined()
    expect(view.saved()?.planning?.workers[0]?.importedSkills).toEqual([workerSkill])
  })
})

describe("Herdr Settings Claude auto mode", () => {
  const team = (engine: Herdr.Persona["engine"]): Herdr.Profile => ({
    workers: [{ id: "worker-one", name: "One", engine }],
  })

  const toggle = () => document.querySelector<HTMLInputElement>('[data-action="herdr-auto-approve"] input')

  test("is off until the user turns it on, and turning it off removes it", () => {
    const view = setup()
    view.settings.herdr.set("local", "programming", () => team("claude"))
    view.clickText("Build")
    view.openWorker("One")

    expect(toggle()?.checked).toBe(false)
    toggle()?.click()
    expect(view.saved()?.programming?.workers[0]?.autoApprove).toBe(true)
    toggle()?.click()
    expect(view.saved()?.programming?.workers[0]?.autoApprove).toBeUndefined()
  })

  test("is offered to neither a planning team nor another tool", () => {
    const view = setup()
    view.settings.herdr.set("local", "planning", () => team("claude"))
    view.openWorker("One")
    expect(toggle()).toBeNull()

    view.settings.herdr.set("local", "programming", () => team("codex"))
    view.clickText("Build")
    view.openWorker("One")
    expect(toggle()).toBeNull()
  })
})
