import { setupTimeline } from "../utils/timeline"
import { timelinePresets } from "@opencode/session-ui/timeline/detail"
import { expect, test, type Page } from "@playwright/test"
import type {
  FormInfo,
  HerdrLiveTerminal,
  HerdrWorkerStatus,
  HerdrWorkflowResponse,
  PermissionRequest,
  SessionMessageInfo,
} from "@opencode/client/promise"
import { pageMessagesFrom, sessionHref } from "../utils/app"
import { emptyHerdrWorkflow, type MockAnswer, type MockHerdrWorkerMessage } from "../utils/mock-server"
import { openSession, type WorkspaceInput } from "../utils/workspace"

const ACTIVATION = "0b6f8f7e-3c2a-4d1b-9a8e-1f2e3d4c5b6a"

const COORDINATOR = "ses_herdr_coordinator"

const CHILD = "ses_herdr_worker"

const PLAIN = "ses_herdr_plain"

const TERMINAL = "hc-coordinator-claude-1"

const member = { settings: {}, activation: ACTIVATION }

const cli: HerdrWorkerStatus = {
  id: "claude",
  name: "CLI worker",
  engine: "claude",
  interactive: true,
  status: "working",
  terminalName: TERMINAL,
}

const oneShot: HerdrWorkerStatus = {
  id: "aider",
  name: "One-shot worker",
  engine: "custom",
  interactive: false,
  status: "one-shot",
}

const native: HerdrWorkerStatus = {
  id: "implementer",
  name: "Native worker",
  engine: "opencode",
  interactive: true,
  status: "idle",
  sessionID: CHILD,
}

const liveTerminal: HerdrLiveTerminal = { address: "hc-1", name: TERMINAL, state: "live", status: "working" }

function snapshot(
  workers: HerdrWorkerStatus[],
  terminals: HerdrLiveTerminal[] = [liveTerminal],
): HerdrWorkflowResponse {
  return { ...emptyHerdrWorkflow(), workers, terminals }
}

function ok(body: HerdrWorkflowResponse): MockAnswer {
  return { status: 200, body }
}

// A coordinator conversation, a plain one, and the native worker's child session.
function workspace(
  input: Partial<WorkspaceInput> & { blocked?: boolean },
): WorkspaceInput & { sessionID: string; blocked?: boolean } {
  return {
    name: "HerdrAgents",
    flags: { herdr: true },
    persistentPty: { capability: true },
    sessions: [
      { id: COORDINATOR, title: "Coordinator", metadata: { herdr: member } },
      { id: PLAIN, title: "Plain conversation" },
      { id: CHILD, title: "Worker", parentID: COORDINATOR, metadata: { herdr: { ...member, worker: "implementer" } } },
    ],
    seed: { tabs: [COORDINATOR, PLAIN] },
    sessionID: COORDINATOR,
    ...input,
  }
}

function header(page: Page) {
  return page.getByRole("button", { name: "Herdr agents", exact: true })
}

function agentsPane(page: Page) {
  return page.locator('[data-component="herdr-agents"]')
}

function conversationTab(page: Page, sessionID: string) {
  return page.locator(`[data-titlebar-tab-link][href="${sessionHref(sessionID)}"]`)
}

test("the Agents pane shows only for Herdr coordinators with the herdr flag; one-shot CLIs never attach", async ({
  page,
}) => {
  await openSession(page, workspace({ herdrWorkflow: () => ok(snapshot([cli, oneShot])) }))

  await header(page).click()
  const pane = agentsPane(page)
  const once = pane.locator('[data-worker="aider"]')

  await expect(pane.locator('[data-worker="claude"]').getByRole("button", { name: "Attach terminal" })).toBeEnabled()
  await expect(once.getByText("Idle", { exact: true })).toBeVisible()
  await expect(once.getByRole("button", { name: "Attach terminal" })).toHaveCount(0)

  await conversationTab(page, PLAIN).click()
  await expect(page.getByRole("heading", { name: "Plain conversation" })).toBeVisible()
  await expect(header(page)).toHaveCount(0)
  await expect(pane).toHaveCount(0)

  await conversationTab(page, COORDINATOR).click()
  await expect(header(page)).toBeVisible()
})

