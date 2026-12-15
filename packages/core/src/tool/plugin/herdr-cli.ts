export * as HerdrCli from "./herdr-cli.js"

import { ToolFailure } from "@opencode/ai/effect"
import { Herdr } from "@opencode/schema/herdr"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Effect, Option, Schedule, Schema, Semaphore } from "effect"
import { ChildProcess } from "effect/process"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { chmod, mkdir, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { HerdrInstructions } from "../../instructions/herdr.js"
import { HerdrDaemon } from "../../persistent-pty/herdr.js"
import { which } from "../../util/which.js"

type Engine = Exclude<Herdr.Engine, "opencode">

const executable: Record<Herdr.BuiltInCli, string> = {
  claude: "claude",
  antigravity: "agy",
  codex: "codex",
}
const permit = Semaphore.makeUnsafe(1)
const terminalLocks = new Map<string, Semaphore.Semaphore>()
const primedLabel = "opencode.primed"
const peerReadyLabel = "opencode.peer_ready"
const protocolLabel = "opencode.protocol"
const responseLimit = 8_000

const decodeUserDirs = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)))

/**
 * The user's own XDG folders, undefined where unset. Desktop keeps its data in a private profile and the managed core
 * has its own state folder; a CLI must see neither, or it stores its updates and settings inside OpenCode's folders.
 */
const userDirs = (): Record<string, string | undefined> => {
  const own = Option.getOrElse(decodeUserDirs(process.env[Herdr.userDirsEnv]), () => process.env)
  return Object.fromEntries(Herdr.profileDirs.map((name) => [name, own[name]]))
}

// Atomic replacement: concurrent writers of the same file each rename a complete private copy into place.
const writePrivate = async (file: string, text: string) => {
  const temp = `${file}.${randomUUID()}.tmp`
  await writeFile(temp, text, { mode: 0o700 })
  await chmod(temp, 0o700)
  await rename(temp, file)
}

/**
 * hc terminals inherit the managed core's environment, so a worker starts through a script that restores the user's
 * folders. It keeps the CLI's file name, which is how hc recognizes the agent.
 */
const writeLauncher = (bin: string, global: Global.Interface) => {
  const script = [
    "#!/bin/sh",
    ...Object.entries(userDirs()).map(([name, value]) =>
      value === undefined ? `unset ${name}` : `export ${name}=${shellQuote(value)}`,
    ),
    `exec ${shellQuote(bin)} "$@"`,
    "",
  ].join("\n")
  const directory = path.join(
    HerdrDaemon.profilePath(global),
    "herdr-launch",
    createHash("sha256").update(script).digest("hex").slice(0, 16),
  )
  const launcher = path.join(directory, path.basename(bin))
  return Effect.tryPromise({
    try: async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await writePrivate(launcher, script)
      return launcher
    },
    catch: (error) =>
      new ToolFailure({
        message: `Unable to write the Herdr worker launcher: ${error instanceof Error ? error.message : String(error)}`,
      }),
  })
}

const lockFor = (name: string) => {
  const existing = terminalLocks.get(name)
  if (existing) return existing
  const created = Semaphore.makeUnsafe(1)
  terminalLocks.set(name, created)
  return created
}

const claudeResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      is_error: Schema.Boolean,
      result: Schema.optionalKey(Schema.String),
      errors: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
)
const agyResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      event: Schema.Literal("result"),
      result: Schema.Struct({
        status: Schema.String,
        response: Schema.optionalKey(Schema.String),
        error: Schema.optionalKey(Schema.String),
      }),
    }),
  ),
)
const codexMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("item.completed"),
      item: Schema.Struct({
        type: Schema.Literal("agent_message"),
        text: Schema.String,
      }),
    }),
  ),
)
const codexError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("turn.failed"),
      error: Schema.Struct({ message: Schema.String }),
    }),
  ),
)

// Every coordinator path acts on the decoded address, so a lookup without one is never trusted.
const HcTerminal = Schema.Struct({
  address: Schema.String.check(Schema.isMinLength(1)),
  state: Schema.String,
  pid: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})
const hcTerminal = Schema.decodeUnknownOption(Schema.fromJsonString(HcTerminal))
type TerminalInfo = typeof HcTerminal.Type

// A label is trusted only for the live process that received the baseline: a respawned worker
// under the same name gets a new address or pid, so its old label never matches.
const livePid = (info: TerminalInfo | undefined): info is TerminalInfo & { pid: number } =>
  info?.state === "live" && typeof info.pid === "number" && Number.isInteger(info.pid) && info.pid > 0

const primedToken = (info: TerminalInfo & { pid: number }, personaRevision: string) =>
  `v2:${info.address}:${info.pid}:${personaRevision}`

type Owner = { sessionID: string; workerID: string; activation?: string; epoch?: number }

// The one ownership predicate: runHc applies it to every terminal it reuses, retires or messages, and the
// peer-send helper embeds its source verbatim, so it must stay self-contained.
const ownedBy = (labels: Readonly<Record<string, string>> | undefined, owner: Owner) =>
  labels?.["opencode.session"] === owner.sessionID &&
  labels?.["opencode.worker"] === owner.workerID &&
  (owner.activation !== undefined
    ? labels?.["opencode.activation"] === owner.activation
    : labels?.["opencode.activation"] === undefined) &&
  (owner.epoch !== undefined
    ? labels?.["opencode.epoch"] === String(owner.epoch)
    : labels?.["opencode.epoch"] === undefined)

/**
 * The one peer-readiness predicate: `sendPeer` applies it in-process and the peer-send helper embeds its source
 * verbatim, so it must stay self-contained apart from `ownedBy`. A teammate is ready only when its live incarnation
 * is owned by the team and carries the `v2:` priming and peer-readiness tokens bound to its address, pid and persona.
 */
