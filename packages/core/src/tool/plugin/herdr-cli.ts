export * as HerdrCli from "./herdr-cli.js"

import { ToolFailure } from "@opencode/ai/effect"
import { Herdr } from "@opencode/schema/herdr"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Effect, Option, Schedule, Schema, Semaphore } from "effect"
import { ChildProcess } from "effect/process"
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
const responseLimit = 8_000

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

const HcTerminal = Schema.Struct({
  address: Schema.String,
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
  `${info.address}:${info.pid}:${personaRevision}`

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
  /** Builds the baseline prompt. Called only while the terminal is unprimed, before it is launched. */
  resolveInitialPrompt: () => Effect.Effect<string, ToolFailure>
  followupPrompt: string
  teammates?: ReadonlyArray<{ worker: Herdr.Persona & { engine: Herdr.BuiltInCli }; terminalName: string }>
  global: Global.Interface
  processes: AppProcess.Interface
  cancel?: Effect.Effect<void>
}) {
  const daemon = HerdrDaemon.make(HerdrDaemon.profilePath(input.global), input.global, input.processes)
  if (!daemon) return yield* new ToolFailure({ message: "Herdr core (hc) is unavailable on this platform" })
  const hcBin = daemon.binary()
  if (!hcBin) return yield* new ToolFailure({ message: "Install herdr-core (hc) to run persistent Herdr workers" })

  const hcEnv = yield* daemon.start.pipe(
    Effect.mapError((error) => new ToolFailure({ message: `Unable to start Herdr core (hc): ${error.message}` })),
  )

  const hc = (args: readonly string[], timeout: "5 seconds" | "15 seconds" | "10 minutes" = "15 seconds") =>
    input.processes.run(
      ChildProcess.make(hcBin, [...args], {
        cwd: input.directory,
        env: hcEnv,
        extendEnv: true,
        stdin: "ignore",
      }),
      {
        timeout,
        maxOutputBytes: 512 * 1024,
        maxErrorBytes: 8 * 1024,
      },
    )

  // `found` says hc knows the name; `info` is undefined when its JSON could not be decoded.
  const inspect = (name: string) =>
    hc(["get", "--json", name], "5 seconds").pipe(
      Effect.option,
      Effect.map((checked) =>
        Option.isSome(checked) && checked.value.exitCode === 0
          ? { found: true, info: Option.getOrUndefined(hcTerminal(checked.value.stdout.toString("utf8").trim())) }
          : { found: false, info: undefined },
      ),
    )

  const spawnWorker = (
    worker: Herdr.Persona & { engine: Herdr.BuiltInCli },
    name: string,
    failOnMissing: boolean,
    checked: { found: boolean; info: TerminalInfo | undefined },
  ) =>
    Effect.gen(function* () {
      if (checked.found) {
        if (checked.info?.state === "live") return { existing: true }
        yield* hc(["rm", "--json", name], "5 seconds").pipe(Effect.ignore)
      }
      const command = executable[worker.engine]
      const bin = which(command, undefined, path.join(input.global.home, ".local", "bin"))
      if (!bin) {
        if (!failOnMissing) return { existing: false }
        return yield* new ToolFailure({
          message: `Herdr could not find ${command} on the OpenCode server's PATH.`,
        })
      }
      const labels = [
        "--label",
        `opencode.session=${input.sessionID}`,
        "--label",
        `opencode.worker=${worker.id}`,
        "--label",
        `opencode.mode=${input.mode}`,
        ...(input.activation ? ["--label", `opencode.activation=${input.activation}`] : []),
        ...(input.epoch !== undefined ? ["--label", `opencode.epoch=${input.epoch}`] : []),
      ]
      const launched = yield* hc(
        [
          "run",
          "--bg",
          "--json",
          "--name",
          name,
          "--cwd",
          input.directory,
          ...labels,
          "--",
          bin,
          ...interactiveArgs(worker, input.mode),
        ],
        "15 seconds",
      ).pipe(
        Effect.mapError((error) => new ToolFailure({ message: `Unable to start ${command} in hc: ${error.message}` })),
      )
      if (launched.exitCode !== 0) {
        if (!failOnMissing) return { existing: false }
        const detail = launched.stderr.toString("utf8").trim() || launched.stdout.toString("utf8").trim()
        return yield* new ToolFailure({
          message: `hc could not start ${command}${detail ? `: ${detail.slice(0, 600)}` : ""}`,
        })
      }
      return { existing: false }
    })

  // Pre-boot active CLI teammates in the background so direct peer-to-peer `hc send` works immediately.
  if (input.teammates && input.teammates.length > 0) {
    yield* Effect.forEach(
      input.teammates,
      (peer) =>
        lockFor(peer.terminalName)
          .withPermit(
            inspect(peer.terminalName).pipe(
              Effect.flatMap((checked) => spawnWorker(peer.worker, peer.terminalName, false, checked)),
            ),
          )
          .pipe(Effect.ignore),
      { concurrency: "unbounded", discard: true },
    )
  }

  const screen = hc(["read", "--json", "--lines", "120", input.terminalName], "5 seconds").pipe(
    Effect.option,
    Effect.map((raw) =>
      Option.isSome(raw) && raw.value.exitCode === 0
        ? (Option.getOrUndefined(hcRead(raw.value.stdout.toString("utf8").trim()))?.text ?? "")
        : "",
    ),
  )

  const deliver = (message: string, baseline: boolean) =>
    Effect.gen(function* () {
      const beforeText = yield* screen
      const sendRun = hc(["send", "--json", "--wait", "--timeout", "600", input.terminalName, message], "10 minutes").pipe(
        Effect.mapError(
          (error) => new ToolFailure({ message: `${input.worker.engine} did not complete in hc: ${error.message}` }),
        ),
      )

      const sent = yield* input.cancel
        ? Effect.raceFirst(
            sendRun,
            input.cancel.pipe(
              Effect.andThen(hc(["interrupt", "--json", input.terminalName], "5 seconds").pipe(Effect.ignore)),
              Effect.andThen(Effect.fail(new ToolFailure({ message: "Herdr worker was stopped" }))),
            ),
          )
        : sendRun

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
          message: `hc could not confirm that ${input.worker.engine} in terminal "${input.terminalName}" started on the message.${baseline ? " Its Herdr instructions were not marked as received and are sent again with the next message." : " Check the worker in the Herdr terminal before resending."}`,
        })

      const afterText = yield* screen
      const delta = cleanTerminalOutput(diffScreen(beforeText, afterText))
      const note = statusNote(input.terminalName, parsedSend.wait.reason, parsedSend.wait.status ?? parsedSend.status)
      const combined = [delta, note].filter(Boolean).join("\n\n").trim()
      if (!combined) return `[Herdr: ${input.terminalName} finished with no new screen output]`
      return combined.length > responseLimit ? combined.slice(0, responseLimit) + "\n[Herdr: response shortened]" : combined
    })

  // Priming is decided, sent and recorded under one lock per terminal, so concurrent turns never race the baseline.
  return yield* lockFor(input.terminalName).withPermit(
    Effect.gen(function* () {
      const checked = yield* inspect(input.terminalName)
      if (
        livePid(checked.info) &&
        checked.info.labels?.[primedLabel] === primedToken(checked.info, input.personaRevision)
      )
        return yield* deliver(input.followupPrompt, false)

      // Resolve before launching or typing anything, so an over-budget persona starts no worker and sends no baseline.
      const initialPrompt = yield* input.resolveInitialPrompt()
      const state = yield* spawnWorker(input.worker, input.terminalName, true, checked)
      if (!state.existing) {
        // Wait briefly for the booting CLI to report idle; continue even if a CLI has no boot status.
        yield* hc(["wait", "--json", "--timeout", "10", input.terminalName], "15 seconds").pipe(Effect.ignore)
      }
      // A new terminal may report its pid only once its program is up, so read it again after the boot wait.
      const incarnation =
        state.existing && livePid(checked.info)
          ? checked.info
          : yield* inspect(input.terminalName).pipe(
              Effect.map((result) => result.info),
              Effect.repeat({ until: livePid, times: 10, schedule: Schedule.spaced("200 millis") }),
            )

      const answer = yield* deliver(initialPrompt, true)
      const unrecorded = (reason: string) =>
        `${answer}\n\n[Herdr: ${reason}, so its Herdr instructions are sent again with the next message.]`
      if (!livePid(incarnation)) return unrecorded(`hc terminal "${input.terminalName}" reported no live process id`)
      const labelled = yield* hc(
        ["label", "--json", incarnation.address, `${primedLabel}=${primedToken(incarnation, input.personaRevision)}`],
        "5 seconds",
      ).pipe(Effect.option)
      if (Option.isSome(labelled) && labelled.value.exitCode === 0) return answer
      return unrecorded(`hc could not record that terminal "${input.terminalName}" received its baseline`)
    }),
  )
})

