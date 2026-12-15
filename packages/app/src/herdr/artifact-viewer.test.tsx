import type { HerdrWorkflowResponse, SessionInfo } from "@opencode/client/promise"
import { createMemoryHistory, MemoryRouter } from "@solidjs/router"
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { createRequire } from "node:module"
import { createComponent, createRoot, createSignal, type Component } from "solid-js"
import { render } from "solid-js/web"
import { projectHref } from "./project-route"

// Bun does not compile Solid JSX. Compile the real components with the same presets as Vite.
const require = createRequire(import.meta.url)

const solid = createRequire(require.resolve("vite-plugin-solid"))

const { transformSync } = solid("@babel/core")

// This file runs with --isolate. Replace the shared hyperscript preload so Solid owns JSX, refs, and effects.
Bun.plugin.clearAll()

Bun.plugin({
  name: "herdr-artifact-viewer-solid",
  setup(build) {
    build.onLoad({ filter: /\.tsx$/ }, async (args) => ({
      contents: transformSync(
        (await Bun.file(args.path).text()).replace(/import\.meta\.glob(?:<[^>]*>)?\([^)]*\)/g, "({})"),
        {
          filename: args.path,
          presets: [solid.resolve("babel-preset-solid"), solid.resolve("@babel/preset-typescript")],
        },
      ).code,
      loader: "js",
    }))
    build.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }))
  },
})

type SaveOptions = { title?: string; defaultPath?: string }

type ToastInput = { variant?: string; title?: string; description?: string }

const calls = {
  saveFile: new Array<{ options: SaveOptions; content: string }>(),
  toasts: new Array<ToastInput>(),
  commands: new Array<string>(),
  pluginErrors: new Array<string>(),
}

let workflow: HerdrWorkflowResponse

const directory = "/repos/git"

const session: SessionInfo = {
  id: "ses_coordinator",
  title: "Coordinator",
  projectID: "proj_git",
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 1 },
  location: { directory },
  metadata: { herdr: { settings: {}, mode: "programming" } },
}

const server = {
  key: "local",
  ctx: {
    projects: { list: () => [{ id: "proj_git", worktree: directory }] },
    sdk: {
      api: {
        session: { list: async () => ({ data: [], cursor: {} }) },
        experimental: {
          herdr: {
            projectWorkflows: async () => ({
              items: [
                {
                  sessionID: session.id,
                  title: session.title,
                  directory,
                  hasPlan: workflow.hasPlan,
                  approved: false,
                  packagesDone: 0,
                  packagesTotal: 2,
                  reportCount: 2,
                  noteCount: 1,
                  updatedAt: 1,
                },
              ],
            }),
            workflow: async () => workflow,
          },
        },
      },
    },
  },
}

// The server connection, the tab strip, the command list and the toast region need a connected app runtime. The
// dialog stack, the viewer, the Project page and the workflow bar are the real ones.
mock.module("@/runtime/server/current", () => ({ useServer: () => server, useData: () => undefined }))

const tabs = await import("@/shell/tabs/tabs")

mock.module("@/shell/tabs/tabs", () => ({ ...tabs, useTabs: () => ({ newDraft: async () => {} }) }))

const command = await import("@/shell/commands/command")

mock.module("@/shell/commands/command", () => ({
  ...command,
  useCommand: () => ({
    options: [{ id: "herdr-agents.toggle", title: "Toggle Herdr agents" }],
    trigger: (id: string) => calls.commands.push(id),
  }),
}))

const toast = await import("@/shell/notifications/toast")

mock.module("@/shell/notifications/toast", () => ({
  ...toast,
  showToast: (options: ToastInput) => calls.toasts.push(options),
}))

// The window's plugin host runs one plugin here: the real Herdr Agents window entry, on the session above.
type Contribution = { registry: string; value: object }

const contributions = new Array<Contribution>()

const [narrow, setNarrow] = createSignal(false)

const mounted = {
  key: "local\nses_coordinator",
  id: session.id,
  location: session.location,
  visit: {},
  server: {
    client: { experimental: { herdr: { workflow: async () => workflow } } },
    data: {
      session: { get: () => session },
      location: { flag: () => true, flags: { list: () => ({ herdr: true }), sync: async () => {} } },
    },
  },
}

const agents = {
  id: "herdr-agents",
  t: (key: string) => key,
  use: () => () => ({ status: "pending" }),
  add: <T extends object>(registry: { id: string }, value: T) => contributions.push({ registry: registry.id, value }),
  sessions: { current: () => mounted, list: () => [mounted] },
  screen: { current: () => ({}) },
  layout: { narrow, state: () => "closed", open() {}, hide() {} },
}

