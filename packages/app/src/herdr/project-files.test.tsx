import type {
  ExperimentalHerdrProjectWorkflowsInput,
  ExperimentalHerdrSaveNoteInput,
  HerdrProjectWorkflowItem,
  HerdrWorkflowResponse,
} from "@opencode/client/promise"
import { afterEach, beforeEach, describe, expect, mock, test, vi } from "bun:test"
import { createRequire } from "node:module"
import { createComponent, createContext, createSignal, Show, useContext, type Component } from "solid-js"
import { render } from "solid-js/web"

// Bun does not compile Solid JSX. Compile the real components with the same presets as Vite.
const require = createRequire(import.meta.url)

const solid = createRequire(require.resolve("vite-plugin-solid"))

const { transformSync } = solid("@babel/core")

// This file runs with --isolate. Replace the shared hyperscript preload so Solid owns JSX, refs, and effects.
Bun.plugin.clearAll()

Bun.plugin({
  name: "herdr-project-solid",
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

const ServerContext = createContext<FakeServer>()

// The server connection needs a connected app runtime. Language, platform and settings are the real ones.
mock.module("@/runtime/server/current", () => ({
  useServer: () => useContext(ServerContext),
  useData: () => undefined,
}))

const { LanguageProvider } = await import("@/runtime/i18n/language")

const { PlatformProvider } = await import("@/runtime/platform/platform")

const { SettingsProvider } = await import("@/settings/model")

const { ServerConnection } = await import("@/runtime/server/registry")

const { HerdrProjectFiles } = await import("./project-files")

type Note = { id: string; title: string; content: string; updatedAt: number }

/** One project folder on one server. Everything the server returns for it carries `marker`. */
type ScopeFixture = {
  marker: string
  projectID: string
  directory: string
  coordinator?: { hasPlan: boolean; reportCount: number; notes: Note[] }
}

type FakeServer = ReturnType<typeof createFakeServer>

const local = ServerConnection.Key.make("local")

const remote = ServerConnection.Key.make("https://remote.example")

const team = (marker: string) => ({
  hasPlan: true,
  reportCount: 2,
  notes: [{ id: "N-1", title: `${marker} note`, content: `${marker} note body`, updatedAt: 1 }],
})

const git: ScopeFixture = { marker: "git", projectID: "proj_git", directory: "/repos/git", coordinator: team("git") }

const plain: ScopeFixture = {
  marker: "plain",
  projectID: "3f2a9c81d07e",
  directory: "/folders/plain",
  coordinator: team("plain"),
}

const loose: ScopeFixture = {
  marker: "loose",
  projectID: "global",
  directory: "/tmp/A+% é ",
  coordinator: team("loose"),
}

const distant: ScopeFixture = {
  marker: "distant",
  projectID: "global",
  directory: "/tmp/B",
  coordinator: team("distant"),
}

const disposers: (() => void)[] = []

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose())
  document.body.replaceChildren()
})