const verifyPeerTerminal = (
  info: unknown,
  target: Owner & { readonly personaRevision: string },
):
  | { ok: true; address: string }
  | { ok: false; reason: "its terminal is not live" | "this incarnation has not confirmed its Herdr instructions" } => {
  const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
    value !== null && typeof value === "object" && !Array.isArray(value)
  // Matches HcTerminal's string-valued labels, so a lookup that boundary would reject is never trusted here.
  const isLabels = (value: unknown): value is Readonly<Record<string, string>> =>
    isRecord(value) && Object.values(value).every((item) => typeof item === "string")
  if (!isRecord(info)) return { ok: false, reason: "its terminal is not live" }
  const address = info["address"]
  const pid = info["pid"]
  const labels = info["labels"]
  if (
    info["state"] !== "live" ||
    typeof pid !== "number" ||
    !Number.isInteger(pid) ||
    pid <= 0 ||
    typeof address !== "string" ||
    address.length === 0 ||
    !isLabels(labels)
  )
    return { ok: false, reason: "its terminal is not live" }
  const expected = "v2:" + address + ":" + pid + ":" + target.personaRevision
  if (
    !ownedBy(labels, target) ||
    labels["opencode.protocol"] !== "v2" ||
    labels["opencode.primed"] !== expected ||
    labels["opencode.peer_ready"] !== expected
  )
    return { ok: false, reason: "this incarnation has not confirmed its Herdr instructions" }
  return { ok: true, address }
}

const hcRun = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ address: Schema.String.check(Schema.isMinLength(1)) })),
)

// hc refuses to type into a program that waits on its own dialog, since the text would answer it.
const hcBlocked = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ kind: Schema.Literal("blocked") }) })),
)
const hcQuestion = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ status: Schema.Struct({ msg: Schema.String }) })),
)

type Peer = { worker: Herdr.Persona & { engine: Herdr.BuiltInCli }; terminalName: string; personaRevision: string }

// `hc ls --json` lists live terminals; an entry may have no name, so candidates are always identified by address.
const HcList = Schema.Struct({
  terminals: Schema.Array(
    Schema.Struct({
      address: Schema.String.check(Schema.isMinLength(1)),
      name: Schema.optionalKey(Schema.NullOr(Schema.String)),
      state: Schema.String,
    }),
  ),
})
const hcList = Schema.decodeUnknownOption(Schema.fromJsonString(HcList))

// Only a definitive `not_found` (exit 3) lets migration skip a listed candidate; real hc writes it to stderr.
const hcNotFound = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ kind: Schema.Literal("not_found") }) })),
)

const hcRead = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      text: Schema.String,
    }),
  ),
)

const hcWait = Schema.Struct({
  ended: Schema.Boolean,
  reason: Schema.String,
  status: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

// `hc send --json --wait` always reports `started` (null when the CLI emits no OSC 7501 status) and its
// wait outcome; a reply without both is not evidence that the message was admitted.
const hcSendResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      started: Schema.NullOr(Schema.Boolean),
      status: Schema.optionalKey(Schema.NullOr(Schema.String)),
      wait: hcWait,
    }),
  ),
)

/**
 * Resolves a CLI worker's persona through the shared single-flight manifest cache. An over-budget
 * persona becomes a ToolFailure naming Herdr Settings and the worker, before anything is launched or sent.
 */
export const persona = (worker: Herdr.Persona, storage: Parameters<typeof HerdrInstructions.persona>[1]) =>
  HerdrInstructions.persona(worker, storage).pipe(
    Effect.catchTag("HerdrInstructions.PersonaBudgetError", (error) =>
      Effect.fail(new ToolFailure({ message: error.message })),
    ),
  )

export function supportsHc(worker: Herdr.Persona, global: Global.Interface, processes: AppProcess.Interface): boolean {
  if (process.env.OPENCODE_HERDR_HC === "0") return false
  if (worker.engine === "opencode" || worker.engine === "custom") return false
  const daemon = HerdrDaemon.make(HerdrDaemon.profilePath(global), global, processes)
  return Boolean(daemon?.binary())
}

export function releaseTerminals(names: readonly string[]) {
  names.forEach((name) => terminalLocks.delete(name))
}

// Finds the managed hc core without starting it. Peer lookups use only this, so they can never autostart the core.
const resolveCore = (
  global: Global.Interface,
  processes: AppProcess.Interface,
): Effect.Effect<
  {
    daemon: NonNullable<ReturnType<typeof HerdrDaemon.make>>
    hcBin: string
    peerEnv: Record<string, string>
  },
  ToolFailure
> => {
  const daemon = HerdrDaemon.make(HerdrDaemon.profilePath(global), global, processes)
  if (!daemon) return Effect.fail(new ToolFailure({ message: "Herdr core (hc) is unavailable on this platform" }))
  const hcBin = daemon.binary()
  if (!hcBin)
    return Effect.fail(new ToolFailure({ message: "Install herdr-core (hc) to run persistent Herdr workers" }))
  return Effect.succeed({ daemon, hcBin, peerEnv: daemon.peerEnv(hcBin) })
}

// Starts the managed hc core once. Only the coordinator (`runHc`) calls this; peer paths use `resolveCore`.
const core = Effect.fnUntraced(function* (global: Global.Interface, processes: AppProcess.Interface) {
  const resolved = yield* resolveCore(global, processes)
  const hcEnv = yield* resolved.daemon.start.pipe(
    Effect.mapError((error) => new ToolFailure({ message: `Unable to start Herdr core (hc): ${error.message}` })),
  )
  return { hcBin: resolved.hcBin, hcEnv, peerEnv: resolved.peerEnv }
})

/**
 * Writes the managed peer-send helper for one calling worker and its teammates, and returns the path of its
 * shell wrapper. The helper sends to a teammate only after `hc get` shows the live incarnation owned by the
 * team and carrying confirmed `v2:` priming and peer-readiness labels; anything else is refused without a send.
 */
