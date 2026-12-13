import { app } from "electron"
import { herdrRelease, isHerdrRelease } from "../shared/herdr-release"
import { resolveIdentity, type Channel } from "./identity"

const raw = import.meta.env.OPENCODE_CHANNEL

export const CHANNEL: Channel = raw === "local" || raw === "dev" || raw === "beta" || raw === "prod" ? raw : "dev"

export const VERSION = app.isPackaged ? app.getVersion() : (process.env.OPENCODE_VERSION ?? app.getVersion())

export const HERDR_DEVELOPMENT = !app.isPackaged && process.env.OPENCODE_HERDR_DEVELOPMENT === "1"

export const HERDR_PROFILE =
  HERDR_DEVELOPMENT ||
  import.meta.env.OPENCODE_HERDR_RELEASE === "true" ||
  (app.isPackaged && isHerdrRelease(VERSION))

const identity = resolveIdentity(CHANNEL, app.isPackaged)

export const APP_NAME = HERDR_DEVELOPMENT ? "OCH Dev" : HERDR_PROFILE ? herdrRelease.appName : identity.appName

export const APP_ID = HERDR_PROFILE ? herdrRelease.appID : identity.appID

export const APP_USER_MODEL_ID = HERDR_PROFILE ? herdrRelease.appID : identity.appUserModelID