test("the Agents pane and the team bar name the model each worker runs on", async ({ page }) => {
  const codex: HerdrWorkerStatus = { ...native, id: "builder", name: "Builder", engine: "codex", model: "gpt-new" }

  const unknown: HerdrWorkerStatus = {
    id: "critic",
    name: "Critic",
    engine: "antigravity",
    interactive: true,
    status: "not_started",
  }

  await openSession(page, workspace({ herdrWorkflow: () => ok(snapshot([codex, unknown])) }))

  const bar = page.locator('[data-component="herdr-team"]')
  await expect(bar.locator('[data-agent="builder"]')).toContainText("gpt-new")

  await header(page).click()
  const pane = agentsPane(page)

  await expect(pane.locator('[data-worker="builder"]')).toContainText("gpt-new")
  await expect(pane.locator('[data-worker="critic"]')).toContainText("CLI default model")
})

test("the side panel opens on its choices, with Agents among them", async ({ page }) => {
  await openSession(page, workspace({ herdrWorkflow: () => ok(snapshot([cli])) }))

  await expect(header(page)).toBeVisible()
  await page.getByRole("button", { name: "Toggle review", exact: true }).click()

  const choices = page.getByRole("tabpanel", { name: "New tab", exact: true })

  await expect(choices.getByRole("button", { name: /^Review/ })).toBeVisible()
  await expect(agentsPane(page)).toHaveCount(0)
  await choices.getByRole("button", { name: /^Agents/ }).click()
  await expect(agentsPane(page).locator('[data-worker="claude"]')).toBeVisible()
})

test("a working agent shows what it is doing, in its row and above the composer", async ({ page }) => {
  const working: HerdrWorkerStatus = {
    ...cli,
    status: "running",
    activity: { kind: "reading", target: "src/index.ts" },
  }

  const finished: HerdrWorkerStatus = { ...working, id: "codex", engine: "codex", name: "Finished", status: "done" }

  await openSession(page, workspace({ herdrWorkflow: () => ok(snapshot([working, finished])) }))
  await header(page).click()

  const row = agentsPane(page).locator('[data-worker="claude"]')
  const bar = page.locator('[data-component="herdr-team"]')

  await expect(row.locator('[data-slot="agent-activity"]')).toHaveText("Reading src/index.ts")
  await expect(bar.locator('[data-agent="claude"] [data-slot="agent-activity"]')).toHaveText("Reading src/index.ts")
  await expect(agentsPane(page).locator('[data-slot="agent-activity"]')).toHaveCount(1)
  await expect(bar.locator('[data-slot="agent-activity"]')).toHaveCount(1)
})

test("@ offers the team by name, colors the name, and sends it as text", async ({ page }) => {
  const prompts: string[] = []

  const view = await openSession(page, {
    ...workspace({ findFiles: () => [] }),
    sessions: [
      {
        id: COORDINATOR,
        title: "Coordinator",
        metadata: {
          herdr: {
            mode: "programming",
            activation: ACTIVATION,
            settings: {
              programming: {
                workers: [
                  { id: "implementer", name: "Layla", engine: "claude" },
                  { id: "worker-2", name: "مهندس الأبراج", engine: "codex" },
                  { id: "worker-3", name: "Resting", engine: "codex", disabled: true },
                ],
              },
            },
          },
        },
      },
    ],
    seed: { tabs: [COORDINATOR] },
    onPrompt: ({ body }) => void prompts.push(body.text),
  })

  // The names the editor colors, as the browser paints them.
  const colored = () =>
    page.evaluate(() => [...(CSS.highlights.get("composer-mention") ?? [])].map((range) => String(range)))

  await view.editor.click()
  await page.keyboard.type("@")
  const options = page.getByRole("option")
  await expect(options.nth(0)).toContainText("@Layla")
  await expect(options.nth(1)).toContainText("@مهندس الأبراج")
  await expect(page.getByRole("option", { name: "Resting" })).toHaveCount(0)

  await page.keyboard.type("مهن")
  await expect(options.first()).toContainText("@مهندس الأبراج")
  await page.keyboard.press("Enter")
  await expect(view.editor).toHaveText("@مهندس الأبراج ")
  await page.keyboard.type("check the plan with @Layla and @nobody")
  await page.keyboard.press("Escape")
  await expect.poll(colored).toEqual(["@مهندس الأبراج", "@Layla"])

  await page.keyboard.press("Enter")
  await expect.poll(() => prompts).toEqual(["@مهندس الأبراج check the plan with @Layla and @nobody"])
  await expect(page.locator('[data-component="user-message"] [data-highlight="agent"]')).toHaveText([
    "@مهندس الأبراج",
    "@Layla",
  ])
  await expect.poll(colored).toEqual([])
})