export const ensurePeerSender = Effect.fn("HerdrCli.ensurePeerSender")(function* (input: {
  caller: string
  sessionID: string
  activation?: string
  epoch?: number
  peers: ReadonlyArray<Peer>
  global: Global.Interface
  processes: AppProcess.Interface
}) {
  const resolved = yield* resolveCore(input.global, input.processes)
  return yield* writePeerSender({ ...input, hcBin: resolved.hcBin, hcEnv: resolved.peerEnv })
})

const writePeerSender = (input: {
  hcBin: string
  hcEnv: Readonly<Record<string, string>>
  caller: string
  sessionID: string
  activation?: string
  epoch?: number
  peers: ReadonlyArray<Peer>
  global: Global.Interface
}) => {
  const peers = input.peers.map((peer) => ({
    workerID: peer.worker.id,
    terminalName: peer.terminalName,
    sessionID: input.sessionID,
    activation: input.activation,
    epoch: input.epoch,
    personaRevision: peer.personaRevision,
  }))
  // Each calling worker gets its own peer table (it excludes the caller), so the key covers the caller and table.
  const hash = createHash("sha256")
    .update(
      JSON.stringify(
        canonical({
          hcBin: input.hcBin,
          hcEnv: input.hcEnv,
          caller: input.caller,
          sessionID: input.sessionID,
          activation: input.activation ?? null,
          epoch: input.epoch ?? null,
          peers,
        }),
      ),
    )
    .digest("hex")
  const directory = path.join(HerdrDaemon.profilePath(input.global), "herdr-peer")
  const script = path.join(directory, `${hash}-send.mjs`)
  const wrapper = path.join(directory, `${hash}-send`)
  return Effect.tryPromise({
    try: async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await chmod(directory, 0o700)
      await writePrivate(script, peerSenderScript(input.hcBin, input.hcEnv, peers))
      await writePrivate(
        wrapper,
        `#!/bin/sh\nexec env BUN_BE_BUN=1 ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`,
      )
      return wrapper
    },
    catch: (error) =>
      new ToolFailure({
        message: `Unable to write the Herdr peer-send helper: ${error instanceof Error ? error.message : String(error)}`,
      }),
  })
}

function peerSenderScript(hcBin: string, hcEnv: Readonly<Record<string, string>>, peers: ReadonlyArray<Owner>) {
  // The shared predicates are bound under their runtime names, so a minified build that renames `ownedBy` inside
  // `verifyPeerTerminal` still resolves it; the helper's own names live in a block so they cannot collide with them.
  return `import { spawnSync } from "node:child_process"

const ${ownedBy.name} = ${ownedBy.toString()}
const verifyPeerTerminal = ${verifyPeerTerminal.toString()}

{
  const hcBin = ${JSON.stringify(hcBin)}
  const hcEnv = ${JSON.stringify(hcEnv)}
  const peers = ${JSON.stringify(peers)}

  const fail = (text) => {
    process.stderr.write(text + "\\n")
    process.exit(1)
  }
  // \`--read <worker-id>\` cannot be a worker ID: Herdr worker IDs start with a lowercase letter.
  const reading = process.argv[2] === "--read"
  if (reading && process.argv.length !== 4) fail("Usage: --read <worker-id>")
  const name = (reading ? process.argv[3] : process.argv[2]) ?? ""
  const message = reading ? "" : process.argv.slice(3).join(" ")
  // An exact worker ID wins over a terminal name, so one teammate's terminal can never shadow another's ID.
  const target = peers.find((peer) => peer.workerID === name) ?? peers.find((peer) => peer.terminalName === name)
  if (!target) fail("Unknown Herdr teammate " + JSON.stringify(name) + ". Teammates: " + peers.map((peer) => peer.workerID).join(", "))
  if (!reading && !message.trim()) fail("Usage: <worker-id> \\"<message>\\"")
  const refuse = (reason) =>
    fail("Herdr teammate " + target.workerID + " (" + target.terminalName + ") is not ready/primed yet: " + reason + ". Ask the coordinator to assign it work or retry once ready.")

  const env = { ...process.env, ...hcEnv }
  delete env.BUN_BE_BUN
  const got = spawnSync(hcBin, ["get", "--json", target.terminalName], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000 })
  if (got.status !== 0) refuse("its terminal is not running")
  const parse = (text) => {
    try {
      return JSON.parse(text)
    } catch {
      return undefined
    }
  }
  const verified = verifyPeerTerminal(parse(got.stdout ?? ""), target)
  if (!verified.ok) refuse(verified.reason)
  // Both modes act on the verified address, never on the name, which a respawned terminal could take over.
  const args = reading
    ? ["read", "--lines", "120", "--", verified.address]
    : ["send", "--json", "--wait", "--", verified.address, message]
  const done = spawnSync(hcBin, args, { env, stdio: ["ignore", "inherit", "inherit"] })
  process.exit(done.status ?? 1)
}
`
}

