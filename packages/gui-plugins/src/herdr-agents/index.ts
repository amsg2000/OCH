import { builtinCatalog } from "@opencode/plugin/gui/builtin"
import { Plugin } from "@opencode/plugin/gui"
import en from "./i18n/en"

/** Published as `herdr-agents.toggle`. */
export const herdrAgentsToggleCommand = { id: "toggle" }

export default Plugin.define({ i18n: builtinCatalog({ en, ar: () => import("./i18n/ar") }) })