test("back goes from a side panel tab to the choices, and keeps the tab", async ({ page }) => {
  await openSession(page, workspace({ herdrWorkflow: () => ok(snapshot([cli])) }))

  const back = page.getByRole("button", { name: "Back to choices", exact: true })
  const choices = page.getByRole("tab", { name: "New tab", exact: true })
  const agents = page.getByRole("tab", { name: "Agents", exact: true })

  await header(page).click()
  await expect(agents).toHaveAttribute("aria-selected", "true")
  await back.click()
  await expect(choices).toHaveAttribute("aria-selected", "true")
  await expect(page.getByRole("tabpanel", { name: "New tab" }).getByRole("button", { name: /^Review/ })).toBeVisible()
  await expect(back).toHaveCount(0)

  // Going back again shows the same choices instead of adding another tab of them.
  await agents.click()
  await expect(agentsPane(page)).toBeVisible()
  await back.click()
  await expect(choices).toHaveCount(1)
  await expect(choices).toHaveAttribute("aria-selected", "true")
})

test("a Herdr coordinator on a location without the herdr flag has no Agents pane", async ({ page }) => {
  const flags = page.waitForResponse(/\/api\/experimental\/flag/)
  await openSession(page, workspace({ flags: { herdr: false }, herdrWorkflow: () => ok(snapshot([cli])) }))
  await flags

  // The app's own workflow strip shows the coordinator's snapshot, so the conversation is fully loaded.
  await expect(page.locator('[data-component="herdr-team"]')).toBeVisible()
  await expect(header(page)).toHaveCount(0)
})

test("a native worker shows message origins and takes permission answers and idempotent direct replies", async ({
  page,
}) => {
  const permission: PermissionRequest = {
    id: "per_herdr_read",
    sessionID: CHILD,
    action: "read",
    resources: ["notes.txt"],
    message: "Read notes.txt",
  }

  const messages: SessionMessageInfo[] = [
    {
      id: "msg_herdr_task",
      type: "synthetic",
      time: { created: 1 },
      text: "Task from the coordinator",
      metadata: { herdr: { from: "coordinator" } },
    },
    {
      id: "msg_herdr_user",
      type: "synthetic",
      time: { created: 2 },
      text: "Earlier intervention",
      metadata: { herdr: { from: "user", to: "implementer", origin: "user-reply" } },
    },
  ]

  const permissionReplies: unknown[] = []
  const replies: MockHerdrWorkerMessage[] = []

  await openSession(
    page,
    workspace({
      herdrWorkflow: () => ok(snapshot([native], [])),
      pageMessages: pageMessagesFrom({ [CHILD]: messages }),
      sessionPermissions: { [CHILD]: [permission] },
      blocked: true,
      onPermissionReply: (input) => permissionReplies.push(input),
      // The first delivery is refused, as a dropped connection would be; the retry is delivered.
      onHerdrWorkerMessage: (input) => {
        replies.push(input)

        return replies.length === 1 ? { error: "Temporary reply rejection" } : undefined
      },
    }),
  )

  await header(page).click()
  const pane = agentsPane(page)
  const row = pane.locator('[data-worker="implementer"]')

  await expect(row.getByText("Waiting for you", { exact: true })).toBeVisible()
  await row.getByRole("button", { name: /^Native worker/ }).click()

  await expect(row.locator('[data-origin="coordinator"]')).toContainText("Task from the coordinator")
  await expect(row.locator('[data-origin="user-reply"]')).toContainText("Earlier intervention")
  await expect(row.locator('[data-origin="user-reply"]')).toContainText("You")

  await row.getByRole("button", { name: "Allow once", exact: true }).click()
  await expect
    .poll(() => permissionReplies)
    .toEqual([{ sessionID: CHILD, permissionID: permission.id, body: { decision: "once" } }])

  await row.getByPlaceholder("Reply to Native worker…").fill("Use the staging database")
  await row.getByRole("button", { name: "Send", exact: true }).click()
  await expect(row.getByRole("alert")).toContainText("Temporary reply rejection")

  await row.getByRole("button", { name: "Retry", exact: true }).click()
  await expect(row.getByText("Sent", { exact: true })).toBeVisible()

  expect(replies).toHaveLength(2)
  expect(replies[0]).toEqual({
    sessionID: COORDINATOR,
    worker: "implementer",
    childSessionID: CHILD,
    messageID: expect.stringMatching(/^msg_[0-9a-zA-Z]+$/),
    text: "Use the staging database",
  })
  // The retry is the same submission: the backend can deliver it at most once.
  expect(replies[1]).toEqual(replies[0])
})

