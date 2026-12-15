import { Herdr } from "@opencode/schema/herdr"

type Env = Readonly<Record<string, string | undefined>>

/**
 * The user's own XDG folders as JSON, read before the profile replaces them. An app started from one of its own
 * workers' terminals already carries them.
 */
export function rememberUserDirs(env: Env) {
  return env[Herdr.userDirsEnv] ?? JSON.stringify(pick(env))
}

/**
 * Adds the folders a login script exports, which an app started from Finder does not have. The login shell inherits the
 * profile's values, so only a different one comes from the user.
 */
export function addExportedUserDirs(env: Env, shellEnv: Env) {
  const exported = Object.entries(pick(shellEnv)).filter(([name, value]) => value !== env[name])

  return JSON.stringify({ ...JSON.parse(rememberUserDirs(env)), ...Object.fromEntries(exported) })
}

function pick(env: Env) {
  return Object.fromEntries(Herdr.profileDirs.flatMap((name) => (env[name] ? [[name, env[name]]] : [])))
}