function createFakeServer(key: typeof local, scopes: ScopeFixture[]) {
  const calls = {
    projectWorkflows: new Array<ExperimentalHerdrProjectWorkflowsInput>(),
    workflow: new Array<string>(),
    saveNote: new Array<ExperimentalHerdrSaveNoteInput>(),
  }

  // A held call answers only once its gate opens, and ignores its abort signal like a response already on its way.
  const gates = new Map<string, PromiseWithResolvers<void>>()
  const gate = (name: string) => gates.get(name)?.promise
  const rejectedOnAbort = new Set<string>()
  const saveSignals = new Array<AbortSignal | undefined>()

  const saved = new Map<string, Note[]>(scopes.map((scope) => [scope.marker, scope.coordinator?.notes ?? []]))

  const coordinatorID = (scope: ScopeFixture) => `ses_${scope.marker}_coordinator`

  const find = (check: (scope: ScopeFixture) => boolean) => {
    const scope = scopes.find(check)

    if (!scope) throw new Error("The page asked for a project this server does not have")

    return scope
  }

  const item = (
    scope: ScopeFixture,
    coordinator: NonNullable<ScopeFixture["coordinator"]>,
  ): HerdrProjectWorkflowItem => ({
    sessionID: coordinatorID(scope),
    title: `${scope.marker} coordinator`,
    directory: scope.directory,
    hasPlan: coordinator.hasPlan,
    approved: coordinator.hasPlan,
    packagesDone: coordinator.hasPlan ? 1 : 0,
    packagesTotal: coordinator.hasPlan ? 3 : 0,
    reportCount: coordinator.reportCount,
    noteCount: coordinator.notes.length,
    updatedAt: 1,
  })

  const response = (scope: ScopeFixture): HerdrWorkflowResponse => ({
    state: {
      version: 1,
      packages: [],
      fingerprint: "",
      agreements: [],
      objections: [],
      notes: scope.coordinator?.notes ?? [],
    },
    hasPlan: scope.coordinator?.hasPlan ?? false,
    requiredPeers: [],
    missingAgreements: [],
    objections: [],
    terminals: [],
    workers: [],
    artifacts: { reports: [], answers: [], notes: [] },
  })

  const api = {
    experimental: {
      herdr: {
        projectWorkflows: async (input: ExperimentalHerdrProjectWorkflowsInput) => {
          calls.projectWorkflows.push(input)

          const scope = find(
            (item) =>
              item.projectID === input.projectID &&
              (input.projectID !== "global" || item.directory === input.directory),
          )

          await gate(`projectWorkflows:${scope.marker}`)

          return { items: scope.coordinator ? [item(scope, scope.coordinator)] : [] }
        },
        workflow: async (input: { sessionID: string }) => {
          calls.workflow.push(input.sessionID)
          const scope = find((item) => coordinatorID(item) === input.sessionID)
          await gate(`workflow:${scope.marker}`)

          return response({
            ...scope,
            coordinator: { ...team(scope.marker), ...scope.coordinator, notes: saved.get(scope.marker) ?? [] },
          })
        },
        saveNote: (input: ExperimentalHerdrSaveNoteInput, options?: { readonly signal?: AbortSignal }) => {
          calls.saveNote.push(input)
          saveSignals.push(options?.signal)
          const scope = find((item) => coordinatorID(item) === input.sessionID)
          const current = saved.get(scope.marker) ?? []

          const note = {
            id: input.noteID ?? `N-${current.length + 1}`,
            title: input.title ?? "",
            content: input.content ?? "",
            updatedAt: 2,
          }

          const notes = current.some((item) => item.id === note.id)
            ? current.map((item) => (item.id === note.id ? note : item))
            : [...current, note]

          // Saved before the gate: a held save is one whose response is late, not one the server has not run.
          saved.set(scope.marker, notes)
          const answer = Promise.withResolvers<HerdrWorkflowResponse>()

          // Rejects in the abort event itself, so a page that aborts before it stops waiting sees this rejection first.
          if (rejectedOnAbort.has(`saveNote:${note.title}`)) {
            options?.signal?.addEventListener("abort", () => answer.reject(options.signal?.reason), { once: true })
          }

          void Promise.resolve(gate(`saveNote:${note.title}`)).then(
            () => answer.resolve(response({ ...scope, coordinator: { hasPlan: false, reportCount: 0, notes } })),
            answer.reject,
          )

          return answer.promise
        },
      },
    },
  }

  return {
    key,
    calls,
    /** The abort signal of each `saveNote` call, in the order of `calls.saveNote`. */
    saveSignals,
    coordinatorID,
    /** Makes a held call reject as soon as its signal aborts, like a transport that closes the request. */
    rejectOnAbort: (name: string) => rejectedOnAbort.add(name),
    hold(name: string) {
      const held = Promise.withResolvers<void>()
      gates.set(name, held)

      return held
    },
    ctx: {
      sdk: { api },
    },
  }
}

function mount(content: Component) {
  const container = document.body.appendChild(document.createElement("div"))

  disposers.push(
    render(
      () =>
        createComponent(PlatformProvider, {
          value: {
            platform: "web",
            openExternal() {},
            restart: async () => {},
            notify: async () => {},
          },
          get children() {
            return createComponent(LanguageProvider, {
              locale: "en",
              get children() {
                return createComponent(SettingsProvider, {
                  get children() {
                    return createComponent(content, {})
                  },
                })
              },
            })
          },
        }),
      container,
    ),
  )

  const button = (action: string) => container.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)

  return {
    container,
    button,
    text: () => container.textContent ?? "",
    click(action: string) {
      const target = button(action)

      if (!target) throw new Error(`${action} not found`)
      target.click()
    },
  }
}

type Target = { readonly server: FakeServer; readonly scope: ScopeFixture }

function openFiles(server: FakeServer, scope: ScopeFixture) {
  const [target, setTarget] = createSignal<Target>({ server, scope })

  // Mounts the files again for another project, as Home does.
  const view = mount(() =>
    Show({
      get when() {
        return target()
      },
      keyed: true,
      children: (current: Target) =>
        createComponent(ServerContext.Provider, {
          value: current.server,
          get children() {
            return createComponent(HerdrProjectFiles, { scope: current.scope })
          },
        }),
    }),
  )

  const type = (field: "input" | "textarea", value: string) => {
    const target = view.container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      `[data-slot="herdr-note-editor"] ${field}`,
    )

    if (!target) throw new Error(`${field} not found`)
    target.value = value
    target.dispatchEvent(new Event("input", { bubbles: true }))
  }

  return {
    ...view,
    go: (server: FakeServer, scope: ScopeFixture) => setTarget({ server, scope }),
    type,
    problem: () => view.container.querySelector('[data-slot="herdr-note-problem"]')?.textContent ?? undefined,
    saveNewNote(name: string) {
      view.click("herdr-note-new")
      type("input", `${name} title`)
      type("textarea", `${name} body`)
      view.click("herdr-note-save")
    },
  }
}