test("a subscription CLI worker shows its conversation and permission request instead of a terminal", async ({
  page,
}) => {
  const worker: HerdrWorkerStatus = {
    id: "implementer",
    name: "Codex worker",
    engine: "codex",
    interactive: true,
    status: "running",
    sessionID: CHILD,
  }

  const permission: PermissionRequest = {
    id: "per_herdr_cli",
    sessionID: CHILD,
    action: "herdr_cli",
    resources: ["codex: make deploy"],
    save: ["codex: make deploy"],
  }

  const task: SessionMessageInfo = {
    id: "msg_herdr_task",
    type: "synthetic",
    time: { created: 1 },
    text: "Deploy the site",
    metadata: { herdr: { from: "coordinator" } },
  }

  const permissionReplies: unknown[] = []

  await openSession(
    page,
    workspace({
      herdrWorkflow: () => ok(snapshot([worker], [])),
      pageMessages: pageMessagesFrom({ [CHILD]: [task] }),
      sessionPermissions: { [CHILD]: [permission] },
      blocked: true,
      onPermissionReply: (input) => permissionReplies.push(input),
    }),
  )

  // The coordinator's conversation asks too, so the user need not open the pane.
  await expect(page.getByText("A Herdr CLI worker asks to do this", { exact: true })).toBeVisible()
  await header(page).click()
  const row = agentsPane(page).locator('[data-worker="implementer"]')

  await expect(row.getByRole("button", { name: "Attach terminal" })).toHaveCount(0)
  await row.getByRole("button", { name: /^Codex worker/ }).click()

  await expect(row.locator('[data-origin="coordinator"]')).toContainText("Deploy the site")
  await expect(row.getByText("This worker's CLI asks to do this")).toBeVisible()
  await expect(row.getByText("codex: make deploy")).toBeVisible()
  await row.getByRole("button", { name: "Always allow", exact: true }).click()
  await expect
    .poll(() => permissionReplies)
    .toEqual([{ sessionID: CHILD, permissionID: permission.id, body: { decision: "always" } }])
})

test("a worker's permission and form lists that fail to load recover on a later poll", async ({ page }) => {
  const permission: PermissionRequest = {
    id: "per_herdr_recovered",
    sessionID: CHILD,
    action: "read",
    resources: ["notes.txt"],
    message: "Read notes.txt",
  }

  const form: FormInfo = {
    id: "frm_herdr_recovered",
    sessionID: CHILD,
    title: "Pending question",
    fields: [{ key: "region", type: "string", title: "Region", required: true }],
  }

  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const lists = { failing: true, permission: 0, form: 0 }
  const reads = { count: 0 }

  await page.clock.install({ time: new Date("2026-03-01T09:00:00Z") })

  await openSession(
    page,
    workspace({
      // Each answer names the worker after its read, so the test sees which poll the pane shows.
      herdrWorkflow: () => {
        reads.count += 1

        return ok(snapshot([{ ...native, name: `Native worker ${reads.count}` }, cli]))
      },
      sessionPermissions: { [CHILD]: [permission] },
      forms: [form],
      sessionRequestListFailures: (input) => {
        if (!lists.failing || input.sessionID !== CHILD) return false

        lists[input.list] += 1

        return true
      },
    }),
  )

  await expect(page.locator('[data-component="herdr-team"]')).toBeVisible()
  await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 1000))
  const row = agentsPane(page).locator('[data-worker="implementer"]')
  const opened = reads.count + 1
  await header(page).click()
  await expect(row.getByText(`Native worker ${opened}`, { exact: true })).toBeVisible()

  // While both lists fail, polling goes on and the worker cannot show what it waits on.
  await page.clock.runFor(3100)
  await expect(row.getByText(`Native worker ${opened + 1}`, { exact: true })).toBeVisible()
  await expect.poll(() => lists.permission).toBeGreaterThan(0)
  await expect.poll(() => lists.form).toBeGreaterThan(0)
  await expect(row.getByText("Idle", { exact: true })).toBeVisible()

  // The server recovers: later polls load both lists in the pane that stayed open. Two, because the first may still
  // join a failing request in flight.
  lists.failing = false

  for (const read of [opened + 2, opened + 3]) {
    await page.clock.runFor(3100)
    await expect(row.getByText(`Native worker ${read}`, { exact: true })).toBeVisible()
  }

  await expect(row.getByText("Waiting for you", { exact: true })).toBeVisible()
  await row.getByRole("button", { name: /^Native worker/ }).click()
  await expect(row.getByText("Read notes.txt", { exact: true })).toBeVisible()
  await expect(row.locator("form").filter({ hasText: "Pending question" })).toBeVisible()
  expect(errors).toEqual([])
})