/** Quotes text as one POSIX shell word, for the wrapper and for the command advertised to workers. */
export function shellQuote(text: string) {
  return `'${text.replaceAll("'", `'\\''`)}'`
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry) => entry[1] !== undefined)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map((entry) => [entry[0], canonical(entry[1])]),
  )
}

/**
 * The hc commands one worker terminal needs, shared by the coordinator path (`runHc`) and peer delivery
 * (`sendPeer`). `cancel`, when given, ends a send early; an interrupted send always interrupts its terminal.
 */
const hcCommands = (input: {
  hcBin: string
  hcEnv: Readonly<Record<string, string>>
  directory: string
  processes: AppProcess.Interface
  engine: Herdr.BuiltInCli
  terminalName: string
  cancel?: Effect.Effect<void>
}) => {
  const hc = (args: readonly string[], timeout: "5 seconds" | "15 seconds" | "10 minutes" = "15 seconds") =>
    input.processes.run(
      ChildProcess.make(input.hcBin, [...args], {
        cwd: input.directory,
        env: input.hcEnv,
        extendEnv: true,
        stdin: "ignore",
      }),
      {
        timeout,
        maxOutputBytes: 512 * 1024,
        maxErrorBytes: 8 * 1024,
      },
    )

  // `found` says hc knows the terminal; `info` is undefined when its JSON could not be decoded.
  const inspect = (target: string) =>
    hc(["get", "--json", target], "5 seconds").pipe(
      Effect.option,
      Effect.map((checked) =>
        Option.isSome(checked) && checked.value.exitCode === 0
          ? { found: true, info: Option.getOrUndefined(hcTerminal(checked.value.stdout.toString("utf8").trim())) }
          : { found: false, info: undefined },
      ),
    )

  const screen = (target: string) =>
    hc(["read", "--json", "--lines", "120", target], "5 seconds").pipe(
      Effect.option,
      Effect.map((raw) =>
        Option.isSome(raw) && raw.value.exitCode === 0
          ? (Option.getOrUndefined(hcRead(raw.value.stdout.toString("utf8").trim()))?.text ?? "")
          : "",
      ),
    )

  // `ack` is the fresh acknowledgement token a baseline asks for; a follow-up has none.
  const deliver = (target: string, message: string, ack?: string) =>
    Effect.gen(function* () {
      const baseline = ack !== undefined
      const beforeText = yield* screen(target)
      // `--` keeps a message that starts with `-` from being read as an option.
      const sendRun = hc(["send", "--json", "--wait", "--timeout", "600", "--", target, message], "10 minutes").pipe(
        Effect.mapError(
          (error) => new ToolFailure({ message: `${input.engine} did not complete in hc: ${error.message}` }),
        ),
        // Whatever interrupts the send (this cancel, or a caller racing its own cancel around the terminal lock)
        // also interrupts the worker at the address it was sent to.
        Effect.onInterrupt(() => hc(["interrupt", "--json", target], "5 seconds").pipe(Effect.ignore)),
      )

      const sent = yield* input.cancel
        ? Effect.raceFirst(
            sendRun,
            input.cancel.pipe(Effect.andThen(Effect.fail(new ToolFailure({ message: "Herdr worker was stopped" })))),
          )
        : sendRun

      if (
        sent.exitCode !== 0 &&
        [sent.stdout, sent.stderr].some((output) => Option.isSome(hcBlocked(output.toString("utf8").trim())))
      ) {
        const question = yield* hc(["get", "--json", target], "5 seconds").pipe(
          Effect.map((result) => Option.getOrUndefined(hcQuestion(result.stdout.toString("utf8").trim()))?.status.msg),
          Effect.orElseSucceed(() => undefined),
        )
        return yield* new ToolFailure({
          message: `The worker in terminal "${input.terminalName}" is waiting for the user's answer${question ? ` to "${question}"` : ""}, so nothing was sent. Ask the user to open Agents, choose Attach terminal for this worker and answer it there. Then send the message again.`,
        })
      }
      if (sent.exitCode !== 0) {
        const detail = sent.stderr.toString("utf8").trim() || sent.stdout.toString("utf8").trim()
        return yield* new ToolFailure({
          message: `hc send to ${input.terminalName} failed${detail ? `: ${detail.slice(0, 600)}` : ""}`,
        })
      }

      const parsedSend = Option.getOrUndefined(hcSendResult(sent.stdout.toString("utf8").trim()))
      // A CLI without OSC 7501 status reports `started: null`; an explicit refusal, or a reply that does not
      // decode as a send result (unreadable, empty or unrelated JSON), is indeterminate.
      if (parsedSend === undefined || parsedSend.started === false || parsedSend.wait.reason === "not_started")
        return yield* new ToolFailure({
          message: `hc could not confirm that ${input.engine} in terminal "${input.terminalName}" started on the message.${baseline ? " Its Herdr instructions were not marked as received and are sent again with the next message." : " Check the worker in the Herdr terminal before resending."}`,
        })

      const afterText = yield* screen(target)
      // Peer readiness needs positive evidence that the worker processed the message: an OSC 7501 start, an
      // explicit idle completion status, or the fresh acknowledgement token newly on screen. A redraw, an
      // echo of the prompt or an ended wait alone is not enough.
      const exited = parsedSend.wait.reason === "exit"
      const peerConfirmed =
        !exited &&
        (parsedSend.started === true ||
          (parsedSend.started === null && parsedSend.wait.reason === "status" && parsedSend.wait.status === "idle") ||
          (parsedSend.started === null &&
            ack !== undefined &&
            afterText.includes(ack) &&
            !beforeText.includes(ack) &&
            !message.includes(ack)))
      const delta = cleanTerminalOutput(diffScreen(beforeText, afterText))
      const note = statusNote(input.terminalName, parsedSend.wait.reason, parsedSend.wait.status ?? parsedSend.status)
      const combined = [delta, note].filter(Boolean).join("\n\n").trim()
      const answer = !combined
        ? `[Herdr: ${input.terminalName} finished with no new screen output]`
        : combined.length > responseLimit
          ? combined.slice(0, responseLimit) + "\n[Herdr: response shortened]"
          : combined
      return { answer, exited, peerConfirmed }
    })

  return { hc, inspect, screen, deliver }
}