// Returns as soon as the page reaches the state, so the bound only matters for a failure.
async function until(check: () => boolean) {
  const deadline = Date.now() + 4_000

  while (!check()) {
    if (Date.now() > deadline) throw new Error(`The page never got there: ${document.body.textContent}`)
    await Bun.sleep(1)
  }
}

// Every fake answers in microtasks, so one macrotask later a released response has fully arrived.
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

const loaded = (text: string, scope: ScopeFixture) => text.includes(`${scope.marker} note body`)

describe("Herdr project files", () => {
  const all = [git, plain, loose, distant]

  const createServers = () => [createFakeServer(local, [git, plain, loose]), createFakeServer(remote, [distant])]

  const expectOnly = (view: ReturnType<typeof openFiles>, scope: ScopeFixture) => {
    expect(view.text()).toContain(`${scope.marker} coordinator`)
    expect(view.container.querySelector('[data-slot="herdr-project-plan"]')?.textContent).toContain("1/3 done")
    expect(view.container.querySelector('[data-slot="herdr-project-reports"]')?.textContent).toBe("2 completed reports")
    expect(all.filter((item) => view.text().includes(`${item.marker} `))).toEqual([scope])
  }

  test.each(all)("$marker shows every file of its own scope only", async (scope) => {
    const servers = createServers()
    const server = scope === distant ? servers[1] : servers[0]
    const view = openFiles(server, scope)
    await until(() => loaded(view.text(), scope))

    expectOnly(view, scope)
    expect(server.calls.projectWorkflows).toEqual([
      scope.projectID === "global"
        ? { projectID: "global", directory: scope.directory }
        : { projectID: scope.projectID },
    ])
    expect(server.calls.workflow).toEqual([server.coordinatorID(scope)])
  })

  test("changing the project replaces one scope's files with the next one's", async () => {
    const servers = createServers()
    const [first, second] = servers
    const view = openFiles(first, git)
    await until(() => loaded(view.text(), git))

    for (const [server, scope] of [
      [first, plain],
      [first, loose],
      [second, distant],
      [first, git],
    ] as const) {
      view.go(server, scope)
      await until(() => loaded(view.text(), scope))
      expectOnly(view, scope)
    }
  })

  test("drops a previous project's file list that arrives late", async () => {
    const server = createFakeServer(local, [git, plain])
    const held = server.hold("projectWorkflows:git")
    const view = openFiles(server, git)
    await until(() => server.calls.projectWorkflows.length === 1)

    view.go(server, plain)
    await until(() => loaded(view.text(), plain))
    held.resolve()
    await settle()

    expect(view.text()).not.toContain("git ")
    expect(loaded(view.text(), plain)).toBe(true)
    // Nothing continues for the project that was left.
    expect(server.calls.workflow).toEqual([server.coordinatorID(plain)])
  })

  test("drops a previous project's dependent workflow that arrives late", async () => {
    const server = createFakeServer(local, [git, plain])
    const held = server.hold("workflow:git")
    const view = openFiles(server, git)
    await until(() => server.calls.workflow.includes(server.coordinatorID(git)))

    view.go(server, plain)
    await until(() => loaded(view.text(), plain))
    held.resolve()
    await settle()

    expect(view.text()).not.toContain("git ")
    expect(loaded(view.text(), plain)).toBe(true)
  })

  test("a notes-only coordinator shows and saves its notes without a plan", async () => {
    const notes = { ...git, coordinator: { ...team("git"), hasPlan: false, reportCount: 0 } }
    const server = createFakeServer(local, [notes])
    const view = openFiles(server, notes)
    await until(() => loaded(view.text(), notes))

    expect(view.container.querySelector('[data-slot="herdr-project-plan"]')).toBeNull()

    view.click("herdr-note-edit")
    view.type("input", "Edited title")
    view.type("textarea", "Edited body")
    view.click("herdr-note-save")
    await until(() => !view.button("herdr-note-save"))

    expect(server.calls.saveNote).toEqual([
      { sessionID: server.coordinatorID(notes), noteID: "N-1", title: "Edited title", content: "Edited body" },
    ])
    expect(view.text()).toContain("Edited body")
    expect(view.text()).not.toContain("git note body")

    view.click("herdr-note-new")
    expect(view.button("herdr-note-save")?.disabled).toBe(true)
    view.click("herdr-note-cancel")
    view.saveNewNote("Second")
    await until(() => !view.button("herdr-note-save"))

    // The server names a new note.
    expect(server.calls.saveNote[1]).toEqual({
      sessionID: server.coordinatorID(notes),
      title: "Second title",
      content: "Second body",
    })
    expect(view.text()).toContain("Second body")
  })

  test("a late response of a cancelled save keeps the note saved after it", async () => {
    const server = createFakeServer(local, [git])
    const first = server.hold("saveNote:First title")
    const view = openFiles(server, git)
    await until(() => loaded(view.text(), git))

    view.saveNewNote("First")
    await until(() => server.calls.saveNote.length === 1)
    view.click("herdr-note-cancel")
    view.saveNewNote("Second")
    // Long enough for a second save that does not wait to be answered before the first one.
    await settle()
    first.resolve()
    await until(() => !view.button("herdr-note-save"))
    await settle()

    const notes = view.container.querySelector('[data-slot="herdr-project-notes"]')?.textContent
    expect(notes).toContain("First body")
    expect(notes).toContain("Second body")
    expect(server.calls.saveNote.map((note) => note.title)).toEqual(["First title", "Second title"])
  })

  test("a failed cancelled save does not stop the next one", async () => {
    const server = createFakeServer(local, [git])
    const first = server.hold("saveNote:First title")
    const view = openFiles(server, git)
    await until(() => loaded(view.text(), git))

    view.saveNewNote("First")
    await until(() => server.calls.saveNote.length === 1)
    view.click("herdr-note-cancel")
    view.saveNewNote("Second")
    first.reject(new Error("offline"))
    await until(() => !view.button("herdr-note-save"))

    expect(view.text()).toContain("Second body")
    expect(view.problem()).toBe("Couldn’t save the note “First title”.")
  })

  // Runs `action`, then lets the time limit of the save it starts pass. Every fake answers in microtasks, so the saves
  // that follow also finish before the real clock is back.
  const expireSave = async (server: FakeServer, action: () => void) => {
    const flush = async () => {
      for (let turn = 0; turn < 100; turn++) await Promise.resolve()
    }

    const before = server.calls.saveNote.length
    vi.useFakeTimers()

    try {
      action()
      await flush()
      expect(server.calls.saveNote).toHaveLength(before + 1)
      vi.advanceTimersByTime(59_999)
      expect(server.saveSignals[before]?.aborted).toBe(false)
      vi.advanceTimersByTime(1)
      expect(server.saveSignals[before]?.aborted).toBe(true)
      await flush()
    } finally {
      vi.useRealTimers()
    }
  }

  test("a cancelled save that never finishes lets the next one through, and its late response changes nothing", async () => {
    const server = createFakeServer(local, [git])
    const first = server.hold("saveNote:First title")
    const view = openFiles(server, git)
    await until(() => loaded(view.text(), git))

    await expireSave(server, () => {
      view.saveNewNote("First")
      view.click("herdr-note-cancel")
      view.saveNewNote("Second")
    })
    await until(() => !view.button("herdr-note-save"))

    expect(server.calls.saveNote.map((note) => note.title)).toEqual(["First title", "Second title"])
    expect(view.problem()).toContain("The server didn’t confirm the note “First title” in time.")

    first.resolve()
    await settle()
    expect(view.text()).toContain("First body")
    expect(view.text()).toContain("Second body")

    view.click("herdr-note-new")
    expect(view.problem()).toBeUndefined()
  })

  test.each([
    ["ignores the abort", false],
    ["rejects on the abort", true],
  ])("an unconfirmed save that %s keeps its draft and reads the notes again", async (_, rejects) => {
    const server = createFakeServer(local, [git])
    server.hold("saveNote:First title")

    if (rejects) server.rejectOnAbort("saveNote:First title")
    const view = openFiles(server, git)
    await until(() => loaded(view.text(), git))

    await expireSave(server, () => view.saveNewNote("First"))
    await until(() => view.text().includes("First body"))

    expect(view.container.querySelector('[data-slot="herdr-note-editor"] [role="alert"]')?.textContent).toContain(
      "The server didn’t confirm this note in time.",
    )
    expect(view.container.querySelector<HTMLInputElement>('[data-slot="herdr-note-editor"] input')?.value).toBe(
      "First title",
    )
    expect(view.button("herdr-note-save")?.disabled).toBe(false)
    expect(server.calls.workflow).toHaveLength(2)
  })

  test("a project without Herdr coordinators shows an empty state and no note editor", async () => {
    const empty = { ...git, coordinator: undefined }
    const server = createFakeServer(local, [empty])
    const view = openFiles(server, empty)
    await until(() => view.text().includes("No Herdr sessions in this project yet."))

    expect(view.button("herdr-note-new")).toBeNull()
    expect(view.button("herdr-note-edit")).toBeNull()
    expect(server.calls.workflow).toEqual([])
  })
})
