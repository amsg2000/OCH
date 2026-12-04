export * as HerdrCli from "./herdr-cli.js"

import { ToolFailure } from "@opencode/ai/effect"
import { Herdr } from "@opencode/schema/herdr"
import { AppProcess } from "@opencode/util/process"
import { Effect, Option, Schema, Semaphore } from "effect"
import { ChildProcess } from "effect/process"
import { homedir } from "node:os"
import path from "node:path"
import { which } from "../../util/which.js"

type Engine = Exclude<Herdr.Engine, "opencode">

const executable: Record<Herdr.BuiltInCli, string> = {
  claude: "claude",
  antigravity: "agy",
  codex: "codex",
}
const permit = Semaphore.makeUnsafe(1)
const responseLimit = 16_000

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

export const run = Effect.fn("HerdrCli.run")(function* (input: {
  worker: Herdr.Persona & { engine: Engine }
  cli?: Herdr.Cli
  mode: Herdr.Mode
  directory: string
  prompt: string
  processes: AppProcess.Interface
}) {
  const engine = input.worker.engine
  const command = engine === "custom" ? input.cli?.executable?.trim() : executable[engine]
  if (!command || /[\x00\r\n]/.test(command) || (!path.isAbsolute(command) && /[/\\]/.test(command)))
    return yield* new ToolFailure({ message: "Set an executable name or absolute path in the Herdr CLI catalog" })
  const bin = which(command, undefined, path.join(homedir(), ".local", "bin"))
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