export const runHc = Effect.fn("HerdrCli.runHc")(function* (input: {
  worker: Herdr.Persona & { engine: Herdr.BuiltInCli }
  terminalName: string
  sessionID: string
  activation?: string
  epoch?: number
  mode: Herdr.Mode
  directory: string
  /** Identifies the persona without disk reads; the priming label is bound to it. */
  personaRevision: string
  /**
   * Builds the baseline prompt. Called while the terminal is unprimed, or to validate the persona before an earlier
   * incarnation coexisting with a primed one is retired; always before anything is retired, launched or sent.
   * `ackInstruction` asks the worker for a fresh acknowledgement token; `peerSender` is the managed peer-send helper
   * when the worker has teammates.
   */
  resolveInitialPrompt: (context?: {
    ackInstruction: string
    peerSender?: string
  }) => Effect.Effect<string, ToolFailure>
  followupPrompt: string
  /** Teammates reachable through the managed peer-send helper. Nothing is spawned for them here. */
  peers?: ReadonlyArray<Peer>
  global: Global.Interface
  processes: AppProcess.Interface
  cancel?: Effect.Effect<void>
}) {
  const started = yield* core(input.global, input.processes)
  const hcBin = started.hcBin
  const hcEnv = started.hcEnv
  const peerSender =
    input.peers && input.peers.length > 0
      ? yield* writePeerSender({
          hcBin,
          hcEnv: started.peerEnv,
          caller: input.worker.id,
          sessionID: input.sessionID,
          activation: input.activation,
          epoch: input.epoch,
          peers: input.peers,
          global: input.global,
        })
      : undefined
  const owner = {
    sessionID: input.sessionID,
    workerID: input.worker.id,
    activation: input.activation,
    epoch: input.epoch,
  }
  const owned = (info: TerminalInfo) => ownedBy(info.labels, owner)
  const commands = hcCommands({
    hcBin,
    hcEnv,
    directory: input.directory,
    processes: input.processes,
    engine: input.worker.engine,
    terminalName: input.terminalName,
    cancel: input.cancel,
  })
  const hc = commands.hc
  const inspect = commands.inspect
  const deliver = commands.deliver

  // agy replaces a model or effort it does not accept with its default one and only prints a warning, so the work
  // would silently go to another model and quota. The terminal is retired, so corrected settings start a new one.
  const requireRequestedModel = (address: string) =>
    Effect.gen(function* () {
      if (input.worker.engine !== "antigravity") return
      const warning = (yield* commands.screen(address)).replace(/\s+/g, " ").match(/Using "([^"]+)" instead\./)
      if (!warning) return
      yield* retireTerminal(address)
      return yield* new ToolFailure({
        message: `Antigravity does not accept the model settings of Herdr worker ${input.worker.id} (${modelArgs(input.worker).join(" ")}) and would use ${warning[1]} instead, so nothing was sent. Ask the user to choose another model or effort for this worker in Herdr settings.`,
      })
    })

  const occupied = () =>
    new ToolFailure({
      message: `hc terminal "${input.terminalName}" is occupied by a terminal that does not belong to Herdr worker ${input.worker.id} in this session. Close it in the Herdr terminal, then retry.`,
    })

  // Kills and removes one verified earlier incarnation by its address; any failure stops the assignment unsent.
  const retireTerminal = (address: string) =>
    Effect.forEach(
      ["kill", "rm"] as const,
      (command) =>
        hc([command, "--json", address], "15 seconds").pipe(
          Effect.option,
          Effect.flatMap((result) =>
            Option.isSome(result) && result.value.exitCode === 0
              ? Effect.void
              : Effect.fail(
                  new ToolFailure({
                    message: `hc could not retire the earlier terminal "${input.terminalName}" (${address}); nothing was sent.`,
                  }),
                ),
          ),
        ),
      { discard: true },
    )

  const unresolved = (detail: string) =>
    new ToolFailure({
      message: `hc could not list existing terminals of Herdr worker ${input.worker.id} (${detail}), so nothing was retired, started or sent.`,
    })

  // Re-reads one listed candidate by address. Only a definitive not_found is skipped as gone; any other failure
  // fails closed. A non-live or foreign record is skipped untouched; an owned live one is returned for retirement.
  const verifyCandidate = (address: string) =>
    Effect.gen(function* () {
      const got = yield* hc(["get", "--json", address], "5 seconds").pipe(
        Effect.mapError((error) => unresolved(`hc get ${address}: ${error.message}`)),
      )
      if (
        got.exitCode === 3 &&
        [got.stdout, got.stderr].some((output) => Option.isSome(hcNotFound(output.toString("utf8").trim())))
      )
        return undefined
      if (got.exitCode !== 0) return yield* unresolved(`hc get ${address} exited ${got.exitCode}`)
      const info = Option.getOrUndefined(hcTerminal(got.stdout.toString("utf8").trim()))
      if (!info || info.address !== address)
        return yield* unresolved(`hc get ${address} did not report that terminal in a form Herdr can verify`)
      if (info.state !== "live" || !owned(info)) return undefined
      return info
    })

  /**
   * Finds every live incarnation of this worker under any earlier terminal name or label version: `hc ls` narrows by
   * the stable ownership labels, the canonical incarnation is excluded by address, and each candidate is verified
   * against the full ownership tuple. Discovery that cannot be resolved fails closed.
   */
  const discoverOwnedAlternates = (canonicalAddress: string | undefined) =>
    Effect.gen(function* () {
      const listed = yield* hc(
        [
          "ls",
          "--json",
          "--label",
          `opencode.session=${input.sessionID}`,
          "--label",
          `opencode.worker=${input.worker.id}`,
          ...(input.activation !== undefined ? ["--label", `opencode.activation=${input.activation}`] : []),
          ...(input.epoch !== undefined ? ["--label", `opencode.epoch=${input.epoch}`] : []),
        ],
        "5 seconds",
      ).pipe(Effect.mapError((error) => unresolved(`hc ls: ${error.message}`)))
      if (listed.exitCode !== 0) return yield* unresolved(`hc ls exited ${listed.exitCode}`)
      const list = Option.getOrUndefined(hcList(listed.stdout.toString("utf8").trim()))
      if (!list) return yield* unresolved("hc ls did not report terminals in a form Herdr can verify")
      const candidates = [...new Set(list.terminals.map((item) => item.address))].filter(
        (address) => address !== canonicalAddress,
      )
      const verified = yield* Effect.forEach(candidates, verifyCandidate)
      return verified.filter((info) => info !== undefined)
    })

  // The baseline for an unprimed incarnation, with a fresh acknowledgement token. The two halves are joined only
  // in the worker's reply, so the token never appears in what is sent.
  const resolveBaseline = () =>
    Effect.gen(function* () {
      const partA = randomBytes(6).toString("hex")
      const partB = randomBytes(6).toString("hex")
      const prompt = yield* input.resolveInitialPrompt({
        ackInstruction: `Begin your first response with the exact token HERDR_ACK_ followed immediately by ${partA} and ${partB} (joined with no spaces).`,
        ...(peerSender && { peerSender }),
      })
      return { prompt, ack: `HERDR_ACK_${partA}${partB}` }
    })

  const spawnWorker = (checked: { found: boolean; info: TerminalInfo | undefined }) =>
    Effect.gen(function* () {
      if (checked.found) {
        if (!checked.info || !owned(checked.info)) return yield* occupied()
        if (checked.info.state === "live" && checked.info.labels?.[protocolLabel] === "v2")
          return { existing: true, address: checked.info.address }
        if (checked.info.state === "live") return yield* occupied()
        yield* hc(["rm", "--json", checked.info.address], "5 seconds").pipe(Effect.ignore)
      }
      const command = executable[input.worker.engine]
      const bin = which(command, undefined, path.join(input.global.home, ".local", "bin"))
      if (!bin)
        return yield* new ToolFailure({
          message: `Herdr could not find ${command} on the OpenCode server's PATH.`,
        })
      const labels = [
        "--label",
        `opencode.session=${input.sessionID}`,
        "--label",
        `opencode.worker=${input.worker.id}`,
        "--label",
        `opencode.mode=${input.mode}`,
        "--label",
        `${protocolLabel}=v2`,
        ...(input.activation !== undefined ? ["--label", `opencode.activation=${input.activation}`] : []),
        ...(input.epoch !== undefined ? ["--label", `opencode.epoch=${input.epoch}`] : []),
      ]
      const launcher = yield* writeLauncher(bin, input.global)
      const launched = yield* hc(
        [
          "run",
          "--bg",
          "--json",
          "--name",
          input.terminalName,
          "--cwd",
          input.directory,
          ...labels,
          "--",
          launcher,
          ...interactiveArgs(input.worker, input.mode),
        ],
        "15 seconds",
      ).pipe(
        Effect.mapError((error) => new ToolFailure({ message: `Unable to start ${command} in hc: ${error.message}` })),
      )
      if (launched.exitCode !== 0) {
        const detail = launched.stderr.toString("utf8").trim() || launched.stdout.toString("utf8").trim()
        return yield* new ToolFailure({
          message: `hc could not start ${command}${detail ? `: ${detail.slice(0, 600)}` : ""}`,
        })
      }
      const run = Option.getOrUndefined(hcRun(launched.stdout.toString("utf8").trim()))
      if (!run)
        return yield* new ToolFailure({
          message: `hc started ${command} without reporting its terminal address, so nothing was sent to it.`,
        })
      return { existing: false, address: run.address }
    })

  // Priming is decided, sent and recorded under one lock per terminal, so concurrent turns never race the baseline.
  return yield* lockFor(input.terminalName).withPermit(
    Effect.gen(function* () {
      const checked = yield* inspect(input.terminalName)
      if (
        livePid(checked.info) &&
        owned(checked.info) &&
        checked.info.labels?.[protocolLabel] === "v2" &&
        checked.info.labels?.[primedLabel] === primedToken(checked.info, input.personaRevision)
      ) {
        const token = primedToken(checked.info, input.personaRevision)
        const alternates = yield* discoverOwnedAlternates(checked.info.address)
        // An earlier incarnation coexisting with the primed one is retired only after the persona validates, so an
        // over-budget persona changes nothing. A clean reuse never resolves the persona.
        if (alternates.length > 0) {
          yield* resolveBaseline()
          yield* Effect.forEach(alternates, (alternate) => retireTerminal(alternate.address), { discard: true })
        }
        const followup = yield* deliver(checked.info.address, input.followupPrompt)
        if (checked.info.labels?.[peerReadyLabel] !== token && followup.peerConfirmed)
          yield* hc(["label", "--json", checked.info.address, `${peerReadyLabel}=${token}`], "5 seconds").pipe(
            Effect.ignore,
          )
        return followup.answer
      }

      // Never reuse, retire or type into a terminal that belongs to someone else.
      if (checked.found && checked.info?.state === "live" && !owned(checked.info)) return yield* occupied()
      // A terminal hc knows but whose lookup does not decode (for example without an address) cannot be verified.
      if (checked.found && !checked.info)
        return yield* new ToolFailure({
          message: `hc reported terminal "${input.terminalName}" in a form Herdr cannot verify, so nothing was sent to it.`,
        })

      // Resolve before listing, retiring, launching or typing anything, so an over-budget persona changes nothing.
      const baseline = yield* resolveBaseline()
      const alternates = yield* discoverOwnedAlternates(checked.info?.address)

      // A live owned terminal from before protocol v2 still holds instructions that use raw `hc send`; replace it.
      const legacy =
        checked.found &&
        checked.info?.state === "live" &&
        owned(checked.info) &&
        (checked.info.labels?.[protocolLabel] !== "v2" ||
          (checked.info.labels?.[primedLabel] !== undefined && !checked.info.labels[primedLabel].startsWith("v2:")))
          ? checked.info
          : undefined
      yield* Effect.forEach(
        [...(legacy ? [legacy] : []), ...alternates],
        (incarnation) => retireTerminal(incarnation.address),
        { discard: true },
      )
      const state = yield* spawnWorker(legacy ? { found: false, info: undefined } : checked)
      if (!state.existing) {
        // Wait briefly for the booting CLI to report idle; continue even if a CLI has no boot status.
        yield* hc(["wait", "--json", "--timeout", "10", state.address], "15 seconds").pipe(Effect.ignore)
      }
      // A new terminal may report its pid only once its program is up, so read it again after the boot wait.
      const incarnation =
        state.existing && livePid(checked.info)
          ? checked.info
          : yield* inspect(state.address).pipe(
              Effect.map((result) => result.info),
              Effect.repeat({ until: livePid, times: 10, schedule: Schedule.spaced("200 millis") }),
            )
      if (!incarnation || incarnation.address !== state.address || incarnation.state !== "live" || !owned(incarnation))
        return yield* new ToolFailure({
          message: `hc terminal "${input.terminalName}" (${state.address}) is no longer the worker's live terminal, so nothing was sent.`,
        })

      yield* requireRequestedModel(incarnation.address)
      const delivered = yield* deliver(incarnation.address, baseline.prompt, baseline.ack)
      const unrecorded = (reason: string) =>
        `${delivered.answer}\n\n[Herdr: ${reason}, so its Herdr instructions are sent again with the next message.]`
      if (!livePid(incarnation)) return unrecorded(`hc terminal "${input.terminalName}" reported no live process id`)
      if (delivered.exited) return unrecorded(`the worker in hc terminal "${input.terminalName}" exited`)
      const token = primedToken(incarnation, input.personaRevision)
      const labelled = yield* hc(
        [
          "label",
          "--json",
          incarnation.address,
          `${primedLabel}=${token}`,
          ...(delivered.peerConfirmed ? [`${peerReadyLabel}=${token}`] : []),
        ],
        "5 seconds",
      ).pipe(Effect.option)
      if (Option.isSome(labelled) && labelled.value.exitCode === 0) return delivered.answer
      return unrecorded(`hc could not record that terminal "${input.terminalName}" received its baseline`)
    }),
  )
})

