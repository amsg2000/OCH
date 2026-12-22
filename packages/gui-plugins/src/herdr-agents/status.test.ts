import { describe, expect, test } from "bun:test"
import type { HerdrWorkerStatus } from "@opencode/client/promise"
import { agentName, agentStatus } from "./status"

const worker = (status: string): HerdrWorkerStatus => ({
  id: "critic",
  engine: "claude",
  interactive: true,
  status,
})

describe("agent status", () => {
  test.each([
    // What the server reports for a worker with a session.
    ["running", "working"],
    ["done", "done"],
    ["stopped", "stopped"],
    ["idle", "idle"],
    ["not_started", "idle"],
    ["one-shot", "idle"],
    // hc's own words for a worker in a terminal.
    ["working", "working"],
    ["blocked", "waiting"],
    ["error", "stopped"],
    ["exited", "stopped"],
  ] as const)("%s shows as %s", (status, shown) => {
    expect(agentStatus(worker(status), false)).toBe(shown)
  })

  test("a request for the user shows over the work it stopped", () => {
    expect(agentStatus(worker("running"), true)).toBe("waiting")
  })

  test("a worker without a name shows its id as one", () => {
    expect(agentName({ id: "critic" })).toBe("Critic")
    expect(agentName({ id: "critic", name: " Reviewer " })).toBe("Reviewer")
  })
})
