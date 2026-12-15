import { expect, test } from "bun:test"
import { Herdr } from "@opencode/schema/herdr"

import { addExportedUserDirs, rememberUserDirs } from "./user-dirs"

const profile = { XDG_DATA_HOME: "/app/data", XDG_CONFIG_HOME: "/app/config" }

test("remembers only the folders the user set", () => {
  expect(JSON.parse(rememberUserDirs({ PATH: "/bin", XDG_DATA_HOME: "/user/data", XDG_CACHE_HOME: "" }))).toEqual({
    XDG_DATA_HOME: "/user/data",
  })
})

test("keeps the user's folders when the app starts from its own worker's terminal", () => {
  const remembered = JSON.stringify({ XDG_DATA_HOME: "/user/data" })

  expect(rememberUserDirs({ ...profile, [Herdr.userDirsEnv]: remembered })).toBe(remembered)
})

test("takes folders from the login shell, except the profile's own", () => {
  const env = { ...profile, [Herdr.userDirsEnv]: "{}" }

  expect(JSON.parse(addExportedUserDirs(env, { ...profile, XDG_CONFIG_HOME: "/user/config" }))).toEqual({
    XDG_CONFIG_HOME: "/user/config",
  })
})