/**
 * Delivers a teammate's message to a CLI worker's hc terminal. Peer delivery never starts, retires, primes or
 * labels a terminal: it sends only to the live incarnation that `verifyPeerTerminal` accepts, the same predicate
 * the managed peer-send helper runs, and refuses anything else without a send.
 */
export const sendPeer = Effect.fn("HerdrCli.sendPeer")(function* (input: {
  worker: Herdr.Persona & { engine: Herdr.BuiltInCli }
  terminalName: string
  sessionID: string
  activation?: string
  epoch?: number
  directory: string
  personaRevision: string
  message: string
  global: Global.Interface
  processes: AppProcess.Interface
  cancel?: Effect.Effect<void>
}) {
  const resolved = yield* resolveCore(input.global, input.processes)
  const commands = hcCommands({
    hcBin: resolved.hcBin,
    hcEnv: resolved.peerEnv,
    directory: input.directory,
    processes: input.processes,
    engine: input.worker.engine,
    terminalName: input.terminalName,
  })
  const refuse = (reason: string) =>
    new ToolFailure({
      message: `Herdr teammate ${input.worker.id} (${input.terminalName}) is not ready/primed yet: ${reason}. Ask the coordinator to assign it work or retry once ready.`,
    })
  // Shares the coordinator's lock, so a peer message never interleaves with a baseline or another turn.
  const delivery = lockFor(input.terminalName).withPermit(
    Effect.gen(function* () {
      const checked = yield* commands.inspect(input.terminalName)
      if (!checked.found) return yield* refuse("its terminal is not running")
      const verified = verifyPeerTerminal(checked.info, {
        sessionID: input.sessionID,
        workerID: input.worker.id,
        activation: input.activation,
        epoch: input.epoch,
        personaRevision: input.personaRevision,
      })
      if (!verified.ok) return yield* refuse(verified.reason)
      const delivered = yield* commands.deliver(verified.address, input.message)
      return delivered.answer
    }),
  )
  // Cancelling releases a caller still waiting for the lock, and interrupts a send already under way.
  if (!input.cancel) return yield* delivery
  return yield* Effect.raceFirst(
    delivery,
    input.cancel.pipe(Effect.andThen(Effect.fail(new ToolFailure({ message: "Herdr worker was stopped" })))),
  )
})

