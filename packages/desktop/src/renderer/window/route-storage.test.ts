import { describe, expect, test } from "bun:test"
import { acceptedLastActiveUrl, getLastActiveUrl, setLastActiveUrl } from "./route-storage"

describe("desktop last active route", () => {
  test("restores current desktop routes and falls back for invalid saved routes", () => {
    expect(acceptedLastActiveUrl("/")).toBe("/")
    expect(acceptedLastActiveUrl("/settings?server=local&tab=models")).toBe("/settings?server=local&tab=models")
    expect(acceptedLastActiveUrl("/new-session?directory=C%3A%5Cwork#draft")).toBe(
      "/new-session?directory=C%3A%5Cwork#draft",
    )
    expect(acceptedLastActiveUrl("/server/wsl%3ADebian/session/abc?view=review#file")).toBe(
      "/server/wsl%3ADebian/session/abc?view=review#file",
    )
    expect(acceptedLastActiveUrl("/project/bG9jYWw/proj_1?view=files#notes")).toBe(
      "/project/bG9jYWw/proj_1?view=files#notes",
    )
    expect(acceptedLastActiveUrl("/project/bG9jYWw/global?directory=%2Ftmp%2FA%2B%25%20#notes")).toBe(
      "/project/bG9jYWw/global?directory=%2Ftmp%2FA%2B%25%20#notes",
    )
    expect(acceptedLastActiveUrl(undefined)).toBe("/")
    expect(acceptedLastActiveUrl("/settings/extra")).toBe("/")
    expect(acceptedLastActiveUrl("/new-session/extra")).toBe("/")
    expect(acceptedLastActiveUrl("/server/sidecar/session/abc/extra")).toBe("/")
    expect(acceptedLastActiveUrl("/project/bG9jYWw")).toBe("/")
    expect(acceptedLastActiveUrl("/project/bG9jYWw/proj_1/extra")).toBe("/")
    expect(acceptedLastActiveUrl("/project//bG9jYWw/global")).toBe("/")
  })

  // Bun has no `localStorage`, so both calls take the real missing-storage path.
  test("starts at Home when the window has no storage", () => {
    expect(() => setLastActiveUrl("main", "/settings")).not.toThrow()
    expect(getLastActiveUrl("main")).toBe("/")
  })
})