test("worker forms send exactly the answers the backend's rules accept", async ({ page }) => {
  const forms: FormInfo[] = [
    {
      id: "frm_external",
      sessionID: CHILD,
      title: "External approval",
      fields: [
        { key: "approve", type: "external", title: "Authorize request", url: "https://example.com/authorize" },
        { key: "region", type: "string", hidden: true, default: "eu" },
        {
          key: "mode",
          type: "string",
          title: "Mode",
          default: "plain",
          options: [
            { value: "plain", label: "Plain" },
            { value: "detail", label: "Detailed" },
          ],
        },
        {
          key: "detail",
          type: "string",
          title: "Detail answer",
          default: "more",
          when: [
            { key: "region", op: "eq", value: "eu" },
            { key: "mode", op: "eq", value: "detail" },
          ],
        },
      ],
    },
    {
      id: "frm_hidden_list",
      sessionID: CHILD,
      title: "Hidden empty selection",
      fields: [
        {
          key: "selected",
          type: "multiselect",
          hidden: true,
          default: [],
          options: [
            { value: "manual", label: "Manual" },
            { value: "auto", label: "Auto" },
          ],
        },
        {
          key: "region",
          type: "string",
          title: "Region",
          required: true,
          when: [{ key: "selected", op: "neq", value: "manual" }],
        },
      ],
    },
    {
      id: "frm_inactive",
      sessionID: CHILD,
      title: "Inactive hidden defaults",
      fields: [
        {
          key: "selected",
          type: "multiselect",
          hidden: true,
          default: [],
          options: [{ value: "manual", label: "Manual" }],
        },
        {
          key: "region",
          type: "string",
          title: "Manual region",
          required: true,
          when: [{ key: "selected", op: "eq", value: "manual" }],
        },
        {
          key: "zone",
          type: "string",
          hidden: true,
          default: "z1",
          when: [{ key: "selected", op: "eq", value: "manual" }],
        },
        { key: "notify", type: "boolean", title: "Notify me" },
      ],
    },
    {
      id: "frm_custom",
      sessionID: CHILD,
      title: "Package managers",
      fields: [
        {
          key: "tools",
          type: "multiselect",
          title: "Choose two tools",
          required: true,
          minItems: 2,
          custom: true,
          options: [{ value: "npm", label: "npm" }],
        },
      ],
    },
    {
      id: "frm_preset",
      sessionID: CHILD,
      title: "Exact preset list",
      fields: [
        { key: "preset", type: "multiselect", required: true, options: [{ value: " qa ", label: "QA environment" }] },
      ],
    },
    {
      id: "frm_select",
      sessionID: CHILD,
      title: "Exact preset select",
      fields: [
        {
          key: "env",
          type: "string",
          title: "Environment",
          required: true,
          options: [
            { value: " qa ", label: "QA" },
            { value: "prod", label: "Production" },
          ],
        },
      ],
    },
    {
      id: "frm_empty_preset",
      sessionID: CHILD,
      title: "Empty preset",
      fields: [
        {
          key: "target",
          type: "string",
          title: "Target",
          options: [
            { value: "", label: "None" },
            { value: "prod", label: "Production" },
          ],
        },
        {
          key: "reason",
          type: "string",
          title: "Why none",
          required: true,
          when: [{ key: "target", op: "eq", value: "" }],
        },
      ],
    },
  ]

  const answered = new Map<string, unknown>()

  await openSession(
    page,
    workspace({
      herdrWorkflow: () => ok(snapshot([native], [])),
      forms: () => forms.filter((form) => !answered.has(form.id)),
      onFormReply: (input) => answered.set(input.formID, input.body),
    }),
  )

  await header(page).click()
  const row = agentsPane(page).locator('[data-worker="implementer"]')
  await row.getByRole("button", { name: /^Native worker/ }).click()

  const form = (title: string) => row.locator("form").filter({ hasText: title })
  const submit = (title: string) => form(title).getByRole("button", { name: "Submit", exact: true })

  // Drafts entered first, a selection and custom text not added yet, must survive every other form settling and the
  // list refreshes that follow.
  const select = form("Exact preset select")
  await select.getByRole("combobox").selectOption({ label: "QA" })
  await expect(submit("Exact preset select")).toBeEnabled()
  const custom = form("Package managers")
  const entry = custom.getByPlaceholder("Add another answer…")
  await entry.fill("  pnpm  ")

  // (a) The external step must be acknowledged; `detail` shows only while `mode` is detail and the hidden region is eu.
  const external = form("External approval")
  await expect(external.getByText("Authorize request")).toBeVisible()
  await expect(external.getByText("Detail answer")).toHaveCount(0)
  await expect(submit("External approval")).toBeDisabled()
  await external.getByRole("combobox").selectOption({ label: "Detailed" })
  await expect(external.getByText("Detail answer")).toBeVisible()
  await external.getByRole("combobox").selectOption({ label: "Plain" })
  await expect(external.getByText("Detail answer")).toHaveCount(0)
  await external.getByRole("checkbox", { name: "I've completed this step" }).check()
  await submit("External approval").click()
  await expect
    .poll(() => answered.get("frm_external"))
    .toEqual({ answer: { approve: true, region: "eu", mode: "plain" } })
  await expect(external).toHaveCount(0)

  // (b) The hidden empty list is an answer, so `region` (neq manual) is active and required.
  const hidden = form("Hidden empty selection")
  await expect(submit("Hidden empty selection")).toBeDisabled()
  await hidden.getByRole("textbox").fill("eu")
  await expect(submit("Hidden empty selection")).toBeEnabled()
  await submit("Hidden empty selection").click()
  await expect.poll(() => answered.get("frm_hidden_list")).toEqual({ answer: { selected: [], region: "eu" } })

  // The opposite condition leaves the required field and the inactive hidden default out.
  const inactive = form("Inactive hidden defaults")
  await expect(inactive.getByText("Manual region")).toHaveCount(0)
  await submit("Inactive hidden defaults").click()
  await expect.poll(() => answered.get("frm_inactive")).toEqual({ answer: { selected: [], notify: false } })

  // (c) A typed custom answer is kept until added, then trimmed, removable, and sent with the preset.
  const pnpm = custom.getByRole("checkbox", { name: "pnpm", exact: true })
  await expect(entry).toHaveValue("  pnpm  ")
  await custom.getByRole("checkbox", { name: "npm", exact: true }).check()
  // One tool is below the field's minItems, which the backend rejects.
  await expect(submit("Package managers")).toBeDisabled()
  await entry.press("Enter")
  await expect(entry).toHaveValue("")
  await expect(pnpm).toBeChecked()
  expect(answered.has("frm_custom")).toBe(false)
  // Unchecking a custom answer removes its row.
  await pnpm.click()
  await expect(pnpm).toHaveCount(0)
  await entry.fill("pnpm")
  await custom.getByRole("button", { name: "Add", exact: true }).click()
  await expect(pnpm).toBeChecked()
  await submit("Package managers").click()
  await expect.poll(() => answered.get("frm_custom")).toEqual({ answer: { tools: ["npm", "pnpm"] } })

  // (d) A preset value with spaces is selected, cleared and sent exactly, never as a trimmed custom row.
  const preset = form("Exact preset list")
  const qa = preset.getByRole("checkbox", { name: "QA environment", exact: true })
  await qa.check()
  await expect(preset.getByRole("checkbox")).toHaveCount(1)
  await expect(preset.getByRole("checkbox", { name: "qa", exact: true })).toHaveCount(0)
  await qa.uncheck()
  await expect(qa).not.toBeChecked()
  await expect(submit("Exact preset list")).toBeDisabled()
  await qa.check()
  await submit("Exact preset list").click()
  await expect.poll(() => answered.get("frm_preset")).toEqual({ answer: { preset: [" qa "] } })

  // The selection made before the other forms settled is still there, exact.
  await expect(select.getByRole("combobox").locator("option:checked")).toHaveText("QA")
  await submit("Exact preset select").click()
  await expect.poll(() => answered.get("frm_select")).toEqual({ answer: { env: " qa " } })

  // An explicitly picked empty preset is an answer: it is sent and activates the field conditioned on it.
  const empty = form("Empty preset")
  await expect(empty.getByText("Why none")).toHaveCount(0)
  await empty.getByRole("combobox").selectOption({ label: "None" })
  await expect(empty.getByText("Why none")).toBeVisible()
  await expect(submit("Empty preset")).toBeDisabled()
  await empty.getByRole("textbox").fill("testing")
  await submit("Empty preset").click()
  await expect.poll(() => answered.get("frm_empty_preset")).toEqual({ answer: { target: "", reason: "testing" } })
})