// Loaded by URL: the entry belongs to another package's program and is not one of its exports.
const entry: { default: (ctx: typeof agents) => void } = await import(
  new URL("../../../gui-plugins/src/herdr-agents/renderer.tsx", import.meta.url).href
)

createRoot(() => entry.default(agents))

const host = await import("@/runtime/plugin/host")

mock.module("@/runtime/plugin/host", () => ({
  ...host,
  usePluginHost: () => ({
    context: () => agents,
    items: (registry: { id: string }) =>
      contributions
        .filter((item) => item.registry === registry.id)
        .map((item) => ({ key: item.registry, plugin: agents.id, value: item.value })),
    fail: (_plugin: string, error: Error) => calls.pluginErrors.push(error.message),
  }),
}))

const { DialogProvider } = await import("@opencode/ui/context/dialog")

const { LanguageProvider } = await import("@/runtime/i18n/language")

const { PlatformProvider } = await import("@/runtime/platform/platform")

const { ServerConnection } = await import("@/runtime/server/registry")

const { SettingsProvider } = await import("@/settings/model")

const { HerdrArtifactViewer } = await import("./artifact-viewer")

const { HerdrProjectPage } = await import("./project-page")

const { HerdrWorkflowPanel } = await import("./workflow-panel")

// Everything a reformatting or HTML step would change: outer blank lines, trailing spaces, CRLF, tags and entities.
const canonical = (name: string) => `\n# ${name}\r\n\n- <b>bold</b> &amp; \`code\`  \n\n\n| a | b |\n|---|---|\n\n`

const files = {
  plan: canonical("Herdr Plan"),
  failed: canonical("Package 1.1.1.1 FAIL"),
  passed: canonical("Package 1.1.1.1 PASS\n### Seal\n- Report hash: `5ea1`"),
  active: canonical("Package 1.1.1.2 pending"),
  note: canonical("ملاحظة"),
}

const full: HerdrWorkflowResponse = {
  state: { version: 1, packages: [], fingerprint: "f1", agreements: [], objections: [] },
  hasPlan: true,
  requiredPeers: [],
  missingAgreements: [],
  objections: [],
  terminals: [],
  workers: [],
  artifacts: {
    plan: { markdown: files.plan, contentHash: "p" },
    reports: [
      {
        id: "1.1.1.1#1",
        packageID: "1.1.1.1",
        revisionHash: "a".repeat(64),
        contentHash: "r1",
        verdict: "FAIL",
        active: false,
        closedAt: 1,
        markdown: files.failed,
      },
      {
        id: "1.1.1.1#2",
        packageID: "1.1.1.1",
        revisionHash: "b".repeat(64),
        contentHash: "r2",
        verdict: "PASS",
        active: false,
        closedAt: 2,
        markdown: files.passed,
      },
      {
        id: "1.1.1.2#active",
        packageID: "1.1.1.2",
        revisionHash: "c".repeat(64),
        contentHash: "r3",
        active: true,
        markdown: files.active,
      },
    ],
    notes: [{ id: "N-1", title: "API: a/b", updatedAt: 1, contentHash: "n", markdown: files.note }],
  },
}

const notes = [{ id: "N-1", title: "API: a/b", content: "Body", updatedAt: 1 }]

const withNotes: HerdrWorkflowResponse = {
  ...full,
  state: { version: 1, packages: [], fingerprint: "f1", agreements: [], objections: [], notes },
}

const notesOnly: HerdrWorkflowResponse = {
  ...full,
  state: { version: 1, packages: [], fingerprint: "", agreements: [], objections: [], notes },
  hasPlan: false,
  requiredPeers: ["reviewer"],
  missingAgreements: ["reviewer"],
  artifacts: { reports: [], notes: full.artifacts.notes },
}

const disposers: (() => void)[] = []

beforeEach(() => {
  localStorage.clear()
  calls.saveFile.length = 0
  calls.toasts.length = 0
  calls.commands.length = 0
  calls.pluginErrors.length = 0
  setNarrow(false)
  workflow = withNotes
})

afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose())
  document.body.replaceChildren()
})

/** `save` answers the native dialog; without it the platform has none, as on the web. */
function mount(content: Component, save?: () => Promise<boolean>) {
  const saveFile = async (options: SaveOptions, text: string) => {
    calls.saveFile.push({ options, content: text })

    return save?.() ?? false
  }

  disposers.push(
    render(
      () =>
        createComponent(PlatformProvider, {
          value: {
            // The rest of the desktop platform is not part of this contract: the viewer reads only `saveFile`.
            platform: "web",
            openExternal() {},
            restart: async () => {},
            notify: async () => {},
            saveFile: save ? saveFile : undefined,
          },
          get children() {
            return createComponent(LanguageProvider, {
              locale: "en",
              get children() {
                return createComponent(SettingsProvider, {
                  get children() {
                    return createComponent(DialogProvider, {
                      get children() {
                        return createComponent(content, {})
                      },
                    })
                  },
                })
              },
            })
          },
        }),
      document.body.appendChild(document.createElement("div")),
    ),
  )
}

