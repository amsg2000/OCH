import { Herdr } from "@opencode/schema/herdr"
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { createRequire } from "node:module"
import { createComponent } from "solid-js"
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

// The server, data, provider catalog and server switcher need a connected app runtime. Settings, language and
// platform are the real providers, so every assertion reads what the product actually saved.
mock.module("@/runtime/server/current", () => ({
  useServer: () => ({ key: "local", isLocal: true }),
  useData: () => ({
    location: { flags: { list: () => undefined, sync: async () => {} }, syncInfo: async () => {} },
  }),
}))

mock.module("@/providers/catalog/providers", () => ({ useProviders: () => ({ connected: () => [] }) }))

mock.module("@/settings/servers/switcher", () => ({ SettingsServerSwitcher: () => null }))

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

  const click = (match: (button: HTMLButtonElement) => boolean) => {
    const button = [...container.querySelectorAll("button")].find(match)

    if (!button) throw new Error("button not found")

    button.click()
  }

  return {
    settings,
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