test("Attach opens a worker terminal only from a verified, current and live snapshot", async ({ page }) => {
  // Every workflow answer, background polls included, can be held until the test releases it.
  const workflow = { holding: false, fail: false, terminals: [liveTerminal] }
  const pending: PromiseWithResolvers<void>[] = []

  const release = () => {
    workflow.holding = false
    pending.splice(0).forEach((gate) => gate.resolve())
  }

  try {
    const opened = await openSession(
      page,
      workspace({
        herdrWorkflow: async () => {
          if (workflow.holding) {
            const gate = Promise.withResolvers<void>()
            pending.push(gate)
            await gate.promise
          }

          if (workflow.fail) return { status: 503, body: { message: "Workflow unavailable" } }

          return ok(snapshot([cli], workflow.terminals))
        },
      }),
    )

    const created = () => opened.persistentPty.created.map((info) => info.args)
    await header(page).click()
    const attach = agentsPane(page).locator('[data-worker="claude"]').getByRole("button", { name: "Attach terminal" })
    await expect(attach).toBeEnabled()

    // A failed verification never attaches the cached terminal.
    workflow.fail = true
    await attach.click()
    await expect(
      page.getByText("Couldn't confirm the worker's current terminal. Try again.", { exact: true }),
    ).toBeVisible()
    expect(created()).toEqual([])
    workflow.fail = false

    // The click's snapshot keeps the worker, its terminal name, epoch and activation, but no longer lists the
    // terminal as live.
    await expect(attach).toBeEnabled()
    workflow.holding = true
    await attach.click()
    await expect(attach).toBeDisabled()
    workflow.terminals = []
    release()
    await expect(
      page.getByText("This worker's terminal changed. Try again with the current one.", { exact: true }),
    ).toBeVisible()
    expect(created()).toEqual([])

    // A click whose verification answers after the user left and came back opens nothing.
    workflow.terminals = [liveTerminal]
    await expect(attach).toBeEnabled()
    workflow.holding = true
    await attach.click()
    await expect.poll(() => pending.length).toBeGreaterThan(0)
    await conversationTab(page, PLAIN).click()
    await expect(header(page)).toHaveCount(0)
    await conversationTab(page, COORDINATOR).click()
    await expect(header(page)).toBeVisible()
    release()

    // A fresh click on the restored live terminal opens exactly one `hc attach`.
    await expect(attach).toBeEnabled()
    await attach.click()
    await expect.poll(created).toEqual([["attach", TERMINAL]])
  } finally {
    release()
  }
})

