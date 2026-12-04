import { Herdr } from "@opencode/schema/herdr"

export const herdrRelease = {
  channel: "herdr-rc",
  appID: "ai.opencode.desktop.herdr-rc",
  appName: "OpenCode Herdr RC",
} as const

export const isHerdrRelease = Herdr.isRelease