const openPage = (save?: () => Promise<boolean>) => {
  const history = createMemoryHistory()
  history.set({ value: projectHref(ServerConnection.Key.make("local"), "proj_git"), replace: true })
  mount(() => createComponent(MemoryRouter, { history, root: () => createComponent(HerdrProjectPage, {}) }), save)
}

const openPanel = (save?: () => Promise<boolean>) => mount(() => createComponent(HerdrWorkflowPanel, { session }), save)

const openViewer = async (source: HerdrWorkflowResponse, save?: () => Promise<boolean>, root = directory) => {
  mount(() => createComponent(HerdrArtifactViewer, { workflow: source, projectDirectory: root, onClose() {} }), save)
  await until(() => markdown() !== undefined)
}

// The dialog renders in a portal, so every query starts at the document.
const buttons = (action: string) => [
  ...document.querySelectorAll<HTMLButtonElement>(`[data-action="${action}"]:not(:disabled)`),
]

const click = (action: string, index = 0) => {
  const target = buttons(action)[index]

  if (!target) throw new Error(`${action} ${index} not found`)
  target.click()
}

const markdown = () => document.querySelector('[data-slot="herdr-viewer-markdown"]')?.textContent ?? undefined

const reportHeader = () => document.querySelector('[data-slot="herdr-viewer-report"]')?.textContent ?? undefined

// Returns as soon as the page reaches the state, so the bound only matters for a failure.
async function until(check: () => boolean) {
  const deadline = Date.now() + 4_000

  while (!check()) {
    if (Date.now() > deadline) throw new Error(`The page never got there: ${document.body.textContent}`)
    await Bun.sleep(1)
  }
}

// Every fake answers in microtasks, so one macrotask later an answer has fully arrived.
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

const openFrom = async (action: string) => {
  await until(() => buttons(action).length > 0)
  click(action)
  await until(() => markdown() !== undefined)
}

describe("Herdr artifact viewer", () => {
  test("shows the exact server markdown of the plan, every report round and the notes", async () => {
    await openViewer(full)

    expect(markdown()).toBe(files.plan)
    expect(reportHeader()).toBeUndefined()
    expect(buttons("herdr-viewer-report")).toHaveLength(3)

    for (const [index, report] of full.artifacts.reports.entries()) {
      click("herdr-viewer-report", index)
      expect(markdown()).toBe(report.markdown)
      expect(reportHeader()).toContain(report.packageID)
      expect(reportHeader()).toContain(report.revisionHash)
      expect(reportHeader()).toContain(report.verdict ?? "Active")
    }

    click("herdr-viewer-note")
    expect(markdown()).toBe(files.note)
    expect(reportHeader()).toBeUndefined()

    click("herdr-viewer-plan")
    expect(markdown()).toBe(files.plan)
  })

  test("a report's header scrolls with its text, so it never takes a short window's reading area", async () => {
    await openViewer(full)
    click("herdr-viewer-report")

    const text = document.querySelector('[data-slot="herdr-viewer-markdown"]')
    const header = document.querySelector('[data-slot="herdr-viewer-report"]')

    expect(text?.closest("[data-scrollable]")?.contains(header)).toBe(true)
  })

  test("a plan the server does not confirm has no Plan entry", async () => {
    await openViewer({ ...full, hasPlan: false })

    expect(buttons("herdr-viewer-plan")).toHaveLength(0)
    expect(markdown()).toBe(files.failed)
  })

  test("export writes the exact plan to Plan.md in the project folder", async () => {
    await openViewer(full, async () => true)
    expect(calls.saveFile).toEqual([])

    click("herdr-export")
    await until(() => calls.toasts.length > 0)

    expect(calls.saveFile).toEqual([
      { options: { title: "Export Plan.md", defaultPath: "/repos/git/Plan.md" }, content: files.plan },
    ])
    expect(calls.toasts).toEqual([{ variant: "success", title: "File exported" }])
  })

  test("a cancelled export saves nothing and shows no toast, and the next one runs", async () => {
    const answers = [false, true]
    await openViewer(full, async () => answers.shift() ?? false)

    click("herdr-export")
    await until(() => calls.saveFile.length === 1 && buttons("herdr-export").length === 1)
    await settle()
    expect(calls.toasts).toEqual([])
    expect(calls.saveFile).toHaveLength(1)

    click("herdr-export")
    await until(() => calls.toasts.length > 0)
    expect(calls.toasts).toEqual([{ variant: "success", title: "File exported" }])
  })

  test("a failed export shows its error and no saved toast", async () => {
    await openViewer(full, async () => {
      throw new Error("disk full")
    })

    click("herdr-export")
    await until(() => calls.toasts.length > 0)

    expect(calls.toasts).toEqual([{ variant: "error", title: "Couldn’t export the file", description: "disk full" }])
  })

  test("reports and notes export their own text under a valid file name", async () => {
    await openViewer(full, async () => false, "C:\\repos\\git")

    for (const [action, index] of [
      ["herdr-viewer-report", 1],
      ["herdr-viewer-note", 0],
    ] as const) {
      click(action, index)
      const before = calls.saveFile.length
      click("herdr-export")
      await until(() => calls.saveFile.length > before && buttons("herdr-export").length === 1)
    }

    expect(calls.saveFile.map((call) => [call.options.defaultPath, call.content])).toEqual([
      ["C:\\repos\\git\\Report-1.1.1.1-2.md", files.passed],
      ["C:\\repos\\git\\API- a-b.md", files.note],
    ])
  })

  test("a platform without a save dialog has no Export", async () => {
    await openViewer(full)

    expect(document.querySelector('[data-action="herdr-export"]')).toBeNull()
  })
})

