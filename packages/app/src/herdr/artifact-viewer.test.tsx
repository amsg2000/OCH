import type {
  ExperimentalHerdrTranslateInput,
  HerdrTranslateResponse,
  HerdrWorkflowResponse,
  SessionInfo,
} from "@opencode/client/promise"
import { OpenCode } from "@opencode/client/promise"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { createMemoryHistory, MemoryRouter } from "@solidjs/router"
import { afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test"
import { createRequire } from "node:module"
import {
  createComponent,
  createContext,
  createRoot,
  createSignal,
  Show,
  useContext,
  type Component,
  type JSX,
} from "solid-js"
import { render } from "solid-js/web"
import { createRequestQueue } from "@/runtime/server/request-queue"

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
  translate: new Array<{ input: ExperimentalHerdrTranslateInput; signal: AbortSignal | undefined }>(),
}

let workflow: HerdrWorkflowResponse

/** Whether the plugin's files command is on; with it off the bar falls back to the dialog. */
let filesCommand = false

const model = { providerID: "opencode", id: "free-model" }

/** How the server answers a translation. It ignores the abort signal, like a response already on its way. */
let answer: (input: ExperimentalHerdrTranslateInput) => Promise<HerdrTranslateResponse>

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

// The Project page lists two coordinators, neither of them the session of the workflow bar.
const coordinators = ["ses_page_first", "ses_page_second"]

// No worker of these workflows waits for the user.
const requests = { list: () => [], sync: async () => {} }

const server = {
  key: "local",
  ctx: {
    projects: { list: () => [{ id: "proj_git", worktree: directory }] },
    data: { session: { get: () => session, permission: requests, form: requests } },
    sdk: {
      api: {
        session: { list: async () => ({ data: [], cursor: {} }) },
        experimental: {
          herdr: {
            projectWorkflows: async () => ({
              items: coordinators.map((sessionID) => ({
                sessionID,
                title: sessionID,
                directory,
                hasPlan: workflow.hasPlan,
                approved: false,
                packagesDone: 0,
                packagesTotal: 2,
                reportCount: 2,
                noteCount: 1,
                updatedAt: 1,
              })),
            }),
            workflow: async () => workflow,
            translate: (input: ExperimentalHerdrTranslateInput, options?: { readonly signal?: AbortSignal }) => {
              calls.translate.push({ input, signal: options?.signal })

              return answer(input)
            },
          },
        },
      },
    },
  },
}

const ServerContext = createContext(server)

// The server connection, the tab strip, the command list and the toast region need a connected app runtime. The
// dialog stack, the viewer, the Project page and the workflow bar are the real ones.
mock.module("@/runtime/server/current", () => ({
  useServer: () => useContext(ServerContext),
  useData: () => undefined,
}))

// The renderer loads its parser and highlighter in the background. These tests compare the text it is given.
mock.module("@opencode/session-ui/markdown", () => ({ Markdown: (props: { text: string }) => () => props.text }))

const tabs = await import("@/shell/tabs/tabs")

mock.module("@/shell/tabs/tabs", () => ({ ...tabs, useTabs: () => ({ newDraft: async () => {} }) }))

const command = await import("@/shell/commands/command")

