import type { ModelListOutput, ProviderListOutput } from "@opencode/client/promise"
import { expect, test } from "bun:test"
import { normalizeProviderList } from "@/runtime/server/global-sync/utils"
import { createImportModelSelection } from "./import-model"

const provider = (id: string): ProviderListOutput["data"][number] => ({
  id,
  name: id,
  activation: "auto",
  package: "@ai-sdk/openai",
})

const model = (providerID: string, id: string, input: number): ModelListOutput["data"][number] => ({
  id,
  modelID: id,
  providerID,
  name: id,
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: [{ id: "high" }],
  time: { released: 0 },
  cost: [{ input, output: input, cache: { read: 0, write: 0 } }],
  status: "active",
  enabled: true,
  limit: { context: 128_000, output: 8_192 },
})

const catalog = normalizeProviderList(
  [provider("opencode"), provider("anthropic"), provider("lmstudio")],
  [model("opencode", "free", 0), model("anthropic", "paid", 3), model("lmstudio", "local", 0)],
)

const listed = [...catalog.all.values()].flatMap((item) =>
  Object.values(item.models).map((entry) => ({ ...entry, provider: item, latest: false })),
)

const models: Parameters<typeof createImportModelSelection>[0] = {
  ready: Object.assign(() => true, { promise: undefined }),
  listed: () => listed,
  favorite: {
    list: () => [
      { providerID: "opencode", modelID: "free" },
      { providerID: "anthropic", modelID: "paid" },
    ],
    toggle() {},
  },
  setVisibility() {},
}

test("offers connected models without the free ones that were already asked", () => {
  const selection = createImportModelSelection(models, { picked() {}, connected() {} })

  expect(selection.list().map((item) => item.id)).toEqual(["paid", "local"])
  expect(selection.favorite.list().map((item) => item.id)).toEqual(["paid"])
})

test("one pick with a variant starts one import", async () => {
  const picked: unknown[] = []
  const selection = createImportModelSelection(models, { picked: (choice) => picked.push(choice), connected() {} })

  selection.set({ providerID: "anthropic", modelID: "paid" }, { recent: true })
  selection.variant.set("high")
  await Promise.resolve()

  expect(picked).toEqual([{ providerID: "anthropic", id: "paid", variant: "high" }])
})

test("a model applied by a new connection starts no import", async () => {
  const picked: unknown[] = []
  let connected = 0

  const selection = createImportModelSelection(models, {
    picked: (choice) => picked.push(choice),
    connected: () => connected++,
  })

  selection.set({ providerID: "anthropic", modelID: "paid" })
  selection.variant.set("high")
  await Promise.resolve()

  expect(picked).toEqual([])
  expect(connected).toBe(1)
})