describe("Herdr Project page files", () => {
  test.each([
    ["herdr-view-plan", files.plan],
    ["herdr-view-reports", files.active],
    ["herdr-view-note", files.note],
  ])("%s opens its own file", async (action, expected) => {
    openPage()
    await openFrom(action)

    expect(markdown()).toBe(expected)
  })

  test("exports a plan to the project folder", async () => {
    openPage(async () => true)
    await openFrom("herdr-view-plan")
    click("herdr-export")
    await until(() => calls.toasts.length > 0)

    expect(calls.saveFile[0]).toEqual({
      options: { title: "Export Plan.md", defaultPath: "/repos/git/Plan.md" },
      content: files.plan,
    })
  })

  test("a notes-only session opens its notes without a plan", async () => {
    workflow = notesOnly
    openPage()
    await openFrom("herdr-view-note")

    expect(markdown()).toBe(files.note)
    expect(document.querySelector('[data-action="herdr-view-plan"]')).toBeNull()
    expect(buttons("herdr-viewer-plan")).toHaveLength(0)
    expect(buttons("herdr-viewer-report")).toHaveLength(0)
  })
})

describe("Herdr workflow bar", () => {
  test("opens the plan and reports, exports to the project folder, and toggles the Agents pane", async () => {
    openPanel(async () => true)
    await openFrom("herdr-workflow-view")

    expect(buttons("herdr-workflow-view")[0]?.textContent).toBe("View Plan & Reports")
    expect(markdown()).toBe(files.plan)

    click("herdr-export")
    await until(() => calls.toasts.length > 0)
    expect(calls.saveFile[0]).toEqual({
      options: { title: "Export Plan.md", defaultPath: "/repos/git/Plan.md" },
      content: files.plan,
    })

    click("herdr-workflow-agents")
    expect(calls.commands).toEqual(["herdr-agents.toggle"])
  })

  test("a narrow window shows the plugin's own Agents pane in a drawer", async () => {
    workflow = {
      ...withNotes,
      workers: [{ id: "claude", engine: "claude", interactive: true, status: "working", terminalName: "claude" }],
    }

    setNarrow(true)
    openPanel()
    await until(() => buttons("herdr-workflow-agents").length > 0)
    expect(document.querySelector('[data-component="herdr-agents"]')).toBeNull()

    click("herdr-workflow-agents")
    await until(() => document.querySelector('[data-slot="mobile-panel"] [data-worker="claude"]') !== null)

    expect(calls.pluginErrors).toEqual([])
    // The command would open the pane in the side region, which a narrow window does not show.
    expect(calls.commands).toEqual([])
  })

  test("a notes-only session shows its notes and no plan", async () => {
    workflow = notesOnly
    openPanel()
    await openFrom("herdr-workflow-view")

    expect(buttons("herdr-workflow-view")[0]?.textContent).toBe("View Notes")
    expect(markdown()).toBe(files.note)
    expect(buttons("herdr-viewer-plan")).toHaveLength(0)
    expect(document.body.textContent).not.toContain("Herdr Plan")
    expect(document.body.textContent).not.toContain("Waiting for")
  })
})
