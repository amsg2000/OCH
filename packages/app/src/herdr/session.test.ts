import { describe, expect, test } from "bun:test"
import type { Herdr } from "@opencode/schema/herdr"
import { herdrWorkerStates } from "./session"

describe("herdrWorkerStates", () => {
  test("turns workers of a running team off and on as Settings has them, keeping the rest of the team", () => {
    const member: Herdr.Membership = {
      mode: "programming",
      activation: "00000000-0000-4000-8000-000000000000",
      settings: {
        programming: {
          rules: "Rules the session started with",
          workers: [
            { id: "implementer", engine: "codex" },
            { id: "reviewer", engine: "claude" },
          ],
        },
      },
      planning: { profile: { workers: [{ id: "critic", engine: "codex" }] } },
    }

    const saved: Herdr.Settings = {
      programming: {
        rules: "Rules changed later",
        workers: [
          { id: "implementer", engine: "codex", disabled: true },
          { id: "reviewer", engine: "claude" },
        ],
      },
      planning: { workers: [{ id: "critic", engine: "codex", disabled: true }] },
    }

    const off = herdrWorkerStates(member, saved)
    expect(off).toEqual({
      ...member,
      settings: {
        programming: {
          rules: "Rules the session started with",
          workers: [
            { id: "implementer", engine: "codex", disabled: true },
            { id: "reviewer", engine: "claude" },
          ],
        },
      },
      planning: { profile: { workers: [{ id: "critic", engine: "codex", disabled: true }] } },
    })
    expect(off && herdrWorkerStates(off, saved)).toBeUndefined()

    const on = off && herdrWorkerStates(off, { programming: { workers: [{ id: "implementer", engine: "codex" }] } })
    expect(on?.settings.programming?.workers.map((worker) => !!worker.disabled)).toEqual([false, false])
  })

  test("follows a custom team by its ID and leaves a team Settings no longer has as it was", () => {
    const member: Herdr.Membership = {
      mode: "persona-a",
      settings: { personas: [{ id: "persona-a", workers: [{ id: "analyst", engine: "codex" }] }] },
    }

    expect(
      herdrWorkerStates(member, {
        personas: [{ id: "persona-a", workers: [{ id: "analyst", engine: "codex", disabled: true }] }],
      })?.settings.personas,
    ).toEqual([{ id: "persona-a", workers: [{ id: "analyst", engine: "codex", disabled: true }] }])
    expect(herdrWorkerStates(member, { personas: [] })).toBeUndefined()
  })
})