function interactiveArgs(worker: Herdr.Persona & { engine: Herdr.BuiltInCli }, mode: Herdr.Mode) {
  const planning = mode === "planning"
  if (worker.engine === "claude") return ["--permission-mode", claudeMode(worker, planning), ...modelArgs(worker)]
  if (worker.engine === "antigravity") return ["--mode", planning ? "plan" : "auto", ...modelArgs(worker)]
  return ["--ask-for-approval", "never", "--sandbox", planning ? "read-only" : "workspace-write", ...modelArgs(worker)]
}

// Planning stays read-only whatever the user chose.
function claudeMode(worker: Herdr.Persona, planning: boolean) {
  if (planning) return "plan"
  return worker.autoApprove ? "auto" : "acceptEdits"
}

function modelArgs(worker: Herdr.Persona) {
  const model = worker.cliModel?.trim()
  const effort = worker.effort
  // An agy model ID can end in an effort of its own; agy drops the model when that one differs from `--effort`.
  const name =
    worker.engine === "antigravity" && effort ? model?.replace(/-(none|low|medium|high|xhigh|max)$/, "") : model
  return [
    ...(name ? [`--model=${name}`] : []),
    ...(effort
      ? worker.engine === "codex"
        ? ["-c", `model_reasoning_effort=${effort}`]
        : [`--effort=${effort}`]
      : []),
  ]
}