test("polling waits for slow answers, and a closed Agents tab never holds back the reopened one", async ({ page }) => {
  // The app's own workflow strip loads once; every request after it is held until the test releases it.
  const reads = Array.from({ length: 7 }, () => ({
    arrived: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  }))

  const state = { pane: false, count: 0 }

  const read = (index: number) => {
    const found = reads[index - 1]

    if (!found) throw new Error(`No held workflow read ${index}`)

    return found
  }

  const named = (index: number) => snapshot([{ ...cli, name: `Snapshot ${index}` }])

  await page.clock.install({ time: new Date("2026-03-01T09:00:00Z") })

  try {
    await openSession(
      page,
      workspace({
        herdrWorkflow: async () => {
          if (!state.pane) return ok(snapshot([cli]))

          state.count += 1
          const index = state.count

          // Reads after the held ones answer at once.
          if (index > reads.length) return ok(named(index))

          read(index).arrived.resolve()
          await read(index).release.promise

          return ok(named(index))
        },
      }),
    )

    await expect(page.locator('[data-component="herdr-team"]')).toBeVisible()
    await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 1000))
    state.pane = true
    await header(page).click()
    const pane = agentsPane(page)

    // Each answer is held past two poll intervals; no poll replaces it, and each lands in order.
    for (const index of [1, 2]) {
      await read(index).arrived.promise
      await page.clock.runFor(6300)
      expect(state.count).toBe(index)
      read(index).release.resolve()
      await expect(pane.getByText(`Snapshot ${index}`, { exact: true })).toBeVisible()
      await page.clock.runFor(3100)
    }

    // Close only the Agents tab while the third poll waits: the closed pane stops polling and the strip takes over.
    await read(3).arrived.promise
    const tab = page.getByRole("tab", { name: "Agents", exact: true })
    await tab.hover()
    await tab.locator("..").getByRole("button", { name: "Close tab" }).click()
    await expect(pane).toHaveCount(0)
    await page.clock.runFor(3100)
    await read(4).arrived.promise
    await page.clock.runFor(6400)
    expect(state.count).toBe(4)

    // The reopened pane loads and keeps polling while both earlier requests are still unanswered.
    await header(page).click()
    await read(5).arrived.promise
    read(5).release.resolve()
    await expect(pane.getByText("Snapshot 5", { exact: true })).toBeVisible()
    await page.clock.runFor(3100)
    await read(6).arrived.promise
    read(6).release.resolve()
    await expect(pane.getByText("Snapshot 6", { exact: true })).toBeVisible()

    // The closed pane's answer arrives last and changes nothing.
    read(3).release.resolve()
    await page.clock.runFor(100)
    await expect(pane.getByText("Snapshot 6", { exact: true })).toBeVisible()
    await expect(pane.getByText("Snapshot 3", { exact: true })).toHaveCount(0)
  } finally {
    reads.forEach((read) => read.release.resolve())
  }
})

