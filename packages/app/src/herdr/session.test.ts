import { describe, expect, test } from "bun:test"
import type { Herdr } from "@opencode/schema/herdr"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { herdrLiveSettings } from "./session"

describe("herdrLiveSettings", () => {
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

    const off = herdrLiveSettings(member, saved)
    expect(off).toEqual({
      ...member,
      settings: {
        translator: undefined,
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
    expect(off && herdrLiveSettings(off, saved)).toBeUndefined()

    const on = off && herdrLiveSettings(off, { programming: { workers: [{ id: "implementer", engine: "codex" }] } })
    expect(on?.settings.programming?.workers.map((worker) => !!worker.disabled)).toEqual([false, false])
  })

  test("renames a running team's workers as Settings names them", () => {
    const member: Herdr.Membership = {
      mode: "programming",
      settings: {
        programming: { workers: [{ id: "implementer", name: "Claude", engine: "claude", model: undefined }] },
      },
    }

    const saved: Herdr.Settings = {
      programming: { workers: [{ id: "implementer", name: "Layla", engine: "claude", cliModel: "opus" }] },
    }

    const renamed = herdrLiveSettings(member, saved)
    const [worker] = renamed?.settings.programming?.workers ?? []
    expect(worker?.name).toBe("Layla")
    expect(worker?.cliModel).toBeUndefined()
    expect(renamed && herdrLiveSettings(renamed, saved)).toBeUndefined()
    // A name cleared in Settings, or a team Settings never saved, says nothing about what to call the worker.
    expect(herdrLiveSettings(member, undefined)).toBeUndefined()
  })

  test("sends a running team's messages where Settings sends them now", () => {
    const workers: Herdr.Persona[] = [
      { id: "implementer", engine: "codex" },
      { id: "reviewer", engine: "claude" },
    ]

    const translator = { providerID: Provider.ID.make("anthropic"), id: Model.ID.make("claude") }
    const saved: Herdr.Settings = { translator, programming: { workers, lead: "reviewer" } }
    const member: Herdr.Membership = { mode: "programming", settings: { programming: { workers } } }
    const chosen = herdrLiveSettings(member, saved)

    expect(chosen?.settings).toEqual({ translator, programming: { workers, lead: "reviewer" } })
    expect(chosen && herdrLiveSettings(chosen, saved)).toBeUndefined()

    const off = chosen && herdrLiveSettings(chosen, { programming: { workers, relay: false } })
    expect(off?.settings.programming?.relay).toBe(false)
    expect(off?.settings.translator).toBeUndefined()
  })

  test("follows a custom team by its ID and leaves a team Settings no longer has as it was", () => {
    const member: Herdr.Membership = {
      mode: "persona-a",
      settings: { personas: [{ id: "persona-a", workers: [{ id: "analyst", engine: "codex" }] }] },
    }

    expect(
      herdrLiveSettings(member, {
        personas: [{ id: "persona-a", workers: [{ id: "analyst", engine: "codex", disabled: true }] }],
      })?.settings.personas,
    ).toEqual([{ id: "persona-a", workers: [{ id: "analyst", engine: "codex", disabled: true }] }])
    expect(herdrLiveSettings(member, { personas: [] })).toBeUndefined()
  })
})
