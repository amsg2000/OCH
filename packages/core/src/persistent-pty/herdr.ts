export * as HerdrDaemon from "./herdr.js"

import { AppProcess } from "@opencode/util/process"
import { Global } from "@opencode/util/global"
import { Effect, Semaphore } from "effect"
import { ChildProcess } from "effect/process"
import { createHash } from "node:crypto"
import { lstat, mkdir } from "node:fs/promises"
import path from "node:path"
import { which } from "../util/which.js"

export const terminal = (command: string | undefined, env: Readonly<Record<string, string>>) =>
  command === "hc" && env.HC_SESSION === "opencode-herdr"

export function make(profile: string, global: Global.Interface, processes: AppProcess.Interface) {
  const uid = process.getuid?.()
  if (uid === undefined) return

  // Keep the Unix socket short and stable across a service handoff. The profile hash keeps
  // the managed core separate from both other profiles and the user's existing Herdr core.
  const hash = createHash("sha256").update(profile).digest("hex").slice(0, 20)
  const root = path.join("/tmp", `opencode-hc-${uid}-${hash}`)
  const env = {
    HC_SESSION: "opencode-managed-herdr",
    HC_SOCKET: path.join(root, "core.sock"),
    XDG_STATE_HOME: path.join(profile, "herdr"),
  }
  const lock = Semaphore.makeUnsafe(1)
  const binary = () => which("hc", undefined, path.join(global.home, ".local", "bin"))
  const privateDirectory = Effect.tryPromise(async () => {
    const info = await lstat(root)
    if (info.isDirectory() && info.uid === uid && (info.mode & 0o077) === 0) return
    throw new Error("The managed Herdr socket directory is not private")
  })
  const run = (bin: string, action: "start" | "stop") =>
    processes
      .run(ChildProcess.make(bin, ["server", action, "--json"], { env, extendEnv: true, stdin: "ignore" }), {
        timeout: action === "start" ? "8 seconds" : "3 seconds",
        maxOutputBytes: 8192,
        maxErrorBytes: 4096,
      })
      .pipe(Effect.flatMap(AppProcess.requireSuccess))

  return {
    start: lock.withPermit(
      Effect.gen(function* () {
        const bin = binary()
        if (!bin) return yield* Effect.fail(new Error("Install herdr-core (hc) to open a Herdr terminal"))
        yield* Effect.tryPromise(() => mkdir(root, { mode: 0o700, recursive: true }))
        yield* privateDirectory
        yield* run(bin, "start")
        return { ...env, PATH: [path.dirname(bin), process.env.PATH].filter(Boolean).join(path.delimiter) }
      }),
    ),
    stop: lock.withPermit(
      Effect.gen(function* () {
        // Looking up server status can start the core. A socket check keeps shutdown lazy.
        const socket = yield* Effect.promise(() => lstat(env.HC_SOCKET).catch(() => undefined))
        if (!socket?.isSocket()) return
        yield* privateDirectory
        const bin = binary()
        if (!bin) return yield* Effect.fail(new Error("Could not find hc to stop the managed Herdr core"))
        yield* run(bin, "stop")
      }),
    ),
  }
}
