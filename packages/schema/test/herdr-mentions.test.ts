import { describe, expect, test } from "bun:test"
import { Herdr } from "../src/herdr.js"

const team: Herdr.Profile = {
  workers: [
    { id: "implementer", name: "Implementer (Opus)", engine: "claude" },
    { id: "worker-2", name: "Implementer (Sonnet)", engine: "claude" },
    { id: "analyst", name: "Critic", engine: "claude" },
    { id: "critic", name: "Analyst", engine: "codex" },
    { id: "worker-3", name: "مهندس  الأبراج", engine: "antigravity", disabled: true },
    { id: "architect", engine: "opencode" },
  ],
}

const found = (text: string) =>
  Herdr.mentions(team, text).map((item) => [
    text.slice(item.start, item.end),
    item.coordinator ? "coordinator" : item.workers.map((worker) => worker.id).join(","),
  ])

describe("mentions", () => {
  test.each([
    ["@Implementer (Sonnet) fix it", "@Implementer (Sonnet)", "worker-2"],
    ["@implementer-(sonnet) fix it", "@implementer-(sonnet)", "worker-2"],
    ["@implementer fix it", "@implementer", "implementer"],
    // A name wins over the ID of another worker.
    ["@Critic look", "@Critic", "analyst"],
    ["@analyst look", "@analyst", "critic"],
    ["@Architect look", "@Architect", "architect"],
    ["يا @مهندس الأبراج، راجع", "@مهندس الأبراج", "worker-3"],
    ["@all report", "@all", "implementer,worker-2,analyst,critic,architect"],
    ["@المنسق ما الخطة؟", "@المنسق", "coordinator"],
  ])("%s", (text, name, target) => {
    expect(found(text)).toEqual([[name, target]])
  })

  test("leaves other uses of @ alone", () => {
    expect(found("mail me@critic.dev, @critics, @critic/pkg, @critic.ts and `@critic`")).toEqual([])
  })
})

test("mentionName writes a name that reaches the worker", () => {
  const twins: Herdr.Profile = {
    workers: [
      { id: "one", name: "Twin", engine: "claude" },
      { id: "two", name: "Twin", engine: "codex" },
      { id: "three", name: "All", engine: "codex" },
    ],
  }

  expect(team.workers.map((worker) => Herdr.mentionName(team, worker))).toEqual([
    "Implementer (Opus)",
    "Implementer (Sonnet)",
    "Critic",
    "Analyst",
    "مهندس الأبراج",
    "architect",
  ])

  expect(twins.workers.map((worker) => Herdr.mentionName(twins, worker))).toEqual(["Twin", "two", "three"])
})
