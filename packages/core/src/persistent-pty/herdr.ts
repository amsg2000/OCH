export * as HerdrDaemon from "./herdr.js"

import { AppProcess } from "@opencode/util/process"
import { Global } from "@opencode/util/global"
import { Effect, Option, Schema, Semaphore } from "effect"
import { ChildProcess } from "effect/process"
import { createHash } from "node:crypto"
import { lstat, mkdir } from "node:fs/promises"
import path from "node:path"
import { which } from "../util/which.js"

export const terminal = (command: string | undefined, env: Readonly<Record<string, string>>) =>
  command === "hc" && env.HC_SESSION === "opencode-herdr"

export const profilePath = (global: Global.Interface) => path.join(global.state, "pty")

const decodeList = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      terminals: Schema.Array(
        Schema.Struct({
          address: Schema.String,
          name: Schema.optionalKey(Schema.NullOr(Schema.String)),
          state: Schema.String,
          agent: Schema.optionalKey(Schema.NullOr(Schema.String)),
          status: Schema.optionalKey(
            Schema.NullOr(Schema.Union([Schema.String, Schema.Struct({ state: Schema.String })])),
          ),
        }),
      ),
    }),
  ),
)

export type LiveTerminal = {
  readonly address: string
  readonly name: string
  readonly state: string
  readonly status?: string
}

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
  // The desktop app ships hc beside the service. A separately installed copy serves every other build.
  const binary = () =>
    which("hc", { PATH: path.dirname(process.execPath) }) ??
    which("hc", undefined, path.join(global.home, ".local", "bin"))
  const privateDirectory = Effect.tryPromise(async () => {
    const info = await lstat(root)
    if (info.isDirectory() && info.uid === uid && (info.mode & 0o077) === 0) return
    throw new Error("The managed Herdr socket directory is not private")
  })
  const run = (bin: string, action: "start" | "stop") =>
    processes
      // Terminals inherit the core's environment, so workers find the same hc on PATH.
      .run(
        ChildProcess.make(bin, ["server", action, "--json"], { env: clientEnv(bin), extendEnv: true, stdin: "ignore" }),
        {
          timeout: action === "start" ? "8 seconds" : "3 seconds",
          maxOutputBytes: 8192,
          maxErrorBytes: 4096,
        },
      )
      .pipe(Effect.flatMap(AppProcess.requireSuccess))

  const listSession = (sessionID: string) =>
    Effect.gen(function* (): Effect.fn.Return<readonly LiveTerminal[], never> {
      const socket = yield* Effect.promise(() => lstat(env.HC_SOCKET).catch(() => undefined))
      if (!socket?.isSocket()) return []
      const bin = binary()
      if (!bin) return []
      const listed = yield* processes
        .run(
          ChildProcess.make(bin, ["ls", "--json", "--label", `opencode.session=${sessionID}`], {
            env,
            extendEnv: true,
            stdin: "ignore",
          }),
          { timeout: "5 seconds", maxOutputBytes: 64 * 1024, maxErrorBytes: 4096 },
        )
        .pipe(Effect.option)
      if (Option.isNone(listed) || listed.value.exitCode !== 0) return []
      const parsed = Option.getOrUndefined(decodeList(listed.value.stdout.toString("utf8").trim()))
      if (!parsed) return []
      return parsed.terminals.map((item) => ({
        address: item.address,
        name: item.name ?? item.address,
        state: item.state,
        status:
          typeof item.status === "string"
            ? item.status
            : item.status && typeof item.status === "object"
              ? item.status.state
              : undefined,
      }))
    })

  const killTerminals = (terminals: readonly LiveTerminal[]) =>
    Effect.gen(function* () {
      if (terminals.length === 0) return []
      const bin = binary()
      if (!bin) return []
      yield* Effect.forEach(
        terminals,
        (item) =>
          processes
            .run(ChildProcess.make(bin, ["kill", "--json", item.address], { env, extendEnv: true, stdin: "ignore" }), {
              timeout: "5 seconds",
              maxOutputBytes: 8192,
              maxErrorBytes: 4096,
            })
            .pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true },
      )
      return terminals.map((item) => item.name)
    })

  const clientEnv = (bin: string) => ({
    ...env,
    PATH: [path.dirname(bin), process.env.PATH].filter(Boolean).join(path.delimiter),
  })

  return {
    binary,
    env,
    // hc 0.1.16 client commands connect to HC_SOCKET first and create the state directory under
    // XDG_STATE_HOME only when autostarting the core. A file there makes autostart fail with ENOTDIR
    // before it creates directories or spawns, while commands on a live core still succeed.
    peerEnv: (bin: string) => ({ ...clientEnv(bin), XDG_STATE_HOME: "/dev/null" }),
    start: lock.withPermit(
      Effect.gen(function* () {
        const bin = binary()
        if (!bin) return yield* Effect.fail(new Error("Install herdr-core (hc) to open a Herdr terminal"))
        yield* Effect.tryPromise(() => mkdir(root, { mode: 0o700, recursive: true }))
        yield* privateDirectory
        yield* run(bin, "start")
        return clientEnv(bin)
      }),
    ),
    listSession,
    cleanupSession: (sessionID: string) => listSession(sessionID).pipe(Effect.flatMap(killTerminals)),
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