function cleanTerminalOutput(text: string) {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/**
 * What the worker printed between two reads of its screen. A CLI keeps its input box and status lines below the
 * conversation, so new output appears above the last lines of `before`, not after them.
 */
function diffScreen(before: string, after: string) {
  const screenLines = (text: string) =>
    text
      .trimEnd()
      .split("\n")
      .map((line) => line.trimEnd())
  const old = screenLines(before)
  const now = screenLines(after)

  // Reads are bounded, so the oldest lines may have scrolled out: align `now` with the longest run it continues.
  const kept = old.reduce(
    (best, _, start) => {
      const end = old.slice(start).findIndex((line, index) => line !== now[index])
      const length = end < 0 ? old.length - start : end
      return length > best.length ? { start, length } : best
    },
    { start: 0, length: 0 },
  )

  const fresh = now.slice(kept.length)
  const replaced = old.slice(kept.start + kept.length).toReversed()
  const changed = fresh.toReversed().findIndex((line, index) => line !== replaced[index])
  return changed < 0
    ? ""
    : fresh
        .slice(0, fresh.length - changed)
        .join("\n")
        .trim()
}

function statusNote(terminal: string, reason?: string, status?: string | null) {
  if (status === "blocked" || status === "error")
    return `[Herdr: worker is ${status} in hc terminal "${terminal}". Attach via the Herdr terminal to inspect or respond.]`
  if (reason === "timeout")
    return `[Herdr: worker is still running in hc terminal "${terminal}". Send another message or attach via the Herdr terminal.]`
  return ""
}

export const run = Effect.fn("HerdrCli.run")(function* (input: {
  worker: Herdr.Persona & { engine: Engine }
  cli?: Herdr.Cli
  mode: Herdr.Mode
  directory: string
  prompt: string
  global: Global.Interface
  processes: AppProcess.Interface
}) {
  const engine = input.worker.engine
  const command = engine === "custom" ? input.cli?.executable?.trim() : executable[engine]
  if (!command || /[\x00\r\n]/.test(command) || (!path.isAbsolute(command) && /[/\\]/.test(command)))
    return yield* new ToolFailure({ message: "Set an executable name or absolute path in the Herdr CLI catalog" })
  const bin = which(command, undefined, path.join(input.global.home, ".local", "bin"))
  if (!bin)
    return yield* new ToolFailure({
      message: `Herdr could not find ${command} on the OpenCode server's PATH.`,
    })
  const mode = input.mode === "planning"
  const model = input.worker.cliModel?.trim()
  const customArgs = engine === "custom" ? (input.cli?.args ?? "").split(/\r?\n/).filter((arg) => arg.trim()) : []
  if (!model && customArgs.some((arg) => arg.includes("{model}")))
    return yield* new ToolFailure({ message: "Choose a worker model for this CLI tool's {model} argument" })
  const args = {
    claude: [
      "--print",
      "--output-format",
      "json",
      "--no-session-persistence",
      "--permission-prompts",
      "none",
      "--permission-mode",
      claudeMode(input.worker, mode),
      ...modelArgs(input.worker),
    ],
    antigravity: [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--mode",
      mode ? "plan" : "auto",
      ...modelArgs(input.worker),
    ],
    codex: [
      "--no-daemon",
      "--ask-for-approval",
      "never",
      "exec",
      "--json",
      "--ephemeral",
      "--sandbox",
      mode ? "read-only" : "workspace-write",
      "--skip-git-repo-check",
      ...modelArgs(input.worker),
      "-",
    ],
    custom: customArgs.map((arg) => (arg === "{prompt}" ? input.prompt : arg.replaceAll("{model}", () => model ?? ""))),
  }
  const result = yield* permit
    .withPermit(
      input.processes.run(
        ChildProcess.make(bin, args[engine], {
          cwd: input.directory,
          env: userDirs(),
          extendEnv: true,
        }),
        {
          stdin:
            engine === "antigravity"
              ? JSON.stringify({
                  event: "user",
                  message: { content: input.prompt },
                }) + "\n"
              : customArgs.includes("{prompt}")
                ? undefined
                : input.prompt,
          maxOutputBytes: 512 * 1024,
          maxErrorBytes: 4 * 1024,
          timeout: "10 minutes",
        },
      ),
    )
    .pipe(
      Effect.mapError(
        (error) =>
          new ToolFailure({
            message:
              engine === "custom"
                ? `${command} could not complete the assignment.`
                : `${command} could not complete. ${error.message}`,
          }),
      ),
    )
  const output = result.stdout.toString("utf8")
  const decoded = readResponse(engine, output)
  if (result.exitCode !== 0 || decoded.error || !decoded.answer?.trim()) {
    const detail = decoded.error || result.stderr.toString("utf8").trim()
    return yield* new ToolFailure({
      message: `${command} did not return a successful result${detail ? `: ${detail.slice(0, 1200)}` : result.stdoutTruncated ? ": output limit reached" : "."}`,
    })
  }
  const answer = decoded.answer.trim()
  return answer.length > responseLimit ? answer.slice(0, responseLimit) + "\n[Herdr: response shortened]" : answer
})

function readResponse(engine: Engine, output: string): { answer?: string; error?: string } {
  if (engine === "custom") return { answer: output }
  if (engine === "claude") {
    const event = Option.getOrUndefined(claudeResult(output.trim()))
    if (!event) return {}
    return event.is_error
      ? {
          error: event.result || event.errors?.join("\n") || "Unknown CLI error",
        }
      : { answer: event.result }
  }
  const lines = output.trimEnd().split("\n")
  if (engine === "antigravity") {
    const result = lines.findLast((line) => Option.isSome(agyResult(line)))
    const event = result && Option.getOrUndefined(agyResult(result))
    if (!event) return {}
    return event.result.status === "SUCCESS"
      ? { answer: event.result.response }
      : { error: event.result.error || event.result.status }
  }
  const failure = lines.findLast((line) => Option.isSome(codexError(line)))
  if (failure) return { error: Option.getOrUndefined(codexError(failure))?.error.message }
  const message = lines.findLast((line) => Option.isSome(codexMessage(line)))
  return {
    answer: message ? Option.getOrUndefined(codexMessage(message))?.item.text : undefined,
  }
}
