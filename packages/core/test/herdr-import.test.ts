import { describe, expect, test } from "bun:test"
import { HerdrImport } from "@opencode/core/herdr/import"
import { HerdrWorkflowEngine } from "@opencode/core/herdr/workflow"
import { HerdrWorkflow } from "@opencode/schema/herdr-workflow"
import { Schema } from "effect"

const plan = `# Plan
- Status: Approved

## 1 Phase

##### 1.1.1.1 First package
- Status: done
- Retries: 2
- Depends on: -
- Model: sonnet
- Objective: Do the first thing
- Steps: 1. Edit \`a.ts\`
  2. Run it:
     \`\`\`md
     ##### 9.9.9.9 Not a package
     - Objective: inside a fence
     \`\`\`
- Tools: bun
- Files: src/{a,b}.ts, \`src/c.ts\`
- Acceptance: It works
- Acceptance command: \`bun test && bun run check\`
- Constraints: None
- Notes: kept

##### 1.1.1.2 Second package
- Status: review
- Depends on: 1.1.1.1, 7.7.7.7
- Objective: Do the second thing

## 2 Later
Free text.
`
const file = (path: string, text: string) => ({ path, text, modified: 1_700_000_000_000 })

describe("HerdrImport", () => {
  test("reads the agent-system plan format", () => {
    const parsed = HerdrImport.parsePlan(plan)
    const [first, second] = parsed.packages

    expect(parsed.packages.map((pkg) => String(pkg.id))).toEqual(["1.1.1.1", "1.1.1.2"])
    expect(first).toMatchObject({
      title: "First package",
      status: "done",
      retries: 2,
      files: ["src/{a,b}.ts", "src/c.ts"],
      acceptanceCommand: "bun test && bun run check",
      notes: "kept\nModel: sonnet",
    })
    expect(first.steps).toContain("##### 9.9.9.9 Not a package")
    // Work that was under way starts over, and a dependency outside the plan is only mentioned.
    expect(second).toMatchObject({ status: "todo", dependsOn: ["1.1.1.1"] })
    expect(second.notes).toContain("7.7.7.7")
    expect(parsed.overview).toContain("Free text.")
    expect(parsed.overview).not.toContain("First package")
  })

  test("stores a draft with old reports that carry no OpenCode verdict or approval", () => {
    const built = HerdrImport.buildState(
      {
        plan: file("agent/Plan.md", plan),
        parsed: HerdrImport.parsePlan(plan),
        reports: [
          file("agent/reports/1.1.1.1.md", "VERDICT: PASS"),
          file("agent/reports/1.1.1.md", "x".repeat(20_000)),
        ],
      },
      1_800_000_000_000,
    )
    if (!built.ok) throw new Error(built.error)
    const state = Schema.decodeUnknownSync(HerdrWorkflow.State)(JSON.parse(JSON.stringify(built.state)))

    expect(state.approved).toBeUndefined()
    expect(state.agreements).toEqual([])
    expect(state.history).toHaveLength(1)
    expect(state.history?.[0]).toMatchObject({ packageID: "1.1.1.1", imported: "agent/reports/1.1.1.1.md" })
    expect(state.history?.[0].verdict).toBeUndefined()
    expect(state.notes?.map((note) => note.title)).toEqual([
      "Plan overview (agent/Plan.md)",
      "Report (agent/reports/1.1.1.md) 1/2",
      "Report (agent/reports/1.1.1.md) 2/2",
    ])
    expect(HerdrWorkflowEngine.renderPlanMarkdown(state)).toContain("- Status: Draft\n- Imported from: `agent/Plan.md`")
    expect(HerdrWorkflowEngine.renderReportsMarkdown(state)).toContain("OpenCode did not run or check this work")

    // Editing the plan later keeps its origin.
    const edited = HerdrWorkflowEngine.submitPlan(state, state.packages.slice(0, 1))
    expect(edited.ok && edited.state.imported).toEqual({ plan: "agent/Plan.md", at: 1_800_000_000_000 })
  })
})