mock.module("@/shell/commands/command", () => ({
  ...command,
  useCommand: () => ({
    options: [
      { id: "herdr-agents.toggle", title: "Toggle Herdr agents" },
      { id: "herdr-agents.files", title: "Toggle Herdr files", disabled: !filesCommand },
    ],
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
  // The app's own files view, as its plugin host provides it.
  herdr: {
    Files: () => createComponent(HerdrFilesPane, { session: mounted }),
    feed: () => ({ publish() {}, close() {} }),
  },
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

const { DialogProvider, useDialog } = await import("@opencode/ui/context/dialog")

const { LanguageProvider, loadLocaleDict } = await import("@/runtime/i18n/language")

const { PlatformProvider } = await import("@/runtime/platform/platform")

const { SettingsProvider, useSettings } = await import("@/settings/model")

const { HerdrArtifactViewer } = await import("./artifact-viewer")

const { default: HerdrFilesPane } = await import("./files-pane")

const { HerdrProjectFiles } = await import("./project-files")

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
    answers: [],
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
  artifacts: { reports: [], answers: [], notes: full.artifacts.notes },
}

const translated = (targetLanguage: string) => `# ${targetLanguage}\n\nخطة`

const disposers: (() => void)[] = []

beforeEach(() => {
  localStorage.clear()
  calls.saveFile.length = 0
  calls.toasts.length = 0
  calls.commands.length = 0
  calls.pluginErrors.length = 0
  calls.translate.length = 0
  answer = async (input) => ({ translated: translated(input.targetLanguage), model })
  setNarrow(false)
  filesCommand = false
  workflow = withNotes
})

afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose())
  document.body.replaceChildren()
})

/** `save` answers the native dialog; without it the platform has none, as on the web. */
let settings!: ReturnType<typeof useSettings>

function mount(content: Component, save?: () => Promise<boolean>, locale: "en" | "ar" = "en") {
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
              locale,
              get children() {
                return createComponent(SettingsProvider, {
                  get children() {
                    settings = useSettings()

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
  // Storage keeps an in-memory copy that outlives localStorage.clear().
  settings.herdr.setTranslator("local", undefined)
}

const openPage = (save?: () => Promise<boolean>) => {
  const history = createMemoryHistory()
  const scope = { projectID: "proj_git", directory }
  mount(
    () => createComponent(MemoryRouter, { history, root: () => createComponent(HerdrProjectFiles, { scope }) }),
    save,
  )
}

const openPanel = (save?: () => Promise<boolean>) => mount(() => createComponent(HerdrWorkflowPanel, { session }), save)

const openViewer = async (
  source: HerdrWorkflowResponse,
  save?: () => Promise<boolean>,
  root = directory,
  locale: "en" | "ar" = "en",
) => {
  mount(
    () =>
      createComponent(HerdrArtifactViewer, {
        sessionID: "ses_viewer",
        workflow: source,
        projectDirectory: root,
        onClose() {},
      }),
    save,
    locale,
  )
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

const openFrom = async (action: string, index = 0) => {
  await until(() => buttons(action).length > index)
  click(action, index)
  await until(() => markdown() !== undefined)
}

const slot = (name: string) => document.querySelector(`[data-slot="${name}"]`)?.textContent ?? undefined

const translateError = () => document.querySelector('[data-slot="herdr-translate-error"][role="alert"]')?.textContent

const translateButton = () => document.querySelector<HTMLButtonElement>('[data-action="herdr-translate"]')

const translating = () => translateButton()?.querySelector('[data-component="loader-v2"]') != null

const languageSelect = () =>
  document.querySelector<HTMLElement>('[data-action="herdr-translate-target"] [data-component="select-v2"]')

/** Moves the closed language list to its next entry, as the arrow key does. */
const nextLanguage = () => {
  const trigger = languageSelect()

  if (!trigger) throw new Error("The language list is missing")
  trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }))
}

const translate = async () => {
  click("herdr-translate")
  await until(() => slot("herdr-translate-model") !== undefined)
}

/** Keeps every translation waiting until the test answers it. */
const holdTranslations = () => {
  const held = new Array<PromiseWithResolvers<HerdrTranslateResponse>>()

  answer = () => {
    const next = Promise.withResolvers<HerdrTranslateResponse>()
    held.push(next)

    return next.promise
  }

  return held
}

/** The rejection the real client makes of the server's error response. */
const rejectTranslation = (message: string) => {
  const client = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: Object.assign(
      async () =>
        new Response(`{"_tag":"InvalidRequestError","message":${JSON.stringify(message)}}`, {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
      { preconnect: () => {} },
    ),
  })

  answer = (input) => client.experimental.herdr.translate(input)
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
    expect(document.querySelector('[data-slot="herdr-viewer-no-plan"]')?.textContent).toBe("No plan written yet.")
    expect(markdown()).toBe(files.failed)
  })

  test("lists what each agent last reported among the reports, by the agent's name", async () => {
    const answer = canonical("Risks")
    await openViewer({
      ...full,
      artifacts: {
        ...full.artifacts,
        answers: [
          { worker: "critic", at: 1, contentHash: "a1", markdown: answer },
          { worker: "helper", name: "Data analyst", at: 2, contentHash: "a2", markdown: canonical("Numbers") },
        ],
      },
    })

    const rows = buttons("herdr-viewer-answer")
    expect(rows).toHaveLength(2)
    expect(rows[0]?.textContent).toStartWith("Critic")
    expect(rows[1]?.textContent).toStartWith("Data analyst")

    click("herdr-viewer-answer")
    expect(markdown()).toBe(answer)
    expect(reportHeader()).toBeUndefined()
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

    expect(buttons("herdr-workflow-view")[0]?.textContent).toBe("Plan & reports")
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

  test("opens the files beside the conversation, and in the dialog on a narrow window", async () => {
    filesCommand = true
    openPanel()
    await until(() => buttons("herdr-workflow-view").length > 0)

    click("herdr-workflow-view")
    await settle()
    expect(calls.commands).toEqual(["herdr-agents.files"])
    expect(markdown()).toBeUndefined()

    setNarrow(true)
    await openFrom("herdr-workflow-view")
    expect(markdown()).toBe(files.plan)
    expect(calls.commands).toEqual(["herdr-agents.files"])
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

    expect(buttons("herdr-workflow-view")[0]?.textContent).toBe("Notes")
    expect(markdown()).toBe(files.note)
    expect(buttons("herdr-viewer-plan")).toHaveLength(0)
    expect(document.body.textContent).not.toContain("Herdr Plan")
    expect(document.body.textContent).not.toContain("Waiting for")
  })
})

describe("Herdr files pane", () => {
  // Timers are the test's own, so the pane loads again only when a test says so.
  beforeEach(() => jest.useFakeTimers())

  afterEach(() => jest.useRealTimers())

  const flush = async () => {
    for (const _ of Array(50)) await Promise.resolve()
  }

  const openPane = async (save?: () => Promise<boolean>) => {
    const panel = contributions.find(isFilesPanel)?.value

    if (!panel) throw new Error("The plugin has no files panel")
    mount(() => panel.render({ session: mounted }), save)
    await flush()
  }

  const refresh = async (next: HerdrWorkflowResponse) => {
    workflow = next
    jest.advanceTimersByTime(3000)
    await flush()
  }

  test("shows and exports the plan and reports without a dialog", async () => {
    await openPane(async () => true)

    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(markdown()).toBe(files.plan)

    click("herdr-viewer-report", 1)
    expect(markdown()).toBe(files.passed)

    click("herdr-export")
    await flush()
    expect(calls.saveFile[0]?.options.defaultPath).toBe("/repos/git/Report-1.1.1.1-2.md")
    expect(calls.saveFile[0]?.content).toBe(files.passed)
  })

  test("a refresh with nothing new keeps the open text and the rows in place", async () => {
    await openPane()
    const text = document.querySelector('[data-slot="herdr-viewer-markdown"]')
    const row = buttons("herdr-viewer-report")[0]

    await refresh(structuredClone(workflow))

    expect(document.querySelector('[data-slot="herdr-viewer-markdown"]')).toBe(text)
    expect(buttons("herdr-viewer-report")[0]).toBe(row)
  })

  test("a changed plan shows in place and drops the translation of the old one", async () => {
    await openPane()
    nextLanguage()
    click("herdr-translate")
    await flush()
    expect(slot("herdr-translate-model")).toBeDefined()
    const text = document.querySelector('[data-slot="herdr-viewer-markdown"]')

    await refresh({ ...full, artifacts: { ...full.artifacts, plan: { markdown: "# New", contentHash: "p2" } } })

    expect(markdown()).toBe("# New")
    expect(slot("herdr-translate-model")).toBeUndefined()
    expect(document.querySelector('[data-slot="herdr-viewer-markdown"]')).toBe(text)
  })

  test("the reader of an active report stays on its package once the round closes", async () => {
    await openPane()
    click("herdr-viewer-report", 2)
    expect(markdown()).toBe(files.active)

    await refresh({
      ...full,
      artifacts: {
        ...full.artifacts,
        reports: full.artifacts.reports.map((report) =>
          report.active
            ? {
                ...report,
                id: "1.1.1.2#1",
                active: false,
                verdict: "PASS" as const,
                contentHash: "r4",
                markdown: "done",
              }
            : report,
        ),
      },
    })

    expect(markdown()).toBe("done")
  })

  test("shares workflow updates with the bar without duplicate polling while open", async () => {
    const counter = { calls: 0 }
    const original = server.ctx.sdk.api.experimental.herdr.workflow

    server.ctx.sdk.api.experimental.herdr.workflow = async () => {
      counter.calls += 1

      return workflow
    }

    disposers.push(() => {
      server.ctx.sdk.api.experimental.herdr.workflow = original
    })

    const panel = contributions.find(isFilesPanel)?.value

    if (!panel) throw new Error("The plugin has no files panel")
    mount(() => [
      createComponent(HerdrWorkflowPanel, { session, working: () => true }),
      panel.render({ session: mounted }),
    ])
    await flush()
    const afterMount = counter.calls

    workflow = { ...full, artifacts: { ...full.artifacts, plan: { markdown: "# Synced", contentHash: "p-sync" } } }
    jest.advanceTimersByTime(3000)
    await flush()

    // Only the open files pane polled at the 3s tick; the bar skipped its own poll and received the update.
    expect(counter.calls).toBe(afterMount + 1)
    expect(markdown()).toBe("# Synced")
  })
})

type FilesPanel = { readonly id: string; render(props: { readonly session: typeof mounted }): JSX.Element }

const isFilesPanel = (item: Contribution): item is Contribution & { value: FilesPanel } =>
  "render" in item.value && "id" in item.value && item.value.id === "files"

// The first two languages of the list, under the names the server gets: never the app's own keys "zh" and "zht".
const chinese = "简体中文"

const traditional = "繁體中文"

describe("Herdr translation", () => {
  const references = [
    { kind: "plan", contentHash: "p" },
    { kind: "report", reportID: "1.1.1.1#2", contentHash: "r2" },
    { kind: "note", noteID: "N-1", contentHash: "n" },
  ] as const

  test.each([
    ["the workflow bar", session.id, openPanel, "herdr-workflow-view", 0],
    ["the second coordinator of the Project page", "ses_page_second", openPage, "herdr-view-plan", 1],
  ] as const)("%s translates its own coordinator's exact files", async (_name, sessionID, open, action, index) => {
    open()
    await openFrom(action, index)
    nextLanguage()
    await translate()

    // The second round of the first package: neither the newest report nor the first.
    click("herdr-viewer-report", 1)
    expect(markdown()).toBe(files.passed)
    await translate()

    click("herdr-viewer-note")
    expect(markdown()).toBe(files.note)
    await translate()

    expect(calls.translate.map((call) => call.input)).toEqual(
      references.map((artifact) => ({ sessionID, artifact, targetLanguage: chinese })),
    )
  })

  test("over another dialog, it still translates on the server of the page that opened it", async () => {
    const requests = new Array<string>()

    const translateElsewhere = async (input: ExperimentalHerdrTranslateInput) => {
      requests.push(input.sessionID)

      return { translated: translated(input.targetLanguage), model }
    }

    const remote = {
      ...server,
      ctx: {
        ...server.ctx,
        sdk: {
          api: {
            ...server.ctx.sdk.api,
            experimental: {
              herdr: { ...server.ctx.sdk.api.experimental.herdr, translate: translateElsewhere },
            },
          },
        },
      },
    }

    const [open, setOpen] = createSignal(false)

    mount(() => {
      void useDialog().show(() => document.createTextNode("The dialog below"))

      return createComponent(ServerContext.Provider, {
        value: remote,
        get children() {
          return createComponent(Show, {
            keyed: true,
            get when() {
              return open()
            },
            get children() {
              return createComponent(HerdrArtifactViewer, {
                sessionID: "ses_remote",
                workflow: full,
                projectDirectory: directory,
                onClose() {},
              })
            },
          })
        },
      })
    })
    await until(() => document.body.textContent?.includes("The dialog below") === true)
    setOpen(true)
    await until(() => markdown() !== undefined)
    nextLanguage()
    await translate()

    expect(requests).toEqual(["ses_remote"])
    expect(calls.translate).toEqual([])
  })

  test("an English app picks no language, and translates to the one the reader picks, also in the next file", async () => {
    await openViewer(full)

    expect(languageSelect()?.textContent).toBe("Choose a language")
    expect(languageSelect()?.getAttribute("aria-label")).toBe("Translate to")
    expect(translateButton()?.disabled).toBe(true)

    nextLanguage()
    expect(languageSelect()?.textContent).toBe(chinese)
    await translate()

    nextLanguage()
    expect(languageSelect()?.textContent).toBe(traditional)
    expect(markdown()).toBe(files.plan)
    await translate()

    click("herdr-viewer-note")
    expect(languageSelect()?.textContent).toBe(traditional)
    await translate()

    expect(calls.translate.map((call) => [call.input.artifact.kind, call.input.targetLanguage])).toEqual([
      ["plan", chinese],
      ["plan", traditional],
      ["note", traditional],
    ])
  })

  test("an Arabic app starts with Arabic picked", async () => {
    await loadLocaleDict("ar")
    await openViewer(full, undefined, directory, "ar")

    expect(languageSelect()?.textContent).toBe("العربية")
    expect(translateButton()?.disabled).toBe(false)
    expect(translateButton()?.textContent).toBe("ترجمة")

    await translate()
    expect(calls.translate.map((call) => call.input.targetLanguage)).toEqual(["العربية"])
  })

  test("shows the translation and its model, exports the English original, and switches back to it", async () => {
    await openViewer(full, async () => true)
    nextLanguage()
    await translate()

    expect(markdown()).toBe(translated(chinese))
    expect(slot("herdr-translate-model")).toBe("Translated with opencode/free-model")

    click("herdr-export")
    await until(() => calls.toasts.length > 0)
    expect(markdown()).toBe(translated(chinese))
    expect(calls.saveFile.map((call) => call.content)).toEqual([files.plan])

    expect(buttons("herdr-translate-view")[0]?.textContent).toBe("Show original English")
    click("herdr-translate-view")
    expect(markdown()).toBe(files.plan)
    expect(slot("herdr-translate-model")).toBeUndefined()

    expect(buttons("herdr-translate-view")[0]?.textContent).toBe("Show translation")
    click("herdr-translate-view")
    expect(markdown()).toBe(translated(chinese))
    expect(calls.translate).toHaveLength(1)
  })

  test("a second click while it translates sends nothing", async () => {
    const held = holdTranslations()
    await openViewer(full)
    nextLanguage()
    click("herdr-translate")

    expect(translating()).toBe(true)
    expect(translateButton()?.disabled).toBe(true)
    expect(markdown()).toBe(files.plan)
    translateButton()?.click()
    expect(calls.translate).toHaveLength(1)

    held[0]?.resolve({ translated: "done", model })
    await until(() => markdown() === "done")
    expect(translating()).toBe(false)
  })

  test.each([
    ["a stale revision", "The Herdr plan changed since it was read. Reload it and translate again."],
    ["no free model", "No free OpenCode model is available for translation."],
  ])("%s shows the server's reason over the original, and the next try works", async (_name, message) => {
    rejectTranslation(message)
    await openViewer(full)
    nextLanguage()
    click("herdr-translate")
    await until(() => translateError() !== undefined)

    expect(translateError()).toBe(message)
    expect(markdown()).toBe(files.plan)
    expect(slot("herdr-translate-model")).toBeUndefined()

    answer = async () => ({ translated: "done", model })
    await translate()
    expect(markdown()).toBe("done")
    expect(translateError()).toBeUndefined()
  })

  test("asks the model chosen in Settings, also after it changes while the file shows", async () => {
    await openViewer(full)
    nextLanguage()
    settings.herdr.setTranslator(
      "local",
      Model.Ref.make({ providerID: Provider.ID.make(model.providerID), id: Model.ID.make(model.id) }),
    )
    await translate()
    settings.herdr.setTranslator("local", undefined)
    nextLanguage()
    await translate()

    expect(calls.translate.map((call) => call.input.model)).toEqual([model, undefined])
  })

  test("reuses an already-translated file revision on return without another server call", async () => {
    await openViewer(full)
    nextLanguage()
    await translate()
    expect(markdown()).toBe(translated(chinese))
    expect(calls.translate).toHaveLength(1)

    click("herdr-viewer-note")
    expect(markdown()).toBe(files.note)
    await translate()
    expect(calls.translate).toHaveLength(2)

    click("herdr-viewer-plan")
    expect(markdown()).toBe(files.plan)
    await translate()
    expect(markdown()).toBe(translated(chinese))
    expect(calls.translate).toHaveLength(2)
  })

  test("when every free model refuses, it points to the translation model setting in the reader's language", async () => {
    const client = OpenCode.make({
      baseUrl: "http://opencode.local",
      fetch: Object.assign(
        async () =>
          new Response(
            '{"_tag":"ServiceUnavailableError","message":"big-pickle refused.","service":"herdr free translation"}',
            { status: 503, headers: { "content-type": "application/json" } },
          ),
        { preconnect: () => {} },
      ),
    })

    answer = (input) => client.experimental.herdr.translate(input)
    await loadLocaleDict("ar")
    await openViewer(full, undefined, directory, "ar")
    click("herdr-translate")
    await until(() => translateError() !== undefined)

    expect(translateError()).toBe(
      "تعذّرت الترجمة بالنماذج المجانية الآن. حاول لاحقًا، أو اختر نموذج ترجمة من الإعدادات › \u2066Herdr\u2069.",
    )
  })

  test("a server that never answers in time shows the localized timeout, and the next try works", async () => {
    // The app's real request queue, with a shorter wait for the response headers.
    const queue = createRequestQueue({
      fetch: Object.assign(
        (resource: RequestInfo | URL) =>
          new Promise<Response>((_, reject) => {
            if (!(resource instanceof Request)) return reject(new Error("The queue sends a Request"))

            resource.signal.addEventListener("abort", () => reject(resource.signal.reason), { once: true })
          }),
        { preconnect: () => {} },
      ),
      setupHeadersTimeoutMs: 10,
    })

    disposers.push(queue.dispose)

    const client = OpenCode.make({ baseUrl: "http://opencode.local", fetch: queue.fetch })

    answer = (input) => client.experimental.herdr.translate(input)
    await loadLocaleDict("ar")
    await openViewer(full, undefined, directory, "ar")
    click("herdr-translate")
    await until(() => translateError() !== undefined)

    expect(translateError()).toBe("استغرقت الترجمة وقتًا طويلًا. حاول مرة أخرى.")
    expect(markdown()).toBe(files.plan)
    expect(translateButton()?.disabled).toBe(false)

    answer = async () => ({ translated: "done", model })
    await translate()
    expect(markdown()).toBe("done")
    expect(translateError()).toBeUndefined()
  })

  const late = [
    [
      "success",
      (call: PromiseWithResolvers<HerdrTranslateResponse> | undefined) => call?.resolve({ translated: "late", model }),
    ],
    [
      "rejection",
      (call: PromiseWithResolvers<HerdrTranslateResponse> | undefined) => call?.reject(new Error("late failure")),
    ],
  ] as const

  test.each(late)("a late %s of the previous file never reaches the next one", async (_name, finish) => {
    const held = holdTranslations()
    await openViewer(full)
    nextLanguage()
    click("herdr-translate")
    expect(calls.translate[0]?.signal?.aborted).toBe(false)

    click("herdr-viewer-note")
    expect(calls.translate[0]?.signal?.aborted).toBe(true)
    expect(translating()).toBe(false)

    click("herdr-translate")
    finish(held[0])
    await settle()
    expect(calls.translate[1]?.signal?.aborted).toBe(false)
    expect(translating()).toBe(true)
    expect(markdown()).toBe(files.note)
    expect(translateError()).toBeUndefined()

    held[1]?.resolve({ translated: "second", model })
    await until(() => markdown() === "second")
  })

  test.each(late)("a late %s in the previous language never replaces the one shown", async (_name, finish) => {
    const held = holdTranslations()
    await openViewer(full)
    nextLanguage()
    click("herdr-translate")

    nextLanguage()
    expect(calls.translate[0]?.signal?.aborted).toBe(true)

    click("herdr-translate")
    held[1]?.resolve({ translated: "second", model })
    await until(() => markdown() === "second")

    finish(held[0])
    await settle()
    expect(markdown()).toBe("second")
    expect(translateError()).toBeUndefined()
    expect(calls.translate.map((call) => call.input.targetLanguage)).toEqual([chinese, traditional])
  })

  test.each(late)("closing the viewer aborts, and a late %s never shows in the next one", async (_name, finish) => {
    const held = holdTranslations()
    openPanel()
    await openFrom("herdr-workflow-view")
    nextLanguage()
    click("herdr-translate")

    document.querySelector<HTMLElement>('[data-slot="dialog-close-button"]')?.click()
    await until(() => markdown() === undefined)
    expect(calls.translate[0]?.signal?.aborted).toBe(true)

    await openFrom("herdr-workflow-view")
    nextLanguage()
    click("herdr-translate")
    finish(held[0])
    await settle()
    expect(translating()).toBe(true)
    expect(markdown()).toBe(files.plan)
    expect(translateError()).toBeUndefined()

    held[1]?.resolve({ translated: "second", model })
    await until(() => markdown() === "second")
  })
})