test("shows where a Herdr coordinator sent the user's message, and the worker's answer", async ({ page }) => {
  await setupTimeline(page, {
    settings: { timelineDetail: timelinePresets[2].value },
    locale: "ar",
    sessionMessages: [
      { id: "msg_relay_user", type: "user", text: "راجع الملف", time: { created: 1 } },
      {
        id: "msg_relay_sent",
        type: "synthetic",
        text: '<herdr-relay to="architect">\nReview the file\n</herdr-relay>',
        description: "Review the file",
        metadata: {
          source: "herdr-relay",
          state: "completed",
          agent: "architect",
          name: "Architect",
          childID: "ses_worker",
          translated: true,
        },
        time: { created: 2 },
      },
      {
        id: "msg_herdr_answer_report_0",
        type: "assistant",
        agent: "architect",
        model: { providerID: "claude", id: "default" },
        content: [{ type: "text", id: "text", text: "The file is **fine**." }],
        time: { created: 3, completed: 4 },
      },
      {
        id: "msg_relay_failed",
        type: "synthetic",
        text: '<herdr-relay state="error">Off</herdr-relay>',
        description: "The user turned off the worker critic.",
        metadata: { source: "herdr-relay", state: "error", agent: "critic", name: "critic" },
        time: { created: 5 },
      },
    ],
  })
  const notices = page.locator('[data-slot="session-timeline-notice"]')
  await expect(notices).toHaveText([
    /أُرسلت إلى .*Architect.* · Review the file/,
    /لم تُرسل · The user turned off the worker critic\./,
  ])
  await expect(page.getByText("The file is fine.")).toBeVisible()
})
