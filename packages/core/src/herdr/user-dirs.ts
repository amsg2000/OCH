export * as HerdrUserDirs from "./user-dirs.js"

import { Herdr } from "@opencode/schema/herdr"
import { Option, Schema } from "effect"

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)))

/**
 * The user's own XDG folders, undefined where unset. Desktop keeps its data in a private profile and the managed core
 * has its own state folder; a CLI must see neither, or it stores its updates and settings inside OpenCode's folders.
 */
export const read = (): Record<string, string | undefined> => {
  const own = Option.getOrElse(decode(process.env[Herdr.userDirsEnv]), () => process.env)
  return Object.fromEntries(Herdr.profileDirs.map((name) => [name, own[name]]))
}