function interactiveArgs(worker: Herdr.Persona & { engine: Herdr.BuiltInCli }, mode: Herdr.Mode) {
  const planning = mode === "planning"
  const model = worker.cliModel?.trim()
  const modelArgs = model ? [`--model=${model}`] : []
  const effort = worker.effort
  const effortArgs = effort ? [`--effort=${effort}`] : []
  if (worker.engine === "claude")
    return ["--permission-mode", planning ? "plan" : "acceptEdits", ...modelArgs, ...effortArgs]
  if (worker.engine === "antigravity") return ["--mode", planning ? "plan" : "auto", ...modelArgs, ...effortArgs]
  return [
    "--ask-for-approval",
    "never",
    "--sandbox",
    planning ? "read-only" : "workspace-write",
    ...modelArgs,
    ...(effort ? ["-c", `model_reasoning_effort=${effort}`] : []),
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

function diffScreen(before: string, after: string) {
  if (!before) return after.trim()
  if (after.startsWith(before)) return after.slice(before.length).trim()
  const anchor = before
    .split("\n")
    .filter((line) => line.trim())
    .slice(-2)
    .join("\n")
  if (anchor) {
    const idx = after.lastIndexOf(anchor)
    if (idx >= 0) return after.slice(idx + anchor.length).trim()
  }
  return after.trim()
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
  const modelArgs = model ? [`--model=${model}`] : []
  const effort = input.worker.effort
  const effortArgs = effort ? [`--effort=${effort}`] : []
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
      mode ? "plan" : "acceptEdits",
      ...modelArgs,
      ...effortArgs,
    ],
    antigravity: [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--mode",
      mode ? "plan" : "auto",
      ...modelArgs,
      ...effortArgs,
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
      ...modelArgs,
      ...(effort ? ["-c", `model_reasoning_effort=${effort}`] : []),
      "-",
    ],
    custom: customArgs.map((arg) => (arg === "{prompt}" ? input.prompt : arg.replaceAll("{model}", () => model ?? ""))),
  }
  const result = yield* permit
    .withPermit(
      input.processes.run(
        ChildProcess.make(bin, args[engine], {
          cwd: input.directory,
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
