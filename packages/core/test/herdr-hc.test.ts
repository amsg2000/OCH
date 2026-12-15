import { describe, expect, test } from "bun:test"
import { ToolFailure } from "@opencode/ai/effect"
import { Deferred, Effect, FileSystem, Fiber, Schedule, Schema } from "effect"
import { ChildProcess } from "effect/process"
import { createHash, randomUUID } from "node:crypto"
import { chmod, lstat, mkdir, rename, rm, stat } from "node:fs/promises"
import net from "node:net"
import { homedir } from "node:os"
import path from "node:path"
import { Herdr } from "@opencode/schema/herdr"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { HerdrInstructions } from "@opencode/core/instructions/herdr"
import { HerdrDaemon } from "@opencode/core/persistent-pty/herdr"
import { HerdrSession } from "@opencode/core/session/herdr"
import { HerdrCli } from "@opencode/core/tool/plugin/herdr-cli"
import { which } from "@opencode/core/util/which"
import { Session } from "@opencode/schema/session"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { withEnv } from "./fixture/env"
import { fakeHc, installFakeHc } from "./fixture/fake-hc"
import { tempGlobalLayer } from "./fixture/global"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const hcPath = which("hc", undefined, path.join(homedir(), ".local", "bin"))
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Global.node, AppProcess.node, LayerNodePlatform.filesystem]), [
    Global.node.replace(tempGlobalLayer),
  ]),
)

const decodePersona = Schema.decodeUnknownSync(Herdr.Persona)
const decodeTerminal = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      address: Schema.String,
      pid: Schema.Number,
      labels: Schema.Record(Schema.String, Schema.String),
    }),
  ),
)

const writeScript = (file: string, script: string) =>
  Effect.promise(async () => {
    await Bun.write(file, script)
    await chmod(file, 0o755)
  })

const readText = (file: string) =>
  Effect.promise(async () => ((await Bun.file(file).exists()) ? Bun.file(file).text() : ""))

// Counts SKILL.md reads through the real filesystem, so the single-flight manifest cache is observed without a mock.
const countedStorage = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const data = yield* fs.makeTempDirectoryScoped()
  const reads: string[] = []
  const counted: FileSystem.FileSystem = {
    ...fs,
    readFileString: (file, encoding) => {
      if (path.basename(file) === "SKILL.md") reads.push(file)
      return fs.readFileString(file, encoding)
    },
  }
  HerdrInstructions.clearSkillCacheForTest()
  return { fs, data, reads, storage: { fs: counted, data } }
})

const importSkill = (fs: FileSystem.FileSystem, data: string, name: string, content: string) =>
  Effect.gen(function* () {
    const id = randomUUID()
    const directory = path.join(data, Herdr.importedSkillsFolder, id)
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(path.join(directory, "SKILL.md"), content)
    return { id, name }
  })

// Short lines: a terminal in canonical mode accepts at most 1024 bytes per line.
const sizedManifest = (title: string, bytes: number) => {
  const line = `${title}: keep the checks short and specific ✓\n`
  return `# ${title}\n${line.repeat(Math.floor(bytes / Herdr.personaBytes(line)))}`
}

// A separate OpenCode-side caller: a fresh Bun process that loads the same modules (by absolute path, since the
// script lives outside the package), shares the test's Global paths and so the same managed hc core, and keeps
// no memory of earlier calls. It counts its own resolver calls and SKILL.md reads.
const freshCaller = () => {
  const modules = Object.fromEntries(
    [
      "effect",
      "@opencode/core/effect/app-node-builder",
      "@opencode/core/instructions/herdr",
      "@opencode/core/tool/plugin/herdr-cli",
      "@opencode/util/effect/app-node-platform",
      "@opencode/util/effect/layer-node",
      "@opencode/util/global",
      "@opencode/util/process",
    ].map((name) => [name, JSON.stringify(Bun.resolveSync(name, import.meta.dir))]),
  )
  return `import { Effect, FileSystem } from ${modules["effect"]}
import { AppNodeBuilder } from ${modules["@opencode/core/effect/app-node-builder"]}
import { HerdrInstructions } from ${modules["@opencode/core/instructions/herdr"]}
import { HerdrCli } from ${modules["@opencode/core/tool/plugin/herdr-cli"]}
import { LayerNodePlatform } from ${modules["@opencode/util/effect/app-node-platform"]}
import { LayerNode } from ${modules["@opencode/util/effect/layer-node"]}
import { Global } from ${modules["@opencode/util/global"]}
import { AppProcess } from ${modules["@opencode/util/process"]}

const input = JSON.parse(process.env.HERDR_HC_CALLER)
const program = Effect.gen(function* () {
  const global = yield* Global.Service
  const processes = yield* AppProcess.Service
  const fs = yield* FileSystem.FileSystem
  const reads = []
  const storage = {
    data: input.data,
    fs: {
      ...fs,
      readFileString: (file, encoding) => {
        if (file.endsWith("SKILL.md")) reads.push(file)
        return fs.readFileString(file, encoding)
      },
    },
  }
  const calls = { resolved: 0 }
  const answer = yield* HerdrCli.runHc({
    worker: input.worker,
    terminalName: input.terminalName,
    sessionID: input.sessionID,
    mode: "programming",
    directory: input.directory,
    personaRevision: HerdrInstructions.personaRevision(input.worker),
    resolveInitialPrompt: () =>
      Effect.sync(() => calls.resolved++).pipe(
        Effect.andThen(HerdrCli.persona(input.worker, storage)),
        Effect.map((text) => text + "\\n\\n" + input.task),
      ),
    followupPrompt: input.task,
    global,
    processes,
  })
  return { answer, resolved: calls.resolved, reads: reads.length, pid: process.pid }
})
const layer = AppNodeBuilder.build(LayerNode.group([Global.node, AppProcess.node, LayerNodePlatform.filesystem]), [
  Global.node.replace(Global.layerWith(input.global)),
])
const result = await Effect.runPromise(program.pipe(Effect.provide(layer)))
await Bun.write(Bun.stdout, "HERDR_HC_CALLER " + JSON.stringify(result) + "\\n")
process.exit(0)
`
}

const decodeCallerResult = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ answer: Schema.String, resolved: Schema.Number, reads: Schema.Number, pid: Schema.Number }),
  ),
)

// An interactive fake CLI that records every received line, remembers whether its baseline arrived, and
// acknowledges a peer task (any line with PEER_TASK, or exactly WARM_HELPER_MSG or WARM_SEND_PEER) only after that
// baseline; otherwise it refuses. Acks go to "$0.acks".
const recipientScript = (marker: string) => String.raw`#!/bin/sh
printf '\033]7501;state=idle\033\\'
base=0
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$0.capture"
  case "$line" in
    *BASELINE_${marker}*) base=1 ;;
  esac
  case "$line" in
    *PEER_TASK*|WARM_HELPER_MSG|WARM_SEND_PEER)
      printf '\033]7501;state=working\033\\'
      if [ "$base" = 1 ]; then
        printf 'ACK %s\n' "$line" >> "$0.acks"
        echo "${marker}_PEER_ACK"
      else
        printf 'REFUSED %s\n' "$line" >> "$0.acks"
        echo "${marker}_REFUSED_BEFORE_BASELINE"
      fi
      printf '\033]7501;state=idle\033\\'
      ;;
    TASK_*)
      printf '\033]7501;state=working\033\\'
      echo "DONE_$line"
      printf '\033]7501;state=idle\033\\'
      ;;
  esac
done
`

const unix = process.platform === "win32" ? it.live.skip : it.live

unix("runs the hc shipped beside the service before an installed one", () =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const processes = yield* AppProcess.Service
    const shipped = (yield* tmpdirScoped()).path
    const installed = (yield* tmpdirScoped()).path
    yield* writeScript(path.join(shipped, "hc"), "#!/bin/sh\n")
    yield* writeScript(path.join(installed, "hc"), "#!/bin/sh\n")
    const executable = process.execPath
    yield* Effect.addFinalizer(() => Effect.sync(() => (process.execPath = executable)))

    yield* withEnv({ PATH: installed }, () =>
      Effect.sync(() => {
        const daemon = HerdrDaemon.make(HerdrDaemon.profilePath(global), global, processes)
        expect(daemon?.binary()).toBe(path.join(installed, "hc"))
        process.execPath = path.join(shipped, "opencode-cli")
        expect(daemon?.binary()).toBe(path.join(shipped, "hc"))
      }),
    )
  }),
)

describe.skipIf(process.platform === "win32" || !hcPath)("HerdrCli persistent hc workers", () => {
  it.live(
    "gates managed peer messaging on confirmed priming of each live incarnation",
    () =>
      tmpdirScoped().pipe(
        Effect.flatMap((dir) =>
          withEnv(
            { PATH: `${dir.path}${path.delimiter}${path.dirname(hcPath!)}${path.delimiter}${process.env.PATH}` },
            () =>
              Effect.gen(function* () {
                const global = yield* Global.Service
                const processes = yield* AppProcess.Service
                const daemon = HerdrDaemon.make(HerdrDaemon.profilePath(global), global, processes)
                if (!daemon) return yield* Effect.die("Expected HerdrDaemon on POSIX")
                const setup = yield* countedStorage

                const sessionID = Session.ID.make("ses_herdr_hc_test")
                const architectTerminal = HerdrSession.terminalName(sessionID, "architect")
                const criticTerminal = HerdrSession.terminalName(sessionID, "critic")
                const legacyTerminal = HerdrSession.terminalName(sessionID, "legacy")
                yield* writeScript(path.join(dir.path, "claude"), recipientScript("ARCHITECT"))
                yield* writeScript(path.join(dir.path, "agy"), recipientScript("CRITIC"))
                const criticCapture = path.join(dir.path, "agy.capture")

                const architect: Herdr.Persona & { engine: "claude" } = {
                  id: "architect",
                  engine: "claude",
                  cliModel: "opus",
                }
                const critic: Herdr.Persona & { engine: "antigravity" } = {
                  id: "critic",
                  engine: "antigravity",
                  cliModel: "gemini-test",
                }
                // An imported skill without byte metadata (a legacy import) that pushes the persona over budget.
                const huge = yield* importSkill(
                  setup.fs,
                  setup.data,
                  "huge-checklist",
                  sizedManifest("HUGE", 40 * 1024),
                )
                const legacy: Herdr.Persona & { engine: "claude" } = {
                  id: "legacy",
                  engine: "claude",
                  rules: "R".repeat(30 * 1024),
                  importedSkills: [huge],
                }
                const team = [
                  { worker: architect, terminalName: architectTerminal },
                  { worker: critic, terminalName: criticTerminal },
                  { worker: legacy, terminalName: legacyTerminal },
                ]
                const peersOf = (id: string) =>
                  team
                    .filter((member) => member.worker.id !== id)
                    .map((member) => ({ ...member, personaRevision: HerdrInstructions.personaRevision(member.worker) }))

                const resolved: Record<string, number> = { architect: 0, critic: 0 }
                const helpers: Record<string, string> = {}
                const baseline =
                  (id: string, task: string) => (context?: { ackInstruction: string; peerSender?: string }) =>
                    Effect.sync(() => {
                      resolved[id]++
                      if (context?.peerSender) helpers[id] = context.peerSender
                      return [
                        `BASELINE_${id.toUpperCase()}`,
                        `HELPER ${context?.peerSender}`,
                        context?.ackInstruction,
                        task,
                      ]
                        .filter(Boolean)
                        .join("\n")
                    })
                const dispatch = (
                  worker: Herdr.Persona & { engine: Herdr.BuiltInCli },
                  terminalName: string,
                  task: string,
                  resolveInitialPrompt: (context?: {
                    ackInstruction: string
                    peerSender?: string
                  }) => Effect.Effect<string, ToolFailure>,
                ) =>
                  HerdrCli.runHc({
                    worker,
                    terminalName,
                    sessionID,
                    mode: "planning",
                    directory: dir.path,
                    personaRevision: HerdrInstructions.personaRevision(worker),
                    resolveInitialPrompt,
                    followupPrompt: task,
                    peers: peersOf(worker.id),
                    global,
                    processes,
                  })
                const hc = (args: string[]) =>
                  processes.run(
                    ChildProcess.make(hcPath!, args, { env: daemon.env, extendEnv: true, stdin: "ignore" }),
                    {
                      timeout: "15 seconds",
                      maxOutputBytes: 512 * 1024,
                      maxErrorBytes: 8 * 1024,
                    },
                  )
                const terminal = (target: string) =>
                  hc(["get", "--json", target]).pipe(
                    Effect.flatMap(AppProcess.requireSuccess),
                    Effect.map((result) => decodeTerminal(result.stdout.toString("utf8"))),
                  )
                const peerSend = (helper: string, target: string, message: string) =>
                  processes
                    .run(ChildProcess.make(helper, [target, message], { extendEnv: true, stdin: "ignore" }), {
                      timeout: "60 seconds",
                      maxOutputBytes: 512 * 1024,
                      maxErrorBytes: 64 * 1024,
                    })
                    .pipe(
                      Effect.map((result) => ({
                        exitCode: result.exitCode,
                        stderr: result.stderr.toString("utf8"),
                      })),
                    )
                const acks = (file: string) => readText(path.join(dir.path, file))
                const peerLines = readText(criticCapture).pipe(
                  Effect.map((text) => text.split("\n").filter((line) => line.includes("PEER_TASK")).length),
                )
                const tokenOf = (info: { address: string; pid: number }, worker: Herdr.Persona) =>
                  `v2:${info.address}:${info.pid}:${HerdrInstructions.personaRevision(worker)}`

                return yield* Effect.gen(function* () {
                  expect(HerdrCli.supportsHc(architect, global, processes)).toBe(true)

                  // The managed helper is a /bin/sh wrapper that runs the JS sender with BUN_BE_BUN=1 and this runtime.
                  const early = yield* HerdrCli.ensurePeerSender({
                    caller: architect.id,
                    sessionID,
                    peers: peersOf(architect.id),
                    global,
                    processes,
                  })
                  const wrapper = yield* readText(early)
                  expect(wrapper.startsWith("#!/bin/sh\n")).toBe(true)
                  expect(wrapper).toContain("BUN_BE_BUN=1")
                  expect(wrapper).toContain(`'${process.execPath}'`)
                  expect(wrapper).toContain(`'${early}.mjs'`)
                  expect((yield* Effect.promise(() => stat(early))).mode & 0o777).toBe(0o700)
                  expect((yield* Effect.promise(() => stat(`${early}.mjs`))).mode & 0o777).toBe(0o700)

                  // Before the coordinator starts critic, hc get exits 3 with a JSON error: the helper refuses,
                  // sends nothing and spawns nothing.
                  const unstarted = yield* hc(["get", "--json", criticTerminal])
                  expect(unstarted.exitCode).toBe(3)
                  expect(unstarted.stdout.toString("utf8") + unstarted.stderr.toString("utf8")).toContain('"error"')
                  const refusedEarly = yield* peerSend(early, critic.id, "PEER_TASK_EARLY")
                  expect(refusedEarly.exitCode).toBe(1)
                  expect(refusedEarly.stderr).toContain("not ready/primed yet")
                  expect((yield* hc(["get", "--json", criticTerminal])).exitCode).toBe(3)
                  expect(yield* readText(criticCapture)).toBe("")

                  // An over-budget teammate is refused on dispatch, never spawned, and refused by the helper.
                  const overBudget = yield* dispatch(legacy, legacyTerminal, "TASK_LEGACY", () =>
                    HerdrCli.persona(legacy, setup.storage),
                  ).pipe(Effect.flip)
                  expect(overBudget.message).toContain("Herdr Settings")
                  expect(overBudget.message).toContain('"legacy"')
                  expect((yield* hc(["get", "--json", legacyTerminal])).exitCode).toBe(3)
                  const refusedLegacy = yield* peerSend(early, legacy.id, "PEER_TASK_LEGACY")
                  expect(refusedLegacy.exitCode).toBe(1)
                  expect(refusedLegacy.stderr).toContain("not ready/primed yet")
                  expect((yield* hc(["get", "--json", legacyTerminal])).exitCode).toBe(3)

                  // Turn 1: both workers are dispatched concurrently; each gets its own helper keyed by its peer table.
                  const [architectFirst, criticFirst] = yield* Effect.all(
                    [
                      dispatch(
                        architect,
                        architectTerminal,
                        "TASK_ONE_ARCHITECT",
                        baseline("architect", "TASK_ONE_ARCHITECT"),
                      ),
                      dispatch(critic, criticTerminal, "TASK_ONE_CRITIC", baseline("critic", "TASK_ONE_CRITIC")),
                    ],
                    { concurrency: "unbounded" },
                  )
                  expect(architectFirst).toContain("DONE_TASK_ONE_ARCHITECT")
                  expect(criticFirst).toContain("DONE_TASK_ONE_CRITIC")
                  expect(resolved).toEqual({ architect: 1, critic: 1 })
                  expect(helpers.architect).toBe(early)
                  expect(helpers.critic).toBeDefined()
                  expect(helpers.critic).not.toBe(helpers.architect)
                  expect(yield* readText(`${helpers.critic}.mjs`)).not.toBe(yield* readText(`${helpers.architect}.mjs`))
                  const architect1 = yield* terminal(architectTerminal)
                  const critic1 = yield* terminal(criticTerminal)
                  ;[
                    { info: architect1, worker: architect },
                    { info: critic1, worker: critic },
                  ].forEach((item) => {
                    expect(item.info.labels["opencode.protocol"]).toBe("v2")
                    expect(item.info.labels["opencode.primed"]).toBe(tokenOf(item.info, item.worker))
                    expect(item.info.labels["opencode.peer_ready"]).toBe(tokenOf(item.info, item.worker))
                  })

                  // Both helpers deliver once both workers are primed, in both directions, after each baseline.
                  const [toCritic, toArchitect] = yield* Effect.all(
                    [
                      peerSend(helpers.architect, critic.id, "PEER_TASK_FROM_ARCHITECT"),
                      peerSend(helpers.critic, architect.id, "PEER_TASK_FROM_CRITIC"),
                    ],
                    { concurrency: "unbounded" },
                  )
                  expect(toCritic.exitCode).toBe(0)
                  expect(toArchitect.exitCode).toBe(0)
                  expect(yield* acks("agy.acks")).toBe("ACK PEER_TASK_FROM_ARCHITECT\n")
                  expect(yield* acks("claude.acks")).toBe("ACK PEER_TASK_FROM_CRITIC\n")
                  const criticReceived = yield* readText(criticCapture)
                  expect(criticReceived.indexOf("BASELINE_CRITIC")).toBeGreaterThanOrEqual(0)
                  expect(criticReceived.indexOf("BASELINE_CRITIC")).toBeLessThan(
                    criticReceived.indexOf("PEER_TASK_FROM_ARCHITECT"),
                  )

                  // Turn 2: both primed workers receive only their task, with no resolver call.
                  const [architectSecond, criticSecond] = yield* Effect.all(
                    [
                      dispatch(architect, architectTerminal, "TASK_TWO_ARCHITECT", baseline("architect", "UNEXPECTED")),
                      dispatch(critic, criticTerminal, "TASK_TWO_CRITIC", baseline("critic", "UNEXPECTED")),
                    ],
                    { concurrency: "unbounded" },
                  )
                  expect(architectSecond).toContain("DONE_TASK_TWO_ARCHITECT")
                  expect(criticSecond).toContain("DONE_TASK_TWO_CRITIC")
                  expect(resolved).toEqual({ architect: 1, critic: 1 })
                  expect((yield* readText(criticCapture)).slice(criticReceived.length)).toBe("TASK_TWO_CRITIC\n")

                  // Respawn critic under the same name without priming: a new address and pid that the helper refuses.
                  yield* hc(["kill", "--json", critic1.address]).pipe(Effect.flatMap(AppProcess.requireSuccess))
                  yield* hc(["rm", "--json", critic1.address]).pipe(Effect.flatMap(AppProcess.requireSuccess))
                  yield* hc([
                    "run",
                    "--bg",
                    "--json",
                    "--name",
                    criticTerminal,
                    "--cwd",
                    dir.path,
                    "--label",
                    `opencode.session=${sessionID}`,
                    "--label",
                    "opencode.worker=critic",
                    "--label",
                    "opencode.mode=planning",
                    "--label",
                    "opencode.protocol=v2",
                    "--",
                    path.join(dir.path, "agy"),
                  ]).pipe(Effect.flatMap(AppProcess.requireSuccess))
                  yield* hc(["wait", "--json", "--timeout", "10", criticTerminal])
                  const respawned = yield* terminal(criticTerminal)
                  expect(respawned.address).not.toBe(critic1.address)
                  expect(respawned.pid).not.toBe(critic1.pid)
                  const linesBefore = yield* peerLines
                  const refusedUnprimed = yield* peerSend(helpers.architect, critic.id, "PEER_TASK_UNPRIMED")
                  expect(refusedUnprimed.exitCode).toBe(1)
                  expect(refusedUnprimed.stderr).toContain("not ready/primed yet")

                  // Labels copied from the earlier incarnation, or written in the pre-v2 format, are refused too.
                  yield* hc([
                    "label",
                    "--json",
                    respawned.address,
                    `opencode.primed=${tokenOf(critic1, critic)}`,
                    `opencode.peer_ready=${tokenOf(critic1, critic)}`,
                  ]).pipe(Effect.flatMap(AppProcess.requireSuccess))
                  expect((yield* peerSend(helpers.architect, critic.id, "PEER_TASK_STALE")).exitCode).toBe(1)
                  const v1 = `${respawned.address}:${respawned.pid}:${HerdrInstructions.personaRevision(critic)}`
                  yield* hc([
                    "label",
                    "--json",
                    respawned.address,
                    `opencode.primed=${v1}`,
                    `opencode.peer_ready=${v1}`,
                  ]).pipe(Effect.flatMap(AppProcess.requireSuccess))
                  expect((yield* peerSend(helpers.architect, critic.id, "PEER_TASK_V1")).exitCode).toBe(1)
                  expect(yield* peerLines).toBe(linesBefore)

                  // The coordinator retires the pre-v2 incarnation and primes a fresh one; the helper then succeeds.
                  expect(
                    yield* dispatch(
                      critic,
                      criticTerminal,
                      "TASK_THREE_CRITIC",
                      baseline("critic", "TASK_THREE_CRITIC"),
                    ),
                  ).toContain("DONE_TASK_THREE_CRITIC")
                  expect(resolved.critic).toBe(2)
                  expect((yield* hc(["get", "--json", respawned.address])).exitCode).toBe(3)
                  const critic2 = yield* terminal(criticTerminal)
                  expect(critic2.address).not.toBe(respawned.address)
                  expect(critic2.labels["opencode.peer_ready"]).toBe(tokenOf(critic2, critic))
                  expect((yield* peerSend(helpers.architect, critic.id, "PEER_TASK_AFTER_PRIMING")).exitCode).toBe(0)

                  // A message that starts with --- is message text, not an option.
                  expect((yield* peerSend(helpers.architect, critic.id, "---PEER_TASK_DASHES")).exitCode).toBe(0)
                  expect(yield* acks("agy.acks")).toBe(
                    "ACK PEER_TASK_FROM_ARCHITECT\nACK PEER_TASK_AFTER_PRIMING\nACK ---PEER_TASK_DASHES\n",
                  )

                  // Live hc workers are discoverable by session label for the API/UI; the over-budget one never started.
                  const listed = yield* daemon.listSession(sessionID)
                  expect(listed.map((item) => item.name).sort()).toEqual([architectTerminal, criticTerminal].sort())

                  // Session cleanup kills both hc terminals.
                  yield* daemon.cleanupSession(sessionID)
                }).pipe(Effect.ensuring(daemon.stop.pipe(Effect.ignore)))
              }),
          ),
        ),
      ),
    120_000,
  )

  it.live(
    "primes each live incarnation once, sends only the task afterwards, and re-primes a respawned worker",
    () =>
      tmpdirScoped().pipe(
        Effect.flatMap((dir) =>
          withEnv(
            { PATH: `${dir.path}${path.delimiter}${path.dirname(hcPath!)}${path.delimiter}${process.env.PATH}` },
            () =>
              Effect.gen(function* () {
                const global = yield* Global.Service
                const processes = yield* AppProcess.Service
                const daemon = HerdrDaemon.make(HerdrDaemon.profilePath(global), global, processes)
                if (!daemon) return yield* Effect.die("Expected HerdrDaemon on POSIX")
                const setup = yield* countedStorage

                // Interactive fake claude: records every line it receives and answers each task with >150 lines,
                // so a later turn cannot find earlier text in the last screenful.
                const capture = path.join(dir.path, "claude.capture")
                yield* writeScript(
                  path.join(dir.path, "claude"),
                  String.raw`#!/bin/sh
printf '\033]7501;state=idle\033\\'
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$0.capture"
  case "$line" in
    TASK_*)
      printf '\033]7501;state=working\033\\'
      i=0
      while [ $i -lt 200 ]; do echo "scrollback $i"; i=$((i + 1)); done
      echo "DONE_$line"
      printf '\033]7501;state=idle\033\\'
      ;;
  esac
done
`,
                )

                const manifest = sizedManifest("ALPHA-SKILL", 63 * 1024)
                const skill = yield* importSkill(setup.fs, setup.data, "alpha-checklist", manifest)
                const alpha = {
                  id: "alpha",
                  engine: "claude" as const,
                  cliModel: "opus",
                  rules: "ALPHA-RULES",
                  importedSkills: [skill],
                }
                const beta = { id: "beta", engine: "claude" as const, rules: "BETA-RULES" }
                const sessionID = Session.ID.make("ses_herdr_hc_priming")
                const terminalName = HerdrSession.terminalName(sessionID, alpha.id)
                const revision = HerdrInstructions.personaRevision(alpha)
                const calls = { resolved: 0 }
                const personaBytes: number[] = []
                const turn = (task: string) =>
                  HerdrCli.runHc({
                    worker: alpha,
                    terminalName,
                    sessionID,
                    mode: "programming",
                    directory: dir.path,
                    personaRevision: revision,
                    resolveInitialPrompt: () =>
                      Effect.sync(() => calls.resolved++).pipe(
                        Effect.andThen(HerdrCli.persona(alpha, setup.storage)),
                        Effect.tap((text) => Effect.sync(() => personaBytes.push(Herdr.personaBytes(text)))),
                        Effect.map((text) => `${text}\n\n${task}`),
                      ),
                    followupPrompt: task,
                    global,
                    processes,
                  })
                const hc = (args: string[]) =>
                  processes
                    .run(ChildProcess.make(hcPath!, args, { env: daemon.env, extendEnv: true, stdin: "ignore" }), {
                      timeout: "5 seconds",
                      maxOutputBytes: 512 * 1024,
                      maxErrorBytes: 8 * 1024,
                    })
                    .pipe(Effect.flatMap(AppProcess.requireSuccess))
                const terminal = hc(["get", "--json", terminalName]).pipe(
                  Effect.map((result) => decodeTerminal(result.stdout.toString("utf8"))),
                )
                const callerScript = path.join(dir.path, "fresh-caller.mjs")
                yield* Effect.promise(() => Bun.write(callerScript, freshCaller()))
                const freshTurn = (task: string) =>
                  processes
                    .run(
                      ChildProcess.make(process.execPath, [callerScript], {
                        cwd: dir.path,
                        env: {
                          HERDR_HC_CALLER: JSON.stringify({
                            worker: alpha,
                            terminalName,
                            sessionID,
                            directory: dir.path,
                            data: setup.data,
                            global,
                            task,
                          }),
                        },
                        extendEnv: true,
                        stdin: "ignore",
                      }),
                      { timeout: "60 seconds", maxOutputBytes: 512 * 1024, maxErrorBytes: 64 * 1024 },
                    )
                    .pipe(
                      Effect.flatMap(AppProcess.requireSuccess),
                      Effect.map((result) => {
                        const line = result.stdout
                          .toString("utf8")
                          .split("\n")
                          .findLast((item) => item.startsWith("HERDR_HC_CALLER "))
                        return decodeCallerResult(line?.slice("HERDR_HC_CALLER ".length) ?? "")
                      }),
                    )
                const received = (from: number) =>
                  readText(capture).pipe(Effect.map((text) => ({ text: text.slice(from), end: text.length })))

                return yield* Effect.gen(function* () {
                  // Turn 1: the baseline carries only this worker's rules and its large imported skill.
                  expect(yield* turn("TASK_ONE")).toContain("DONE_TASK_ONE")
                  expect(calls.resolved).toBe(1)
                  expect(setup.reads).toHaveLength(1)
                  expect(personaBytes[0]).toBeGreaterThan(60 * 1024)
                  expect(personaBytes[0]).toBeLessThanOrEqual(Herdr.maxPersonaBytes)
                  const first = yield* received(0)
                  expect(first.text).toContain("ALPHA-RULES")
                  expect(first.text).toContain(manifest)
                  expect(first.text).not.toContain("BETA-RULES")
                  expect(first.text).not.toContain(beta.rules)
                  expect(first.text.trimEnd().endsWith("TASK_ONE")).toBe(true)
                  const incarnation1 = yield* terminal
                  const token1 = `v2:${incarnation1.address}:${incarnation1.pid}:${revision}`
                  expect(incarnation1.pid).toBeGreaterThan(0)
                  expect(incarnation1.labels["opencode.primed"]).toBe(token1)
                  expect(incarnation1.labels["opencode.protocol"]).toBe("v2")

                  // Turn 2: a fresh caller process, after >150 lines of scrollback, with the hc worker kept alive,
                  // resolves nothing, reads no SKILL.md and sends only the task.
                  const second = yield* freshTurn("TASK_TWO")
                  expect(second.pid).not.toBe(process.pid)
                  expect(second.answer).toContain("DONE_TASK_TWO")
                  expect(second.resolved).toBe(0)
                  expect(second.reads).toBe(0)
                  expect(calls.resolved).toBe(1)
                  expect(setup.reads).toHaveLength(1)
                  const kept = yield* terminal
                  expect(`${kept.address}:${kept.pid}`).toBe(`${incarnation1.address}:${incarnation1.pid}`)
                  const afterSecond = yield* received(first.end)
                  expect(afterSecond.text).toBe("TASK_TWO\n")

                  // A respawned worker under the same name is a new incarnation and receives the baseline again.
                  yield* hc(["kill", "--json", terminalName])
                  expect(yield* turn("TASK_THREE")).toContain("DONE_TASK_THREE")
                  expect(calls.resolved).toBe(2)
                  const third = yield* received(afterSecond.end)
                  expect(third.text).toContain("ALPHA-RULES")
                  expect(third.text.trimEnd().endsWith("TASK_THREE")).toBe(true)
                  const incarnation2 = yield* terminal
                  expect(`${incarnation2.address}:${incarnation2.pid}`).not.toBe(
                    `${incarnation1.address}:${incarnation1.pid}`,
                  )
                  expect(incarnation2.labels["opencode.primed"]).toBe(
                    `v2:${incarnation2.address}:${incarnation2.pid}:${revision}`,
                  )

                  // A label copied from an earlier incarnation is never trusted.
                  yield* hc(["label", "--json", terminalName, `opencode.primed=${token1}`])
                  expect(yield* turn("TASK_FOUR")).toContain("DONE_TASK_FOUR")
                  expect(calls.resolved).toBe(3)
                  const fourth = yield* received(third.end)
                  expect(fourth.text).toContain("ALPHA-RULES")
                  expect((yield* terminal).labels["opencode.primed"]).toBe(
                    `v2:${incarnation2.address}:${incarnation2.pid}:${revision}`,
                  )
                  // Every baseline came from the same cached manifest read.
                  expect(setup.reads).toHaveLength(1)

                  yield* daemon.cleanupSession(sessionID)
                }).pipe(Effect.ensuring(daemon.stop.pipe(Effect.ignore)))
              }),
          ),
        ),
      ),
    60_000,
  )

  it.live(
    "reads and messages a teammate only through its confirmed live incarnation",
    () =>
      tmpdirScoped().pipe(
        Effect.flatMap((dir) =>
          withEnv(
            { PATH: `${dir.path}${path.delimiter}${path.dirname(hcPath!)}${path.delimiter}${process.env.PATH}` },
            () =>
              Effect.gen(function* () {
                const global = yield* Global.Service
                const processes = yield* AppProcess.Service
                const daemon = HerdrDaemon.make(HerdrDaemon.profilePath(global), global, processes)
                if (!daemon) return yield* Effect.die("Expected HerdrDaemon on POSIX")

                const sessionID = Session.ID.make("ses_herdr_hc_peer_read")
                const criticTerminal = HerdrSession.terminalName(sessionID, "critic")
                yield* writeScript(path.join(dir.path, "agy"), recipientScript("CRITIC"))
                const architect = { id: "architect", engine: "claude" as const }
                const critic = { id: "critic", engine: "antigravity" as const, rules: "CRITIC-RULES" }
                const revision = HerdrInstructions.personaRevision(critic)
                const hc = (args: string[]) =>
                  processes.run(
                    ChildProcess.make(hcPath!, args, { env: daemon.env, extendEnv: true, stdin: "ignore" }),
                    { timeout: "15 seconds", maxOutputBytes: 512 * 1024, maxErrorBytes: 8 * 1024 },
                  )
                const terminal = (target: string) =>
                  hc(["get", "--json", target]).pipe(
                    Effect.flatMap(AppProcess.requireSuccess),
                    Effect.map((result) => decodeTerminal(result.stdout.toString("utf8"))),
                  )
                const sendPeer = (message: string) =>
                  HerdrCli.sendPeer({
                    worker: critic,
                    terminalName: criticTerminal,
                    sessionID,
                    directory: dir.path,
                    personaRevision: revision,
                    message,
                    global,
                    processes,
                  })
                const peerRead = (helper: string) =>
                  processes
                    .run(ChildProcess.make(helper, ["--read", critic.id], { extendEnv: true, stdin: "ignore" }), {
                      timeout: "60 seconds",
                      maxOutputBytes: 512 * 1024,
                      maxErrorBytes: 64 * 1024,
                    })
                    .pipe(
                      Effect.map((result) => ({
                        exitCode: result.exitCode,
                        stdout: result.stdout.toString("utf8"),
                        stderr: result.stderr.toString("utf8"),
                      })),
                    )
                const capture = readText(path.join(dir.path, "agy.capture"))

                return yield* Effect.gen(function* () {
                  const helper = yield* HerdrCli.ensurePeerSender({
                    caller: architect.id,
                    sessionID,
                    peers: [{ worker: critic, terminalName: criticTerminal, personaRevision: revision }],
                    global,
                    processes,
                  })

                  // Unstarted: both the helper's read and sendPeer refuse, and neither starts the terminal.
                  const unstartedRead = yield* peerRead(helper)
                  expect(unstartedRead.exitCode).toBe(1)
                  expect(unstartedRead.stderr).toContain("not ready/primed yet")
                  const unstartedSend = yield* sendPeer("PEER_TASK_UNSTARTED").pipe(Effect.flip)
                  expect(unstartedSend.message).toContain("critic (" + criticTerminal + ") is not ready/primed yet")
                  expect((yield* hc(["get", "--json", criticTerminal])).exitCode).toBe(3)
                  expect(yield* capture).toBe("")

                  // The coordinator primes critic; then sendPeer delivers only the task and the helper reads it.
                  const primed = yield* HerdrCli.runHc({
                    worker: critic,
                    terminalName: criticTerminal,
                    sessionID,
                    mode: "planning",
                    directory: dir.path,
                    personaRevision: revision,
                    resolveInitialPrompt: (context) =>
                      Effect.succeed(["BASELINE_CRITIC", context?.ackInstruction, "TASK_ONE"].join("\n")),
                    followupPrompt: "TASK_ONE",
                    global,
                    processes,
                  })
                  expect(primed).toContain("DONE_TASK_ONE")
                  const incarnation = yield* terminal(criticTerminal)
                  expect(incarnation.labels["opencode.peer_ready"]).toBe(
                    `v2:${incarnation.address}:${incarnation.pid}:${revision}`,
                  )
                  const before = (yield* capture).length
                  const answer = yield* sendPeer("PEER_TASK_VIA_SEND_PEER")
                  expect(answer).toContain("CRITIC_PEER_ACK")
                  expect(answer).not.toContain('"started"')
                  expect((yield* capture).slice(before)).toBe("PEER_TASK_VIA_SEND_PEER\n")
                  expect(yield* readText(path.join(dir.path, "agy.acks"))).toBe("ACK PEER_TASK_VIA_SEND_PEER\n")
                  const labels = (yield* terminal(criticTerminal)).labels
                  expect(labels).toEqual(incarnation.labels)

                  const read = yield* peerRead(helper)
                  expect(read.exitCode).toBe(0)
                  expect(read.stdout).toContain("CRITIC_PEER_ACK")
                  expect(read.stdout.trimStart().startsWith("{")).toBe(false)

                  // A same-name respawn without priming is neither read nor messaged.
                  yield* hc(["kill", "--json", incarnation.address]).pipe(Effect.flatMap(AppProcess.requireSuccess))
                  yield* hc(["rm", "--json", incarnation.address]).pipe(Effect.flatMap(AppProcess.requireSuccess))
                  yield* hc([
                    "run",
                    "--bg",
                    "--json",
                    "--name",
                    criticTerminal,
                    "--cwd",
                    dir.path,
                    "--label",
                    `opencode.session=${sessionID}`,
                    "--label",
                    "opencode.worker=critic",
                    "--label",
                    "opencode.protocol=v2",
                    "--label",
                    `opencode.primed=${incarnation.labels["opencode.primed"]}`,
                    "--label",
                    `opencode.peer_ready=${incarnation.labels["opencode.peer_ready"]}`,
                    "--",
                    path.join(dir.path, "agy"),
                  ]).pipe(Effect.flatMap(AppProcess.requireSuccess))
                  yield* hc(["wait", "--json", "--timeout", "10", criticTerminal])
                  const respawned = yield* terminal(criticTerminal)
                  expect(respawned.address).not.toBe(incarnation.address)
                  const afterRespawn = (yield* capture).length
                  const staleRead = yield* peerRead(helper)
                  expect(staleRead.exitCode).toBe(1)
                  expect(staleRead.stderr).toContain("not ready/primed yet")
                  expect((yield* sendPeer("PEER_TASK_STALE").pipe(Effect.flip)).message).toContain(
                    "not ready/primed yet",
                  )
                  expect((yield* capture).length).toBe(afterRespawn)
                  expect((yield* terminal(criticTerminal)).labels).toEqual(respawned.labels)

                  yield* daemon.cleanupSession(sessionID)
                }).pipe(Effect.ensuring(daemon.stop.pipe(Effect.ignore)))
              }),
          ),
        ),
      ),
    60_000,
  )

  it.live(
    "never starts the managed core from peer lookups on a cold profile or a stale socket",
    () =>
      tmpdirScoped().pipe(
        Effect.flatMap((dir) =>
          withEnv(
            { PATH: `${dir.path}${path.delimiter}${path.dirname(hcPath!)}${path.delimiter}${process.env.PATH}` },
            () =>
              Effect.gen(function* () {
                const global = yield* Global.Service
                const processes = yield* AppProcess.Service
                const daemon = HerdrDaemon.make(HerdrDaemon.profilePath(global), global, processes)
                if (!daemon) return yield* Effect.die("Expected HerdrDaemon on POSIX")

                const sessionID = Session.ID.make("ses_herdr_hc_cold_peer")
                const criticTerminal = HerdrSession.terminalName(sessionID, "critic")
                yield* writeScript(path.join(dir.path, "agy"), recipientScript("CRITIC"))
                const architect = { id: "architect", engine: "claude" as const }
                const critic = { id: "critic", engine: "antigravity" as const, rules: "CRITIC-RULES" }
                const revision = HerdrInstructions.personaRevision(critic)
                const refusal =
                  "Herdr teammate critic (" +
                  criticTerminal +
                  ") is not ready/primed yet: its terminal is not running. Ask the coordinator to assign it work or retry once ready."
                const socketPath = daemon.env.HC_SOCKET
                const socketDirectory = path.dirname(socketPath)
                const staleSibling = path.join(socketDirectory, "stale-fixture.sock")
                const fixture: { server?: net.Server; directory?: string } = {}

                // Probes the socket path without any hc command, which could autostart the core.
                const socketError = Effect.promise(() =>
                  lstat(socketPath).then(
                    () => "EXISTS",
                    (error: NodeJS.ErrnoException) => error.code ?? error.message,
                  ),
                )
                const isSocket = Effect.promise(() =>
                  lstat(socketPath).then(
                    (info) => info.isSocket(),
                    () => false,
                  ),
                )
                const connectCode = Effect.promise(
                  () =>
                    new Promise<string>((resolve) => {
                      const socket = net.createConnection(socketPath)
                      socket.once("connect", () => {
                        socket.destroy()
                        resolve("CONNECTED")
                      })
                      socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message))
                    }),
                )
                const hc = (args: string[]) =>
                  processes.run(
                    ChildProcess.make(hcPath!, args, { env: daemon.env, extendEnv: true, stdin: "ignore" }),
                    { timeout: "15 seconds", maxOutputBytes: 512 * 1024, maxErrorBytes: 8 * 1024 },
                  )
                const terminal = (target: string) =>
                  hc(["get", "--json", target]).pipe(
                    Effect.flatMap(AppProcess.requireSuccess),
                    Effect.map((result) => decodeTerminal(result.stdout.toString("utf8"))),
                  )
                const sendPeer = (message: string) =>
                  HerdrCli.sendPeer({
                    worker: critic,
                    terminalName: criticTerminal,
                    sessionID,
                    directory: dir.path,
                    personaRevision: revision,
                    message,
                    global,
                    processes,
                  })
                const runHelper = (helper: string, args: string[]) =>
                  processes
                    .run(ChildProcess.make(helper, args, { extendEnv: true, stdin: "ignore" }), {
                      timeout: "60 seconds",
                      maxOutputBytes: 512 * 1024,
                      maxErrorBytes: 64 * 1024,
                    })
                    .pipe(
                      Effect.map((result) => ({
                        exitCode: result.exitCode,
                        stdout: result.stdout.toString("utf8"),
                        stderr: result.stderr.toString("utf8"),
                      })),
                    )
                const capture = readText(path.join(dir.path, "agy.capture"))
                // Strict order, also after a failed assertion: the fixture server, then the managed core while
                // HC_SOCKET still exists (stop returns early without it), then the fixture files.
                const cleanup = Effect.promise(
                  () =>
                    new Promise<void>((resolve) => {
                      const server = fixture.server
                      fixture.server = undefined
                      if (!server?.listening) return resolve()
                      server.close(() => resolve())
                    }),
                ).pipe(
                  Effect.andThen(daemon.stop.pipe(Effect.ignore)),
                  Effect.andThen(
                    Effect.promise(async () => {
                      await rm(staleSibling, { force: true })
                      if (fixture.directory) await rm(fixture.directory, { recursive: true, force: true })
                    }),
                  ),
                )

                return yield* Effect.gen(function* () {
                  // Cold profile: no socket and no socket directory.
                  expect(yield* socketError).toBe("ENOENT")
                  const helper = yield* HerdrCli.ensurePeerSender({
                    caller: architect.id,
                    sessionID,
                    peers: [{ worker: critic, terminalName: criticTerminal, personaRevision: revision }],
                    global,
                    processes,
                  })
                  expect(yield* socketError).toBe("ENOENT")

                  const coldSend = yield* sendPeer("PEER_TASK_COLD_SEND_PEER").pipe(Effect.flip)
                  expect(coldSend).toBeInstanceOf(ToolFailure)
                  expect(coldSend.message).toBe(refusal)
                  expect(yield* socketError).toBe("ENOENT")

                  const coldHelperSend = yield* runHelper(helper, [critic.id, "COLD_PEER_MSG"])
                  expect(coldHelperSend.stderr.trim()).toBe(refusal)
                  expect(coldHelperSend.exitCode).toBe(1)
                  expect(yield* socketError).toBe("ENOENT")

                  const coldHelperRead = yield* runHelper(helper, ["--read", critic.id])
                  expect(coldHelperRead.stderr.trim()).toBe(refusal)
                  expect(coldHelperRead.exitCode).toBe(1)
                  expect(coldHelperRead.stdout).toBe("")
                  expect(yield* socketError).toBe("ENOENT")
                  expect(yield* capture).toBe("")

                  // Stale socket: a socket file that nothing listens on, in the private directory start() expects.
                  fixture.directory = yield* Effect.promise(() =>
                    mkdir(socketDirectory, { mode: 0o700, recursive: true }),
                  )
                  const server = net.createServer()
                  fixture.server = server
                  yield* Effect.promise(
                    () =>
                      new Promise<void>((resolve, reject) => {
                        server.once("error", reject)
                        server.listen(staleSibling, () => resolve())
                      }),
                  )
                  yield* Effect.promise(() => rename(staleSibling, socketPath))
                  yield* Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve())))
                  fixture.server = undefined
                  expect(yield* isSocket).toBe(true)
                  expect(yield* connectCode).toBe("ECONNREFUSED")

                  const staleSend = yield* sendPeer("PEER_TASK_STALE_SEND_PEER").pipe(Effect.flip)
                  expect(staleSend).toBeInstanceOf(ToolFailure)
                  expect(staleSend.message).toBe(refusal)
                  expect(yield* connectCode).toBe("ECONNREFUSED")

                  const staleHelperSend = yield* runHelper(helper, [critic.id, "STALE_PEER_MSG"])
                  expect(staleHelperSend.stderr.trim()).toBe(refusal)
                  expect(staleHelperSend.exitCode).toBe(1)
                  expect(yield* connectCode).toBe("ECONNREFUSED")

                  const staleHelperRead = yield* runHelper(helper, ["--read", critic.id])
                  expect(staleHelperRead.stderr.trim()).toBe(refusal)
                  expect(staleHelperRead.exitCode).toBe(1)
                  expect(staleHelperRead.stdout).toBe("")
                  expect(yield* connectCode).toBe("ECONNREFUSED")
                  expect(yield* capture).toBe("")
                  yield* Effect.promise(() => rm(socketPath, { force: true }))

                  // Warm: only the coordinator starts the core; the same cold-written helper then works.
                  const primed = yield* HerdrCli.runHc({
                    worker: critic,
                    terminalName: criticTerminal,
                    sessionID,
                    mode: "planning",
                    directory: dir.path,
                    personaRevision: revision,
                    resolveInitialPrompt: (context) =>
                      Effect.succeed(["BASELINE_CRITIC", context?.ackInstruction, "TASK_ONE"].join("\n")),
                    followupPrompt: "TASK_ONE",
                    global,
                    processes,
                  })
                  expect(primed).toContain("DONE_TASK_ONE")
                  expect(yield* isSocket).toBe(true)
                  expect(yield* connectCode).toBe("CONNECTED")
                  const labels = (yield* terminal(criticTerminal)).labels

                  const beforeHelper = (yield* capture).length
                  const warmHelperSend = yield* runHelper(helper, [critic.id, "WARM_HELPER_MSG"])
                  expect(warmHelperSend.exitCode).toBe(0)
                  expect((yield* capture).slice(beforeHelper)).toBe("WARM_HELPER_MSG\n")

                  const warmHelperRead = yield* runHelper(helper, ["--read", critic.id])
                  expect(warmHelperRead.exitCode).toBe(0)
                  expect(warmHelperRead.stdout).toContain("CRITIC_PEER_ACK")
                  expect(warmHelperRead.stdout.trimStart().startsWith("{")).toBe(false)

                  const beforeSendPeer = (yield* capture).length
                  const answer = yield* sendPeer("WARM_SEND_PEER")
                  expect(answer).toContain("CRITIC_PEER_ACK")
                  expect((yield* capture).slice(beforeSendPeer)).toBe("WARM_SEND_PEER\n")
                  expect(yield* readText(path.join(dir.path, "agy.acks"))).toBe(
                    "ACK WARM_HELPER_MSG\nACK WARM_SEND_PEER\n",
                  )
                  const after = (yield* terminal(criticTerminal)).labels
                  expect(after["opencode.primed"]).toBe(labels["opencode.primed"])
                  expect(after["opencode.peer_ready"]).toBe(labels["opencode.peer_ready"])
                  expect(after).toEqual(labels)

                  yield* daemon.cleanupSession(sessionID)
                }).pipe(Effect.ensuring(cleanup))
              }),
          ),
        ),
      ),
    60_000,
  )

  it.live(
    "runs two long worker IDs that share a prefix side by side, each with its own verbatim persona",
    () =>
      tmpdirScoped().pipe(
        Effect.flatMap((dir) =>
          withEnv(
            { PATH: `${dir.path}${path.delimiter}${path.dirname(hcPath!)}${path.delimiter}${process.env.PATH}` },
            () =>
              Effect.gen(function* () {
                const global = yield* Global.Service
                const processes = yield* AppProcess.Service
                const daemon = HerdrDaemon.make(HerdrDaemon.profilePath(global), global, processes)
                if (!daemon) return yield* Effect.die("Expected HerdrDaemon on POSIX")
                const setup = yield* countedStorage

                yield* writeScript(path.join(dir.path, "claude"), recipientScript("ONE"))
                yield* writeScript(path.join(dir.path, "agy"), recipientScript("TWO"))
                // Under the earlier prefix-and-truncate names both IDs mapped to one terminal.
                const one = {
                  ...decodePersona({
                    id: "aaaaaaaaabbbbbbbbbccccccc-one",
                    engine: "claude",
                    rules: "    BASELINE_ONE ONE-RULES indented\n  - one rule  \n",
                    skills: "  ONE-SKILLS item   \n",
                  }),
                  engine: "claude" as const,
                }
                const two = {
                  ...decodePersona({
                    id: "aaaaaaaaabbbbbbbbbccccccc-two",
                    engine: "antigravity",
                    rules: "  BASELINE_TWO TWO-RULES  \n      nested two rule\n",
                    skills: "      TWO-SKILLS code block  \n",
                  }),
                  engine: "antigravity" as const,
                }
                const sessionID = Session.ID.make("ses_herdr_hc_long_ids")
                const names = {
                  [one.id]: HerdrSession.terminalName(sessionID, one.id),
                  [two.id]: HerdrSession.terminalName(sessionID, two.id),
                }
                const team = [one, two]
                const peersOf = (id: string) =>
                  team
                    .filter((worker) => worker.id !== id)
                    .map((worker) => ({
                      worker,
                      terminalName: names[worker.id],
                      personaRevision: HerdrInstructions.personaRevision(worker),
                    }))
                const resolved = { [one.id]: 0, [two.id]: 0 }
                const helpers: Record<string, string> = {}
                const baseline =
                  (worker: Herdr.Persona, task: string) =>
                  (context?: { ackInstruction: string; peerSender?: string }) =>
                    Effect.sync(() => {
                      resolved[worker.id]++
                      if (context?.peerSender) helpers[worker.id] = context.peerSender
                    }).pipe(
                      Effect.andThen(HerdrCli.persona(worker, setup.storage)),
                      Effect.map((text) => [text, context?.ackInstruction, task].filter(Boolean).join("\n")),
                    )
                const dispatch = (worker: Herdr.Persona & { engine: Herdr.BuiltInCli }, task: string) =>
                  HerdrCli.runHc({
                    worker,
                    terminalName: names[worker.id],
                    sessionID,
                    mode: "programming",
                    directory: dir.path,
                    personaRevision: HerdrInstructions.personaRevision(worker),
                    resolveInitialPrompt: baseline(worker, task),
                    followupPrompt: task,
                    peers: peersOf(worker.id),
                    global,
                    processes,
                  })
                const terminal = (target: string) =>
                  processes
                    .run(
                      ChildProcess.make(hcPath!, ["get", "--json", target], {
                        env: daemon.env,
                        extendEnv: true,
                        stdin: "ignore",
                      }),
                      { timeout: "15 seconds", maxOutputBytes: 512 * 1024, maxErrorBytes: 8 * 1024 },
                    )
                    .pipe(
                      Effect.flatMap(AppProcess.requireSuccess),
                      Effect.map((result) => decodeTerminal(result.stdout.toString("utf8"))),
                    )
                const helper = (file: string, args: string[]) =>
                  processes
                    .run(ChildProcess.make(file, args, { extendEnv: true, stdin: "ignore" }), {
                      timeout: "60 seconds",
                      maxOutputBytes: 512 * 1024,
                      maxErrorBytes: 64 * 1024,
                    })
                    .pipe(
                      Effect.map((result) => ({
                        exitCode: result.exitCode,
                        stdout: result.stdout.toString("utf8"),
                        stderr: result.stderr.toString("utf8"),
                      })),
                    )
                const capture = { [one.id]: "claude.capture", [two.id]: "agy.capture" }
                const received = (worker: Herdr.Persona) => readText(path.join(dir.path, capture[worker.id]))

                return yield* Effect.gen(function* () {
                  expect(names[one.id]).not.toBe(names[two.id])
                  expect(names[one.id]).toMatch(/^aaaaaaaaabb_[0-9a-f]{20}$/)
                  expect(names[two.id]).toMatch(/^aaaaaaaaabb_[0-9a-f]{20}$/)

                  // Both start concurrently in one session, each under its own underscore name.
                  const [oneFirst, twoFirst] = yield* Effect.all(
                    [dispatch(one, "TASK_FIRST_ONE"), dispatch(two, "TASK_FIRST_TWO")],
                    {
                      concurrency: "unbounded",
                    },
                  )
                  expect(oneFirst).toContain("DONE_TASK_FIRST_ONE")
                  expect(twoFirst).toContain("DONE_TASK_FIRST_TWO")
                  expect(resolved).toEqual({ [one.id]: 1, [two.id]: 1 })
                  const oneInfo = yield* terminal(names[one.id])
                  const twoInfo = yield* terminal(names[two.id])
                  expect(oneInfo.address).not.toBe(twoInfo.address)
                  expect(oneInfo.labels["opencode.worker"]).toBe(one.id)
                  expect(twoInfo.labels["opencode.worker"]).toBe(two.id)
                  expect(oneInfo.labels["opencode.session"]).toBe(sessionID)
                  expect(twoInfo.labels["opencode.session"]).toBe(sessionID)

                  // Each baseline carries its own unstripped Rules and Skills blocks and none of the other's.
                  const oneReceived = yield* received(one)
                  const twoReceived = yield* received(two)
                  expect(oneReceived).toContain(`Rules:\n${one.rules}`)
                  expect(oneReceived).toContain(`Skills:\n${one.skills}`)
                  expect(twoReceived).toContain(`Rules:\n${two.rules}`)
                  expect(twoReceived).toContain(`Skills:\n${two.skills}`)
                  expect(oneReceived).not.toMatch(/TWO-RULES|TWO-SKILLS|BASELINE_TWO/)
                  expect(twoReceived).not.toMatch(/ONE-RULES|ONE-SKILLS|BASELINE_ONE/)

                  // A second assignment delivers only the task, without resolving the persona again.
                  const [oneSecond, twoSecond] = yield* Effect.all(
                    [dispatch(one, "TASK_SECOND_ONE"), dispatch(two, "TASK_SECOND_TWO")],
                    { concurrency: "unbounded" },
                  )
                  expect(oneSecond).toContain("DONE_TASK_SECOND_ONE")
                  expect(twoSecond).toContain("DONE_TASK_SECOND_TWO")
                  expect(resolved).toEqual({ [one.id]: 1, [two.id]: 1 })
                  expect((yield* received(one)).slice(oneReceived.length)).toBe("TASK_SECOND_ONE\n")
                  expect((yield* received(two)).slice(twoReceived.length)).toBe("TASK_SECOND_TWO\n")

                  // Each worker's real helper reaches the other in both directions and reads its screen by worker ID.
                  expect(helpers[one.id]).toBeDefined()
                  expect(helpers[two.id]).toBeDefined()
                  const [toTwo, toOne] = yield* Effect.all(
                    [
                      helper(helpers[one.id], [two.id, "PEER_TASK_FROM_ONE"]),
                      helper(helpers[two.id], [one.id, "PEER_TASK_FROM_TWO"]),
                    ],
                    { concurrency: "unbounded" },
                  )
                  expect(toTwo.exitCode).toBe(0)
                  expect(toOne.exitCode).toBe(0)
                  expect(yield* readText(path.join(dir.path, "agy.acks"))).toBe("ACK PEER_TASK_FROM_ONE\n")
                  expect(yield* readText(path.join(dir.path, "claude.acks"))).toBe("ACK PEER_TASK_FROM_TWO\n")
                  const readTwo = yield* helper(helpers[one.id], ["--read", two.id])
                  const readOne = yield* helper(helpers[two.id], ["--read", one.id])
                  expect(readTwo.exitCode).toBe(0)
                  expect(readOne.exitCode).toBe(0)
                  expect(readTwo.stdout).toContain("TWO_PEER_ACK")
                  expect(readTwo.stdout).toContain("DONE_TASK_SECOND_TWO")
                  expect(readTwo.stdout).not.toMatch(/ONE_PEER_ACK|DONE_TASK_SECOND_ONE/)
                  expect(readOne.stdout).toContain("ONE_PEER_ACK")
                  expect(readOne.stdout).toContain("DONE_TASK_SECOND_ONE")
                  expect(readOne.stdout).not.toMatch(/TWO_PEER_ACK|DONE_TASK_SECOND_TWO/)

                  const listed = yield* daemon.listSession(sessionID)
                  expect(listed.map((item) => item.name).sort()).toEqual([names[one.id], names[two.id]].sort())
                  yield* daemon.cleanupSession(sessionID)
                }).pipe(Effect.ensuring(daemon.stop.pipe(Effect.ignore)))
              }),
          ),
        ),
      ),
    120_000,
  )

  it.live(
    "retires every owned earlier-name incarnation by address and never touches a terminal it does not own",
    () =>
      tmpdirScoped().pipe(
        Effect.flatMap((dir) =>
          withEnv(
            { PATH: `${dir.path}${path.delimiter}${path.dirname(hcPath!)}${path.delimiter}${process.env.PATH}` },
            () =>
              Effect.gen(function* () {
                const global = yield* Global.Service
                const processes = yield* AppProcess.Service
                const daemon = HerdrDaemon.make(HerdrDaemon.profilePath(global), global, processes)
                if (!daemon) return yield* Effect.die("Expected HerdrDaemon on POSIX")
                const setup = yield* countedStorage
                const skill = yield* importSkill(setup.fs, setup.data, "review-checklist", "# Review\nCheck it.\n")

                const sessionID = Session.ID.make("ses_herdr_hc_migration")
                const activation = randomUUID()
                const reviewer: Herdr.Persona & { engine: "claude" } = {
                  id: "reviewer",
                  engine: "claude",
                  rules: "REVIEWER-RULES",
                  importedSkills: [skill],
                }
                const auditor: Herdr.Persona & { engine: "claude" } = { id: "auditor", engine: "claude" }
                const scout: Herdr.Persona & { engine: "claude" } = { id: "scout", engine: "claude" }
                const reviewerTerminal = HerdrSession.terminalName(sessionID, reviewer.id, activation, 3)
                const auditorTerminal = HerdrSession.terminalName(sessionID, auditor.id, undefined, 0)
                const scoutTerminal = HerdrSession.terminalName(sessionID, scout.id)
                // Historical names, written out independently of HerdrSession.terminalName: the archived six-hex N1
                // name of the F-1 incident and the N0 `opencode-<worker>` name.
                const n1 = (
                  createHash("sha256").update([sessionID, activation, 3].join("\0")).digest("hex").slice(0, 6) +
                  "-" +
                  reviewer.id
                ).slice(0, 32)
                expect(n1).toMatch(/^[0-9a-f]{6}-reviewer$/)
                expect(n1).not.toBe(reviewerTerminal)
                yield* writeScript(path.join(dir.path, "claude"), recipientScript("MIGRATION"))
                // Earlier incarnations and protected siblings run this; nothing may ever be typed into them.
                const stray = path.join(dir.path, "stray")
                yield* writeScript(
                  stray,
                  `#!/bin/sh\nwhile IFS= read -r line; do printf '%s\\n' "$line" >> "$0.capture"; done\n`,
                )
                const capture = path.join(dir.path, "claude.capture")

                const hc = (args: string[]) =>
                  processes.run(
                    ChildProcess.make(hcPath!, args, { env: daemon.env, extendEnv: true, stdin: "ignore" }),
                    { timeout: "15 seconds", maxOutputBytes: 512 * 1024, maxErrorBytes: 8 * 1024 },
                  )
                const terminal = (target: string) =>
                  hc(["get", "--json", target]).pipe(
                    Effect.flatMap(AppProcess.requireSuccess),
                    Effect.flatMap((result) => Effect.try(() => decodeTerminal(result.stdout.toString("utf8")))),
                    Effect.retry({ times: 20, schedule: Schedule.spaced("100 millis") }),
                    Effect.orDie,
                  )
                const gone = (address: string) => hc(["get", "--json", address]).pipe(Effect.map((r) => r.exitCode))
                const labelsOf = (owner: { worker: string; session?: string; activation?: string; epoch?: string }) => [
                  `opencode.session=${owner.session ?? sessionID}`,
                  `opencode.worker=${owner.worker}`,
                  ...(owner.activation !== undefined ? [`opencode.activation=${owner.activation}`] : []),
                  ...(owner.epoch !== undefined ? [`opencode.epoch=${owner.epoch}`] : []),
                ]
                // Starts a terminal under `name` carrying `labels` and returns its live address and pid.
                const seed = (name: string, labels: ReadonlyArray<string>) =>
                  Effect.gen(function* () {
                    yield* hc([
                      "run",
                      "--bg",
                      "--json",
                      "--name",
                      name,
                      "--cwd",
                      dir.path,
                      ...labels.flatMap((label) => ["--label", label]),
                      "--",
                      stray,
                    ]).pipe(Effect.flatMap(AppProcess.requireSuccess))
                    return yield* terminal(name)
                  })
                const tokenOf = (info: { address: string; pid: number }, worker: Herdr.Persona) =>
                  `v2:${info.address}:${info.pid}:${HerdrInstructions.personaRevision(worker)}`
                const resolved = { count: 0 }
                const baseline =
                  (worker: Herdr.Persona, task: string) =>
                  (context?: { ackInstruction: string; peerSender?: string }) =>
                    Effect.sync(() => resolved.count++).pipe(
                      Effect.andThen(HerdrCli.persona(worker, setup.storage)),
                      Effect.map((personal) =>
                        [`BASELINE_${worker.id.toUpperCase()}`, personal, context?.ackInstruction, task]
                          .filter(Boolean)
                          .join("\n"),
                      ),
                    )
                const dispatch = (input: {
                  worker: Herdr.Persona & { engine: "claude" }
                  terminalName: string
                  activation?: string
                  epoch?: number
                  task: string
                  resolveInitialPrompt?: (context?: {
                    ackInstruction: string
                    peerSender?: string
                  }) => Effect.Effect<string, ToolFailure>
                }) =>
                  HerdrCli.runHc({
                    worker: input.worker,
                    terminalName: input.terminalName,
                    sessionID,
                    activation: input.activation,
                    epoch: input.epoch,
                    mode: "programming",
                    directory: dir.path,
                    personaRevision: HerdrInstructions.personaRevision(input.worker),
                    resolveInitialPrompt: input.resolveInitialPrompt ?? baseline(input.worker, input.task),
                    followupPrompt: input.task,
                    global,
                    processes,
                  })
                // Each protected sibling must stay the same live process.
                const expectUntouched = (items: ReadonlyArray<{ address: string; pid: number }>) =>
                  Effect.forEach(
                    items,
                    (item) =>
                      Effect.gen(function* () {
                        const now = yield* terminal(item.address)
                        expect(now.address).toBe(item.address)
                        expect(now.pid).toBe(item.pid)
                        const raw = yield* hc(["get", "--json", item.address]).pipe(
                          Effect.flatMap(AppProcess.requireSuccess),
                        )
                        expect(raw.stdout.toString("utf8")).toContain('"state":"live"')
                      }),
                    { discard: true },
                  )

                return yield* Effect.gen(function* () {
                  const reviewerOwner = { worker: reviewer.id, activation, epoch: "3" }
                  // Owned earlier incarnations of reviewer, one per label version, under historical and other names.
                  const l0 = yield* seed(n1, labelsOf(reviewerOwner))
                  const l1 = yield* seed("reviewer-l1", [...labelsOf(reviewerOwner), "opencode.mode=programming"])
                  const l2 = yield* seed("opencode-reviewer", [
                    ...labelsOf(reviewerOwner),
                    `opencode.primed=t1:4242:${HerdrInstructions.personaRevision(reviewer)}`,
                  ])
                  const l3 = yield* seed("reviewer-l3", [...labelsOf(reviewerOwner), "opencode.protocol=v2"])
                  yield* hc([
                    "label",
                    "--json",
                    l3.address,
                    `opencode.primed=${tokenOf(l3, reviewer)}`,
                    `opencode.peer_ready=${tokenOf(l3, reviewer)}`,
                  ]).pipe(Effect.flatMap(AppProcess.requireSuccess))
                  const owned = [l0, l1, l2, l3]
                  // Live siblings that differ from reviewer's ownership in exactly one field.
                  const siblings = yield* Effect.forEach(
                    [
                      { name: "sib-session", owner: { ...reviewerOwner, session: "ses_herdr_hc_elsewhere" } },
                      { name: "sib-worker", owner: { ...reviewerOwner, worker: "reviewer-2" } },
                      { name: "sib-activation", owner: { ...reviewerOwner, activation: randomUUID() } },
                      { name: "sib-no-activation", owner: { ...reviewerOwner, activation: undefined } },
                      { name: "sib-epoch", owner: { ...reviewerOwner, epoch: "4" } },
                      { name: "sib-no-epoch", owner: { ...reviewerOwner, epoch: undefined } },
                      { name: "sib-epoch-zero", owner: { ...reviewerOwner, epoch: "0" } },
                    ],
                    (item) => seed(item.name, labelsOf(item.owner)),
                  )

                  // An over-budget persona fails before anything is listed, retired, started or sent.
                  const oversized = {
                    ...reviewer,
                    rules: "R".repeat(30 * 1024),
                    importedSkills: [
                      yield* importSkill(setup.fs, setup.data, "huge-checklist", sizedManifest("HUGE", 40 * 1024)),
                    ],
                  }
                  const overBudget = yield* dispatch({
                    worker: reviewer,
                    terminalName: reviewerTerminal,
                    activation,
                    epoch: 3,
                    task: "TASK_OVER_BUDGET",
                    resolveInitialPrompt: () => HerdrCli.persona(oversized, setup.storage),
                  }).pipe(Effect.flip)
                  expect(overBudget.message).toContain("Herdr Settings")
                  yield* expectUntouched([...owned, ...siblings])
                  expect(yield* gone(reviewerTerminal)).toBe(3)

                  // The coordinator retires every owned incarnation by address and primes only the canonical one.
                  expect(
                    yield* dispatch({
                      worker: reviewer,
                      terminalName: reviewerTerminal,
                      activation,
                      epoch: 3,
                      task: "TASK_ONE_REVIEWER",
                    }),
                  ).toContain("DONE_TASK_ONE_REVIEWER")
                  expect(resolved.count).toBe(1)
                  expect(yield* Effect.forEach(owned, (item) => gone(item.address))).toEqual([3, 3, 3, 3])
                  yield* expectUntouched(siblings)
                  const canonical = yield* terminal(reviewerTerminal)
                  expect(owned.map((item) => item.address)).not.toContain(canonical.address)
                  expect(canonical.labels["opencode.protocol"]).toBe("v2")
                  expect(canonical.labels["opencode.primed"]).toBe(tokenOf(canonical, reviewer))
                  expect(canonical.labels["opencode.peer_ready"]).toBe(tokenOf(canonical, reviewer))
                  const received = yield* readText(capture)
                  expect(received).toContain("BASELINE_REVIEWER")
                  expect(yield* readText(`${stray}.capture`)).toBe("")

                  // Dual incarnation: an owned alternate reappears beside the primed canonical terminal. It is
                  // retired, the canonical incarnation is kept, and only the follow-up is delivered.
                  const reappeared = yield* seed(n1, labelsOf(reviewerOwner))
                  expect(
                    yield* dispatch({
                      worker: reviewer,
                      terminalName: reviewerTerminal,
                      activation,
                      epoch: 3,
                      task: "TASK_TWO_REVIEWER",
                    }),
                  ).toContain("DONE_TASK_TWO_REVIEWER")
                  expect(resolved.count).toBe(2)
                  expect(yield* gone(reappeared.address)).toBe(3)
                  const kept = yield* terminal(reviewerTerminal)
                  expect(kept.address).toBe(canonical.address)
                  expect(kept.pid).toBe(canonical.pid)
                  expect((yield* readText(capture)).slice(received.length)).toBe("TASK_TWO_REVIEWER\n")

                  // A clean follow-up with no alternate resolves nothing and reads no manifest.
                  const resolvedBefore = resolved.count
                  const readsClean = setup.reads.length
                  expect(
                    yield* dispatch({
                      worker: reviewer,
                      terminalName: reviewerTerminal,
                      activation,
                      epoch: 3,
                      task: "TASK_THREE_REVIEWER",
                    }),
                  ).toContain("DONE_TASK_THREE_REVIEWER")
                  expect(resolved.count).toBe(resolvedBefore)
                  expect(setup.reads.length).toBe(readsClean)
                  expect((yield* terminal(reviewerTerminal)).pid).toBe(canonical.pid)

                  // Optional ownership is exact: epoch 0 differs from no epoch, and an extra activation is foreign.
                  const auditorOld = yield* seed("opencode-auditor", labelsOf({ worker: auditor.id, epoch: "0" }))
                  const auditorSiblings = yield* Effect.forEach(
                    [
                      { name: "aud-no-epoch", owner: { worker: auditor.id } },
                      { name: "aud-extra-activation", owner: { worker: auditor.id, epoch: "0", activation } },
                    ],
                    (item) => seed(item.name, labelsOf(item.owner)),
                  )
                  expect(
                    yield* dispatch({ worker: auditor, terminalName: auditorTerminal, epoch: 0, task: "TASK_AUDITOR" }),
                  ).toContain("DONE_TASK_AUDITOR")
                  expect(yield* gone(auditorOld.address)).toBe(3)
                  yield* expectUntouched(auditorSiblings)

                  const scoutOld = yield* seed("opencode-scout", labelsOf({ worker: scout.id }))
                  const scoutSiblings = yield* Effect.forEach(
                    [
                      { name: "scout-epoch-zero", owner: { worker: scout.id, epoch: "0" } },
                      { name: "scout-extra-activation", owner: { worker: scout.id, activation } },
                    ],
                    (item) => seed(item.name, labelsOf(item.owner)),
                  )
                  expect(yield* dispatch({ worker: scout, terminalName: scoutTerminal, task: "TASK_SCOUT" })).toContain(
                    "DONE_TASK_SCOUT",
                  )
                  expect(yield* gone(scoutOld.address)).toBe(3)
                  yield* expectUntouched([...siblings, ...auditorSiblings, ...scoutSiblings])
                  expect(yield* readText(`${stray}.capture`)).toBe("")

                  // The session lists only its live, non-retired terminals.
                  const listed = yield* daemon.listSession(sessionID)
                  expect(listed.map((item) => item.name).sort()).toEqual(
                    [
                      reviewerTerminal,
                      auditorTerminal,
                      scoutTerminal,
                      "sib-worker",
                      "sib-activation",
                      "sib-no-activation",
                      "sib-epoch",
                      "sib-no-epoch",
                      "sib-epoch-zero",
                      "aud-no-epoch",
                      "aud-extra-activation",
                      "scout-epoch-zero",
                      "scout-extra-activation",
                    ].sort(),
                  )
                }).pipe(Effect.ensuring(daemon.stop.pipe(Effect.ignore)))
              }),
          ),
        ),
      ),
    120_000,
  )
})

describe("HerdrSession.terminalName", () => {
  const fixed = Session.ID.make("ses_herdr_fixed")
  const isWorker = Schema.is(Herdr.Worker)
  const expectBounded = (name: string) => {
    expect(name).toMatch(/^[a-z][a-z0-9-]{0,10}_[0-9a-f]{20}$/)
    expect(name).toMatch(/^[a-z0-9_-]{1,32}$/)
    expect(isWorker(name)).toBe(false)
  }

  test("hashes the whole coordinator, worker, activation and epoch identity", () => {
    expect(HerdrSession.terminalName(fixed, "architect")).toBe("architect_30c255e7f0f654d87784")
    expect(HerdrSession.terminalName(fixed, "architect", "11111111-1111-4111-8111-111111111111")).toBe(
      "architect_66ced55fa4f42d6c961d",
    )
    expect(HerdrSession.terminalName(fixed, "architect", undefined, 0)).toBe("architect_e97a11d055c5b212fb87")
    expect(HerdrSession.terminalName(fixed, "architect", undefined, 1)).toBe("architect_ca1a06953f499b6588e7")
  })

  test("keeps distinct schema-valid identities on distinct bounded names", () => {
    const long = "a".repeat(31)
    const pairs: ReadonlyArray<readonly [string, string]> = [
      [
        HerdrSession.terminalName(fixed, "aaaaaaaaabbbbbbbbbccccccc-one"),
        HerdrSession.terminalName(fixed, "aaaaaaaaabbbbbbbbbccccccc-two"),
      ],
      [HerdrSession.terminalName(fixed, `${long}b`), HerdrSession.terminalName(fixed, `${long}c`)],
      [
        HerdrSession.terminalName(Session.ID.make("ses_00000001q6"), "architect"),
        HerdrSession.terminalName(Session.ID.make("ses_00000006b5"), "architect"),
      ],
      [
        HerdrSession.terminalName(fixed, "architect", "11111111-1111-4111-8111-111111111111"),
        HerdrSession.terminalName(fixed, "architect", "22222222-2222-4222-8222-222222222222"),
      ],
    ]
    pairs.forEach(([left, right]) => {
      expect(left).not.toBe(right)
      expectBounded(left)
      expectBounded(right)
    })
    const epochs = [undefined, 0, 1].map((epoch) => HerdrSession.terminalName(fixed, "architect", undefined, epoch))
    expect(new Set(epochs).size).toBe(3)
    epochs.forEach(expectBounded)
    ;["architect", `${long}b`, "a", "a-b-c-d-e-f-g-h"].forEach((worker) => {
      expect(isWorker(worker)).toBe(true)
      expectBounded(HerdrSession.terminalName(fixed, worker, "11111111-1111-4111-8111-111111111111", 7))
    })
  })
})

const fakeSession = "ses_fake_hc"
const ownedLabels = (extra: Record<string, string> = {}, worker = "fake-worker") => ({
  "opencode.session": fakeSession,
  "opencode.worker": worker,
  "opencode.protocol": "v2",
  ...extra,
})
const liveTerminal = (labels: Record<string, string> = ownedLabels(), pid: number | null = 4242, address = "t9") =>
  JSON.stringify({ address, state: "live", pid, labels })
const admitted = JSON.stringify({
  started: true,
  status: "idle",
  wait: { ended: true, reason: "status", status: "idle" },
})
const noOscTimeout = JSON.stringify({
  started: null,
  status: null,
  wait: { ended: false, reason: "timeout", status: null },
})
const joinedAck = /HERDR_ACK_[0-9a-f]{24}/

type PrimeContext = { ackInstruction: string; peerSender?: string }

const withFakeHc = <A, E, R>(
  files: Record<string, string>,
  body: (input: {
    run: (options: {
      worker?: Herdr.Persona & { engine: Herdr.BuiltInCli }
      mode?: Herdr.Mode
      activation?: string
      epoch?: number
      followupPrompt?: string
      resolveInitialPrompt?: (context?: PrimeContext) => Effect.Effect<string, ToolFailure>
    }) => Effect.Effect<string, ToolFailure>
    // Writes the managed peer-send helper for a caller whose only teammate is fake-worker, then runs it.
    peerSend: (options?: {
      activation?: string
      epoch?: number
      target?: string
      message?: string
      // Extra teammates after fake-worker in the helper's peer table.
      extraPeers?: ReadonlyArray<{ id: string; terminalName: string }>
    }) => Effect.Effect<{ exitCode: number; stderr: string }, ToolFailure>
    // Runs the managed helper's `--read` mode with `args` after `--read` (default: fake-worker).
    peerRead: (options?: {
      activation?: string
      epoch?: number
      args?: ReadonlyArray<string>
    }) => Effect.Effect<{ exitCode: number; stdout: string; stderr: string }, ToolFailure>
    // Delivers a teammate's message to fake-worker in-process through HerdrCli.sendPeer.
    sendPeer: (options?: {
      activation?: string
      epoch?: number
      message?: string
      cancel?: Effect.Effect<void>
    }) => Effect.Effect<string, ToolFailure>
    setGet: (text: string) => Effect.Effect<void>
    write: (name: string, text: string) => Effect.Effect<void>
    remove: (name: string) => Effect.Effect<void>
    calls: { resolved: number }
    revision: string
    commands: Effect.Effect<string[]>
    sent: Effect.Effect<string>
    labels: Effect.Effect<string>
    readArgs: Effect.Effect<string>
    serverStarts: Effect.Effect<number>
    program: Effect.Effect<string>
    read: (name: string) => Effect.Effect<string>
  }) => Effect.Effect<A, E, R>,
) =>
  tmpdirScoped().pipe(
    Effect.flatMap((dir) =>
      withEnv(
        {
          PATH: `${dir.path}${path.delimiter}${process.env.PATH}`,
          FAKE_HC_DIR: dir.path,
          OPENCODE_HERDR_HC: undefined,
        },
        () =>
          Effect.gen(function* () {
            const global = yield* Global.Service
            const processes = yield* AppProcess.Service
            yield* installFakeHc(dir.path, fakeHc)
            yield* writeScript(path.join(dir.path, "claude"), "#!/bin/sh\nexit 0\n")
            yield* writeScript(path.join(dir.path, "agy"), "#!/bin/sh\nexit 0\n")
            yield* Effect.promise(() =>
              Promise.all(Object.entries(files).map(([name, text]) => Bun.write(path.join(dir.path, name), text))),
            )
            const worker = { id: "fake-worker", engine: "claude" as const, rules: "FAKE-RULES" }
            const revision = HerdrInstructions.personaRevision(worker)
            const calls = { resolved: 0 }
            // The managed helper of a caller whose teammates are fake-worker and any extra peers.
            const helper = (options: {
              activation?: string
              epoch?: number
              extraPeers?: ReadonlyArray<{ id: string; terminalName: string }>
            }) =>
              HerdrCli.ensurePeerSender({
                caller: "fake-caller",
                sessionID: fakeSession,
                activation: options.activation,
                epoch: options.epoch,
                peers: [
                  { worker, terminalName: "opencode-fake-worker", personaRevision: revision },
                  ...(options.extraPeers ?? []).map((peer) => {
                    const extra = { id: peer.id, engine: "claude" as const, rules: `${peer.id.toUpperCase()}-RULES` }
                    return {
                      worker: extra,
                      terminalName: peer.terminalName,
                      personaRevision: HerdrInstructions.personaRevision(extra),
                    }
                  }),
                ],
                global,
                processes,
              })
            const runHelper = (file: string, args: ReadonlyArray<string>) =>
              processes
                .run(ChildProcess.make(file, [...args], { extendEnv: true, stdin: "ignore" }), {
                  timeout: "30 seconds",
                  maxOutputBytes: 512 * 1024,
                  maxErrorBytes: 64 * 1024,
                })
                .pipe(
                  Effect.orDie,
                  Effect.map((result) => ({
                    exitCode: result.exitCode,
                    stdout: result.stdout.toString("utf8"),
                    stderr: result.stderr.toString("utf8"),
                  })),
                )
            return yield* body({
              calls,
              revision,
              run: (options) =>
                HerdrCli.runHc({
                  worker: options.worker ?? worker,
                  terminalName: "opencode-fake-worker",
                  sessionID: fakeSession,
                  activation: options.activation,
                  epoch: options.epoch,
                  mode: options.mode ?? "programming",
                  directory: dir.path,
                  personaRevision: revision,
                  resolveInitialPrompt: (context) =>
                    Effect.sync(() => calls.resolved++).pipe(
                      Effect.andThen(
                        options.resolveInitialPrompt?.(context) ??
                          Effect.succeed(
                            ["FAKE_BASELINE", context?.ackInstruction, "FAKE_TASK"].filter(Boolean).join("\n\n"),
                          ),
                      ),
                    ),
                  followupPrompt: options.followupPrompt ?? "FAKE_TASK",
                  global,
                  processes,
                }),
              peerSend: (options = {}) =>
                helper(options).pipe(
                  Effect.flatMap((file) =>
                    runHelper(file, [options.target ?? "fake-worker", options.message ?? "PEER_TASK"]),
                  ),
                  Effect.map((result) => ({ exitCode: result.exitCode, stderr: result.stderr })),
                ),
              peerRead: (options = {}) =>
                helper(options).pipe(
                  Effect.flatMap((file) => runHelper(file, ["--read", ...(options.args ?? ["fake-worker"])])),
                ),
              sendPeer: (options = {}) =>
                HerdrCli.sendPeer({
                  worker,
                  terminalName: "opencode-fake-worker",
                  sessionID: fakeSession,
                  activation: options.activation,
                  epoch: options.epoch,
                  directory: dir.path,
                  personaRevision: revision,
                  message: options.message ?? "PEER_TASK",
                  global,
                  processes,
                  cancel: options.cancel,
                }),
              setGet: (text) => Effect.promise(() => Bun.write(path.join(dir.path, "get"), text)).pipe(Effect.asVoid),
              commands: readText(path.join(dir.path, "log")).pipe(
                Effect.map((text) => text.split("\n").filter(Boolean)),
              ),
              sent: readText(path.join(dir.path, "sent")),
              labels: readText(path.join(dir.path, "labels")),
              readArgs: readText(path.join(dir.path, "read.args")),
              program: readText(path.join(dir.path, "run.program")),
              read: (name) => readText(path.join(dir.path, name)),
              serverStarts: readText(path.join(dir.path, "server")).pipe(
                Effect.map((text) => text.split("\n").filter(Boolean).length),
              ),
              write: (name, text) =>
                Effect.promise(() => Bun.write(path.join(dir.path, name), text)).pipe(Effect.asVoid),
              remove: (name) => Effect.promise(() => rm(path.join(dir.path, name), { force: true })),
            })
          }),
      ),
    ),
  )

const mutating = (commands: string[]) =>
  commands.filter((command) => /^(send|kill|rm|label|run|wait|interrupt) /.test(command))

// The managed helper must refuse without one more `hc send`.
const expectRefused = (
  fake: {
    peerSend: (options?: {
      activation?: string
      epoch?: number
    }) => Effect.Effect<{ exitCode: number; stderr: string }, ToolFailure>
    commands: Effect.Effect<string[]>
  },
  options?: { activation?: string; epoch?: number },
) =>
  Effect.gen(function* () {
    const sends = (yield* fake.commands).filter((command) => command.startsWith("send ")).length
    const refused = yield* fake.peerSend(options)
    expect(refused.exitCode).toBe(1)
    expect(refused.stderr).toContain("fake-worker (opencode-fake-worker) is not ready/primed yet")
    expect((yield* fake.commands).filter((command) => command.startsWith("send ")).length).toBe(sends)
  })

describe.skipIf(process.platform === "win32")("HerdrCli hc priming fail-safes", () => {
  const indeterminate = [
    {
      name: "started: false",
      send: JSON.stringify({ started: false, wait: { ended: true, reason: "status", status: "idle" } }),
    },
    {
      name: "wait.reason not_started",
      send: JSON.stringify({ started: null, wait: { ended: true, reason: "not_started" } }),
    },
    { name: "malformed JSON with exit 0", send: "sent, probably" },
    { name: "empty output with exit 0", send: "" },
    { name: "an empty JSON object with exit 0", send: "{}" },
    { name: "unrelated JSON with exit 0", send: JSON.stringify({ ok: true, terminal: "t9" }) },
    { name: "a result without its wait outcome", send: JSON.stringify({ started: true, status: "idle" }) },
  ]
  indeterminate.forEach((item) =>
    it.live(`treats ${item.name} as indeterminate and leaves the worker unprimed`, () =>
      withFakeHc({ get: liveTerminal(), send: item.send }, (fake) =>
        Effect.gen(function* () {
          const failure = yield* fake.run({}).pipe(Effect.flip)
          expect(failure.message).toContain("could not confirm")
          expect(failure.message).toContain("sent again with the next message")
          expect(fake.calls.resolved).toBe(1)
          expect(yield* fake.sent).toContain("FAKE_BASELINE")
          expect((yield* fake.commands).filter((command) => command.startsWith("label"))).toEqual([])
          expect(yield* fake.labels).toBe("")
          yield* expectRefused(fake)
        }),
      ),
    ),
  )

  it.live("fails a non-zero hc send without marking the worker primed", () =>
    withFakeHc({ get: liveTerminal(), send: admitted, "send.exit": "1" }, (fake) =>
      Effect.gen(function* () {
        const failure = yield* fake.run({}).pipe(Effect.flip)
        expect(failure.message).toContain("hc send to opencode-fake-worker failed")
        expect((yield* fake.commands).filter((command) => command.startsWith("label"))).toEqual([])
        expect(yield* fake.labels).toBe("")
        yield* expectRefused(fake)
      }),
    ),
  )

  it.live("says which question a worker waits on instead of sending", () =>
    withFakeHc(
      {
        get: JSON.stringify({
          ...JSON.parse(liveTerminal()),
          status: { state: "blocked", kind: "permission", msg: "Trust this folder?" },
        }),
        send: JSON.stringify({ error: { kind: "blocked", message: "t9 is blocked (permission)" } }),
        "send.exit": "1",
      },
      (fake) =>
        Effect.gen(function* () {
          const failure = yield* fake.run({}).pipe(Effect.flip)
          expect(failure.message).toContain(
            'waiting for the user\'s answer to "Trust this folder?", so nothing was sent',
          )
          expect(yield* fake.labels).toBe("")
        }),
    ),
  )

  const claudeArgs = (worker: { autoApprove?: boolean }, options: { mode?: "planning" } = {}) =>
    withFakeHc({ send: admitted, "get.run": liveTerminal() }, (fake) =>
      Effect.gen(function* () {
        yield* fake.run({ ...options, worker: { id: "fake-worker", engine: "claude", ...worker } })
        return yield* fake.read("run.args")
      }),
    )

  it.live("starts Claude in auto mode only when the worker opts in, and never in planning", () =>
    Effect.gen(function* () {
      expect(yield* claudeArgs({})).toBe("--permission-mode acceptEdits")
      expect(yield* claudeArgs({ autoApprove: true })).toBe("--permission-mode auto")
      expect(yield* claudeArgs({ autoApprove: true }, { mode: "planning" })).toBe("--permission-mode plan")
    }),
  )

  const gemini = { id: "fake-worker", engine: "antigravity" as const, cliModel: "gemini-4-neon-high" }

  it.live("starts Antigravity with the chosen effort when the model name carries another one", () =>
    withFakeHc({ send: admitted, "get.run": liveTerminal() }, (fake) =>
      Effect.gen(function* () {
        yield* fake.run({ worker: { ...gemini, effort: "low" } })
        expect(yield* fake.read("run.args")).toBe("--mode auto --model=gemini-4-neon --effort=low")
      }),
    ),
  )

  it.live("sends nothing when Antigravity replaced the chosen model", () =>
    withFakeHc(
      {
        send: admitted,
        "get.run": liveTerminal(),
        "screen.before":
          '⚠ Warning\n  ⎿  model neon is not recognized. Using "Claude Sonnet 5.5\n     (High)" instead.\n> ',
      },
      (fake) =>
        Effect.gen(function* () {
          const failure = yield* fake.run({ worker: { ...gemini, cliModel: "neon" } }).pipe(Effect.flip)
          expect(failure.message).toContain("(--model=neon) and would use Claude Sonnet 5.5 (High) instead")
          expect(yield* fake.sent).toBe("")
          expect(yield* fake.commands).toContain("kill t9")
        }),
    ),
  )

  it.live("returns the answer with a fail-safe warning when hc label fails", () =>
    withFakeHc({ get: liveTerminal(), send: admitted, "label.exit": "1" }, (fake) =>
      Effect.gen(function* () {
        const answer = yield* fake.run({})
        expect(answer).toContain("could not record")
        expect(answer).toContain("sent again with the next message")
        expect((yield* fake.commands).filter((command) => command.startsWith("label"))).toHaveLength(1)
        expect(yield* fake.labels).toBe("")
        yield* expectRefused(fake)
      }),
    ),
  )

  it.live("accepts started: null from a CLI without OSC 7501 status but leaves it unconfirmed for peers", () =>
    withFakeHc({ get: liveTerminal(), send: noOscTimeout }, (fake) =>
      Effect.gen(function* () {
        yield* fake.run({})
        expect(fake.calls.resolved).toBe(1)
        expect(yield* fake.labels).toBe(`--json t9 opencode.primed=v2:t9:4242:${fake.revision}\n`)
        yield* expectRefused(fake)
      }),
    ),
  )

  it.live("sends only the task to its validated address when the label matches the live incarnation", () =>
    withFakeHc({ send: admitted }, (fake) =>
      Effect.gen(function* () {
        const token = `v2:t9:4242:${fake.revision}`
        yield* fake.setGet(liveTerminal(ownedLabels({ "opencode.primed": token, "opencode.peer_ready": token })))
        yield* fake.run({})
        expect(fake.calls.resolved).toBe(0)
        expect(yield* fake.sent).toBe("FAKE_TASK\n")
        expect(yield* fake.commands).toEqual([
          "get opencode-fake-worker",
          `ls opencode.session=${fakeSession} opencode.worker=fake-worker`,
          "read t9",
          "send t9",
          "read t9",
        ])
      }),
    ),
  )

  // Desktop's profile folders are in the environment; the user's own values arrive beside them.
  const profileDirs = Object.fromEntries(Herdr.profileDirs.map((name) => [name, `/app/${name}`]))
  const printDirs = '#!/bin/sh\nenv | grep "^XDG_" > "$0.dirs"\n'

  it.live("starts a worker with the user's own folders instead of the profile's", () =>
    withFakeHc({ send: admitted, "get.run": liveTerminal(), claude: printDirs }, (fake) =>
      withEnv({ ...profileDirs, [Herdr.userDirsEnv]: JSON.stringify({ XDG_DATA_HOME: "/user/it's data" }) }, () =>
        Effect.gen(function* () {
          const processes = yield* AppProcess.Service
          yield* fake.run({})
          const launcher = yield* fake.program
          expect(path.basename(launcher)).toBe("claude")
          yield* processes
            .run(ChildProcess.make(launcher, [], { extendEnv: true, stdin: "ignore" }))
            .pipe(Effect.flatMap(AppProcess.requireSuccess))
          expect(yield* fake.read("claude.dirs")).toBe("XDG_DATA_HOME=/user/it's data\n")
        }),
      ),
    ),
  )

  // A CLI keeps its input box and status line under the conversation, so a reply never lands after the last line.
  const box = (hint = "accept edits on") => ["────", "❯", "────", `  ${hint}`, ""]
  const earlier = ["❯ first task", "", "⏺ First answer.", "", "✻ Baked for 2s", ""]
  const reply = ["❯ FAKE_TASK", "", "⏺ 2+2 = 4.", "", "✻ Baked for 1s", ""]
  const replies: ReadonlyArray<readonly [string, string[], string[], string]> = [
    ["above an unchanged input box", [...earlier, ...box()], [...earlier, ...reply, ...box()], "❯ FAKE_TASK"],
    ["on a screen that only held the input box", box(), [...reply, ...box()], "❯ FAKE_TASK"],
    [
      "after the oldest lines scrolled out",
      [...earlier, ...box()],
      [...earlier.slice(2), ...reply, ...box()],
      "❯ FAKE_TASK",
    ],
    ["when every earlier line scrolled out", [...earlier, ...box()], [...reply, ...box()], "❯ FAKE_TASK"],
    ["when the status line changed", [...earlier, ...box()], [...earlier, ...reply, ...box("4% left")], "❯ FAKE_TASK"],
    ["that repeats the previous one", [...reply, ...box()], [...reply, ...reply, ...box()], "❯ FAKE_TASK"],
    ["in a plain shell", ["$ one", "1", "$"], ["$ one", "1", "$ two", "⏺ 2+2 = 4.", "$"], "$ two"],
  ]
  replies.forEach(([name, before, after, start]) =>
    it.live(`returns a reply ${name}`, () =>
      withFakeHc(
        {
          send: admitted,
          get: liveTerminal(),
          "screen.before": before.join("\n"),
          "screen.after": after.join("\n"),
        },
        (fake) =>
          Effect.gen(function* () {
            const answer = yield* fake.run({})
            expect(answer).toStartWith(start)
            expect(answer).toContain("⏺ 2+2 = 4.")
            expect(answer).not.toContain("First answer")
            expect(answer.split("⏺")).toHaveLength(2)
          }),
      ),
    ),
  )

  it.live("confirms peer readiness on a primed worker's follow-up only with positive completion evidence", () =>
    withFakeHc({ send: noOscTimeout }, (fake) =>
      Effect.gen(function* () {
        const token = `v2:t9:4242:${fake.revision}`
        yield* fake.setGet(liveTerminal(ownedLabels({ "opencode.primed": token })))
        yield* fake.run({})
        expect(yield* fake.labels).toBe("")
        yield* expectRefused(fake)

        yield* Effect.promise(() => Bun.write(path.join(process.env.FAKE_HC_DIR!, "send"), admitted))
        yield* fake.run({})
        expect(fake.calls.resolved).toBe(0)
        expect(yield* fake.labels).toBe(`--json t9 opencode.peer_ready=${token}\n`)
        expect((yield* fake.peerSend()).exitCode).toBe(0)
      }),
    ),
  )

  it.live(
    "re-sends the baseline to a terminal without a live pid and never trusts or writes its label",
    () =>
      withFakeHc({ send: admitted }, (fake) =>
        Effect.gen(function* () {
          const token = `v2:t9:4242:${fake.revision}`
          yield* fake.setGet(
            liveTerminal(ownedLabels({ "opencode.primed": token, "opencode.peer_ready": token }), null),
          )
          const answer = yield* fake.run({})
          expect(answer).toContain("no live process id")
          expect(fake.calls.resolved).toBe(1)
          expect(yield* fake.sent).toContain("FAKE_BASELINE")
          expect((yield* fake.commands).filter((command) => command.startsWith("label"))).toEqual([])
          expect((yield* fake.commands).filter((command) => command.startsWith("send"))).toEqual(["send t9"])
          yield* expectRefused(fake)
        }),
      ),
    10_000,
  )

  it.live("launches with protocol v2, re-reads the returned address for its pid, and targets only that address", () =>
    withFakeHc({ "get.run": liveTerminal(), send: admitted }, (fake) =>
      Effect.gen(function* () {
        yield* fake.run({})
        const commands = yield* fake.commands
        expect(commands[0]).toBe("get opencode-fake-worker")
        expect(commands[1]).toBe(`ls opencode.session=${fakeSession} opencode.worker=fake-worker`)
        expect(commands[2]).toStartWith("run ")
        expect(commands[2]).toContain("opencode.protocol=v2")
        expect(commands[2]).toContain(`opencode.session=${fakeSession}`)
        expect(commands[2]).toContain("opencode.worker=fake-worker")
        expect(commands.slice(3)).toEqual([
          "wait t9",
          "get t9",
          "read t9",
          "send t9",
          "read t9",
          `label --json t9 opencode.primed=v2:t9:4242:${fake.revision} opencode.peer_ready=v2:t9:4242:${fake.revision}`,
        ])
        expect(yield* fake.sent).not.toMatch(joinedAck)

        // Once confirmed, the managed helper sends to the validated address, and `---` stays message text.
        const delivered = yield* fake.peerSend({ message: "---PEER_TASK" })
        expect(delivered.exitCode).toBe(0)
        expect((yield* fake.commands).slice(-2)).toEqual(["get opencode-fake-worker", "send t9"])
        expect((yield* fake.sent).endsWith("---PEER_TASK\n")).toBe(true)
        expect((yield* fake.peerSend({ target: "opencode-fake-worker" })).exitCode).toBe(0)
        const unknown = yield* fake.peerSend({ target: "stranger" })
        expect(unknown.exitCode).toBe(1)
        expect(unknown.stderr).toContain("Unknown Herdr teammate")
        expect((yield* fake.peerSend({ message: "" })).exitCode).toBe(1)
        expect((yield* fake.commands).filter((command) => command.startsWith("send"))).toHaveLength(3)
      }),
    ),
  )

  const occupants = [
    { name: "another session", labels: ownedLabels({ "opencode.session": "ses_other" }) },
    { name: "another worker", labels: ownedLabels({ "opencode.worker": "someone-else" }) },
    { name: "missing labels", labels: {} },
    { name: "an unexpected activation", labels: ownedLabels({ "opencode.activation": "act_1" }) },
    { name: "a different activation", labels: ownedLabels({ "opencode.activation": "act_2" }), activation: "act_1" },
    { name: "an unexpected epoch", labels: ownedLabels({ "opencode.epoch": "3" }) },
    { name: "a different epoch", labels: ownedLabels({ "opencode.epoch": "3" }), epoch: 2 },
    { name: "a missing activation", labels: ownedLabels(), activation: "act_1" },
  ]
  occupants.forEach((item) =>
    it.live(`refuses a live same-name terminal with ${item.name} without touching it`, () =>
      withFakeHc({ send: admitted }, (fake) =>
        Effect.gen(function* () {
          const token = `v2:t9:4242:${fake.revision}`
          yield* fake.setGet(liveTerminal({ ...item.labels, "opencode.primed": token, "opencode.peer_ready": token }))
          const failure = yield* fake.run({ activation: item.activation, epoch: item.epoch }).pipe(Effect.flip)
          expect(failure).toBeInstanceOf(ToolFailure)
          expect(failure.message).toContain("is occupied")
          expect(fake.calls.resolved).toBe(0)
          expect(yield* fake.commands).toEqual(["get opencode-fake-worker"])
          expect(yield* fake.sent).toBe("")
          expect(yield* fake.labels).toBe("")
        }),
      ),
    ),
  )

  it.live("refuses a finished same-name terminal it does not own instead of removing it", () =>
    withFakeHc(
      {
        get: JSON.stringify({
          address: "t9",
          state: "finished",
          pid: null,
          labels: ownedLabels({ "opencode.worker": "x" }),
        }),
        send: admitted,
      },
      (fake) =>
        Effect.gen(function* () {
          const failure = yield* fake.run({}).pipe(Effect.flip)
          expect(failure.message).toContain("is occupied")
          expect(mutating(yield* fake.commands)).toEqual([])
          expect(yield* fake.sent).toBe("")
        }),
    ),
  )

  const unaddressed = [
    { name: "an empty JSON object", out: "{}" },
    { name: "an empty address", out: JSON.stringify({ address: "", state: "live" }) },
    { name: "unreadable output", out: "started" },
  ]
  unaddressed.forEach((item) =>
    it.live(`fails when hc run --bg --json returns ${item.name} and sends nothing`, () =>
      withFakeHc({ "get.run": liveTerminal(), "run.out": item.out, send: admitted }, (fake) =>
        Effect.gen(function* () {
          const failure = yield* fake.run({}).pipe(Effect.flip)
          expect(failure.message).toContain("without reporting its terminal address")
          expect(mutating(yield* fake.commands).filter((command) => !command.startsWith("run "))).toEqual([])
          expect(yield* fake.sent).toBe("")
          expect(yield* fake.labels).toBe("")
        }),
      ),
    ),
  )

  const replacements = [
    { name: "another address", get: liveTerminal(ownedLabels(), 5151, "t10") },
    { name: "an unowned terminal", get: liveTerminal(ownedLabels({ "opencode.session": "ses_other" })) },
    {
      name: "a finished terminal",
      get: JSON.stringify({ address: "t9", state: "finished", pid: 4242, labels: ownedLabels() }),
    },
  ]
  replacements.forEach((item) =>
    it.live(`fails when the launched address resolves to ${item.name} and touches nothing`, () =>
      withFakeHc({ "get.run": item.get, send: admitted }, (fake) =>
        Effect.gen(function* () {
          const failure = yield* fake.run({}).pipe(Effect.flip)
          expect(failure.message).toContain("is no longer the worker's live terminal")
          const commands = yield* fake.commands
          expect(commands.filter((command) => /^(send|kill|rm|label|interrupt) /.test(command))).toEqual([])
          expect(commands).toContain("get t9")
          expect(yield* fake.sent).toBe("")
          expect(yield* fake.labels).toBe("")
        }),
      ),
    ),
  )

  const preV2 = [
    { name: "a v1 priming label", labels: { "opencode.primed": "t7:4242:REVISION" } },
    { name: "no priming label", labels: {} },
    {
      name: "protocol v2 with a v1 priming label",
      labels: { "opencode.protocol": "v2", "opencode.primed": "t7:4242:REVISION" },
    },
  ]
  preV2.forEach((item) =>
    it.live(`retires a pre-v2 owned terminal with ${item.name} by address and primes a fresh one`, () =>
      withFakeHc({ "get.run": liveTerminal(ownedLabels(), 5151, "t9"), send: admitted }, (fake) =>
        Effect.gen(function* () {
          const labels = Object.fromEntries(
            Object.entries(item.labels).map(([key, value]) => [key, value.replace("REVISION", fake.revision)]),
          )
          yield* fake.setGet(
            liveTerminal({ "opencode.session": fakeSession, "opencode.worker": "fake-worker", ...labels }, 4242, "t7"),
          )
          yield* fake.run({})
          const commands = mutating(yield* fake.commands)
          expect(commands.slice(0, 2)).toEqual(["kill t7", "rm t7"])
          expect(commands[2]).toContain("opencode.protocol=v2")
          expect(commands.slice(3)).toEqual([
            "wait t9",
            "send t9",
            `label --json t9 opencode.primed=v2:t9:5151:${fake.revision} opencode.peer_ready=v2:t9:5151:${fake.revision}`,
          ])
          expect((yield* fake.peerSend()).exitCode).toBe(0)
        }),
      ),
    ),
  )

  it.live("keeps a v2 owned terminal whose priming label is missing and retries its baseline in place", () =>
    withFakeHc({ get: liveTerminal(), send: admitted }, (fake) =>
      Effect.gen(function* () {
        yield* fake.run({})
        expect(fake.calls.resolved).toBe(1)
        expect(mutating(yield* fake.commands)).toEqual([
          "send t9",
          `label --json t9 opencode.primed=v2:t9:4242:${fake.revision} opencode.peer_ready=v2:t9:4242:${fake.revision}`,
        ])
      }),
    ),
  )

  it.live("sends nothing when a pre-v2 terminal cannot be retired", () =>
    withFakeHc(
      {
        get: liveTerminal({ "opencode.session": fakeSession, "opencode.worker": "fake-worker" }, 4242, "t7"),
        "kill.exit": "1",
        send: admitted,
      },
      (fake) =>
        Effect.gen(function* () {
          const failure = yield* fake.run({}).pipe(Effect.flip)
          expect(failure.message).toContain("could not retire")
          expect(mutating(yield* fake.commands)).toEqual(["kill t7"])
        }),
    ),
  )

  it.live("never acts on a terminal lookup without an address", () =>
    withFakeHc({ send: admitted }, (fake) =>
      Effect.gen(function* () {
        const token = `v2::4242:${fake.revision}`
        yield* fake.setGet(
          JSON.stringify({
            address: "",
            state: "live",
            pid: 4242,
            labels: ownedLabels({ "opencode.primed": token, "opencode.peer_ready": token }),
          }),
        )
        const failure = yield* fake.run({}).pipe(Effect.flip)
        expect(failure.message).toContain("cannot verify")
        expect(fake.calls.resolved).toBe(0)
        expect(yield* fake.commands).toEqual(["get opencode-fake-worker"])
        expect(yield* fake.sent).toBe("")
        expect(yield* fake.labels).toBe("")
      }),
    ),
  )

  it.live("resolves an exact worker ID before another teammate's terminal name", () =>
    withFakeHc({}, (fake) =>
      Effect.gen(function* () {
        const token = `v2:t9:4242:${fake.revision}`
        yield* fake.setGet(liveTerminal(ownedLabels({ "opencode.primed": token, "opencode.peer_ready": token })))
        // The unstarted teammate's worker ID equals fake-worker's terminal name; it must not reach fake-worker.
        const shadowed = yield* fake.peerSend({
          target: "opencode-fake-worker",
          extraPeers: [{ id: "opencode-fake-worker", terminalName: "opencode-shadow" }],
        })
        expect(shadowed.exitCode).toBe(1)
        expect(shadowed.stderr).toContain("opencode-fake-worker (opencode-shadow) is not ready/primed yet")
        expect(yield* fake.commands).toEqual(["get opencode-shadow"])
        expect(yield* fake.sent).toBe("")
      }),
    ),
  )

  it.live("quotes the advertised helper path as one shell word", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const processes = yield* AppProcess.Service
          const folder = path.join(dir.path, "state-$HCDIR it's")
          yield* Effect.promise(() => Bun.write(path.join(folder, "probe"), ""))
          const helper = path.join(folder, "send")
          yield* writeScript(helper, '#!/bin/sh\nprintf "%s|%s" "$1" "$2"\n')
          const result = yield* processes
            .run(
              ChildProcess.make("/bin/sh", ["-c", `${HerdrCli.shellQuote(helper)} critic "hello"`], {
                env: { HCDIR: "expanded" },
                extendEnv: true,
                stdin: "ignore",
              }),
              { timeout: "10 seconds", maxOutputBytes: 64 * 1024, maxErrorBytes: 64 * 1024 },
            )
            .pipe(Effect.orDie)
          expect(result.exitCode).toBe(0)
          expect(result.stdout.toString("utf8")).toBe("critic|hello")
        }),
      ),
    ),
  )

  it.live("refuses peer delivery when hc get exits 3 with a JSON error", () =>
    withFakeHc({}, (fake) =>
      Effect.gen(function* () {
        yield* expectRefused(fake)
        expect(yield* fake.commands).toEqual(["get opencode-fake-worker"])
      }),
    ),
  )

  it.live("requires the exact activation and epoch in the managed helper", () =>
    withFakeHc({}, (fake) =>
      Effect.gen(function* () {
        const token = `v2:t9:4242:${fake.revision}`
        const ready = (extra: Record<string, string>) =>
          fake.setGet(liveTerminal(ownedLabels({ "opencode.primed": token, "opencode.peer_ready": token, ...extra })))
        yield* ready({ "opencode.activation": "act_1" })
        yield* expectRefused(fake)
        yield* ready({ "opencode.epoch": "3" })
        yield* expectRefused(fake)
        yield* ready({ "opencode.activation": "act_2", "opencode.epoch": "2" })
        yield* expectRefused(fake, { activation: "act_1", epoch: 2 })
        yield* ready({ "opencode.activation": "act_1", "opencode.epoch": "3" })
        yield* expectRefused(fake, { activation: "act_1", epoch: 2 })
        yield* ready({ "opencode.activation": "act_1" })
        yield* expectRefused(fake, { activation: "act_1", epoch: 2 })
        yield* ready({ "opencode.activation": "act_1", "opencode.epoch": "2", "opencode.protocol": "v1" })
        yield* expectRefused(fake, { activation: "act_1", epoch: 2 })
        yield* ready({ "opencode.activation": "act_1", "opencode.epoch": "2" })
        expect((yield* fake.peerSend({ activation: "act_1", epoch: 2 })).exitCode).toBe(0)
        expect((yield* fake.commands).filter((command) => command.startsWith("send"))).toEqual(["send t9"])
      }),
    ),
  )

  it.live("rejects a no-OSC lost-anchor redraw that only echoes the sent baseline", () =>
    withFakeHc(
      {
        get: liveTerminal(),
        screen: "echo",
        send: JSON.stringify({ started: null, status: null, wait: { ended: true, reason: "status", status: null } }),
      },
      (fake) =>
        Effect.gen(function* () {
          const answer = yield* fake.run({})
          expect(answer).toContain("HERDR_ACK_")
          expect(answer).not.toMatch(joinedAck)
          expect(yield* fake.labels).toBe(`--json t9 opencode.primed=v2:t9:4242:${fake.revision}\n`)
          yield* expectRefused(fake)
        }),
    ),
  )

  it.live("rejects a no-OSC terminal that exits without processing the baseline", () =>
    withFakeHc(
      {
        get: liveTerminal(),
        screen: "ack",
        send: JSON.stringify({ started: null, wait: { ended: true, reason: "exit" } }),
      },
      (fake) =>
        Effect.gen(function* () {
          const answer = yield* fake.run({})
          expect(answer).toContain("exited")
          expect(yield* fake.labels).toBe("")
          yield* expectRefused(fake)
        }),
    ),
  )

  it.live("confirms a no-OSC worker that prints the fresh joined acknowledgement token", () =>
    withFakeHc({ get: liveTerminal(), screen: "ack", send: noOscTimeout }, (fake) =>
      Effect.gen(function* () {
        const answer = yield* fake.run({})
        expect(answer).toMatch(joinedAck)
        expect(yield* fake.sent).not.toMatch(joinedAck)
        const token = `v2:t9:4242:${fake.revision}`
        expect(yield* fake.labels).toBe(`--json t9 opencode.primed=${token} opencode.peer_ready=${token}\n`)
        const delivered = yield* fake.peerSend({ message: "PEER_TASK_AFTER_ACK" })
        expect(delivered.exitCode).toBe(0)
        expect((yield* fake.sent).endsWith("PEER_TASK_AFTER_ACK\n")).toBe(true)
      }),
    ),
  )

  it.live("refuses an over-budget persona before spawning a worker or sending a baseline", () =>
    Effect.gen(function* () {
      const setup = yield* countedStorage
      const skill = yield* importSkill(setup.fs, setup.data, "huge-checklist", sizedManifest("HUGE", 40 * 1024))
      const oversized = {
        id: "oversized",
        engine: "claude" as const,
        rules: "R".repeat(30 * 1024),
        importedSkills: [skill],
      }
      const resolveInitialPrompt = () => HerdrCli.persona(oversized, setup.storage)

      // Unspawned worker: no `hc run`, no send.
      yield* withFakeHc({ "get.run": liveTerminal(ownedLabels({}, "oversized")), send: admitted }, (fake) =>
        Effect.gen(function* () {
          const failure = yield* fake.run({ worker: oversized, resolveInitialPrompt }).pipe(Effect.flip)
          expect(failure.message).toContain("Herdr Settings")
          expect(failure.message).toContain('"oversized"')
          expect(yield* fake.commands).toEqual(["get opencode-fake-worker"])
          expect(yield* fake.sent).toBe("")
        }),
      )

      // A live terminal of this worker: no baseline is typed into it, and nothing is retired.
      yield* withFakeHc({ get: liveTerminal(ownedLabels({}, "oversized")), send: admitted }, (fake) =>
        Effect.gen(function* () {
          const failure = yield* fake.run({ worker: oversized, resolveInitialPrompt }).pipe(Effect.flip)
          expect(failure.message).toContain("Herdr Settings")
          expect(failure.message).toContain('"oversized"')
          expect(yield* fake.commands).toEqual(["get opencode-fake-worker"])
          expect(yield* fake.sent).toBe("")
        }),
      )

      // A pre-v2 terminal of this worker is not retired for an over-budget persona.
      yield* withFakeHc(
        {
          get: liveTerminal({ "opencode.session": fakeSession, "opencode.worker": "oversized" }, 4242, "t7"),
          send: admitted,
        },
        (fake) =>
          Effect.gen(function* () {
            yield* fake.run({ worker: oversized, resolveInitialPrompt }).pipe(Effect.flip)
            expect(yield* fake.commands).toEqual(["get opencode-fake-worker"])
          }),
      )
    }),
  )

  // Earlier incarnations of fake-worker for activation act_1 and epoch 3, listed by `hc ls` and answered per address.
  const migrationOwner = { "opencode.activation": "act_1", "opencode.epoch": "3" }
  const listing = (...addresses: string[]) =>
    JSON.stringify({ terminals: addresses.map((address) => ({ address, name: null, state: "live" })) })
  const migrationLs = `ls opencode.session=${fakeSession} opencode.worker=fake-worker opencode.activation=act_1 opencode.epoch=3`
  const ownedAt = (address: string, extra: Record<string, string> = {}, pid = 4000) =>
    liveTerminal(
      { "opencode.session": fakeSession, "opencode.worker": "fake-worker", ...migrationOwner, ...extra },
      pid,
      address,
    )

  it.live("retires every owned earlier incarnation by address before launching, whatever its label version", () =>
    withFakeHc(
      {
        "get.run": liveTerminal(ownedLabels(migrationOwner), 5151, "t9"),
        send: admitted,
        ls: listing("t1", "t2", "t3", "t4", "t1", "t5", "t6", "t7", "t8", "t11"),
        // L0: ownership labels only. L1: no protocol. L2: an unprefixed v1 priming label. L3: v2 primed and ready.
        "get.t1": ownedAt("t1"),
        "get.t2": ownedAt("t2", { "opencode.mode": "programming" }),
        "get.t3": ownedAt("t3", { "opencode.primed": "t3:4000:REV" }),
        "get.t4": ownedAt("t4", {
          "opencode.protocol": "v2",
          "opencode.primed": "v2:t4:4000:REV",
          "opencode.peer_ready": "v2:t4:4000:REV",
        }),
        // t5 has gone (default not_found); the rest are not this worker's incarnation or not live.
        "get.t6": ownedAt("t6", { "opencode.activation": "act_2" }),
        "get.t7": liveTerminal(
          { "opencode.session": fakeSession, "opencode.worker": "fake-worker", "opencode.activation": "act_1" },
          4000,
          "t7",
        ),
        "get.t8": ownedAt("t8", { "opencode.epoch": "0" }),
        "get.t11": JSON.stringify({
          address: "t11",
          state: "finished",
          pid: null,
          labels: ownedLabels(migrationOwner),
        }),
      },
      (fake) =>
        Effect.gen(function* () {
          yield* fake.run({ activation: "act_1", epoch: 3 })
          const commands = yield* fake.commands
          expect(commands.slice(0, 2)).toEqual(["get opencode-fake-worker", migrationLs])
          expect(commands.filter((command) => command.startsWith("get t"))).toEqual(
            ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t11", "t9"].map((address) => `get ${address}`),
          )
          const changes = mutating(commands)
          expect(changes.slice(0, 8)).toEqual([
            "kill t1",
            "rm t1",
            "kill t2",
            "rm t2",
            "kill t3",
            "rm t3",
            "kill t4",
            "rm t4",
          ])
          expect(changes[8]).toStartWith("run ")
          expect(changes[8]).toContain("opencode.activation=act_1 opencode.epoch=3")
          expect(changes.slice(9)).toEqual([
            "wait t9",
            "send t9",
            `label --json t9 opencode.primed=v2:t9:5151:${fake.revision} opencode.peer_ready=v2:t9:5151:${fake.revision}`,
          ])
          expect(commands.filter((command) => /^(kill|rm) /.test(command) && !/ t[1-4]$/.test(command))).toEqual([])
        }),
    ),
  )

  const unlisted: ReadonlyArray<{ name: string; files: Record<string, string> }> = [
    { name: "a non-zero exit", files: { ls: listing(), "ls.exit": "1" } },
    { name: "malformed JSON", files: { ls: "terminals: t1" } },
    { name: "JSON without terminals", files: { ls: "{}" } },
  ]
  unlisted.forEach((item) =>
    it.live(`fails closed when hc ls returns ${item.name}`, () =>
      Effect.gen(function* () {
        // Unspawned, and a primed canonical terminal: neither path continues past unresolved discovery.
        yield* withFakeHc({ ...item.files, "get.run": liveTerminal(), send: admitted }, (fake) =>
          Effect.gen(function* () {
            const failure = yield* fake.run({}).pipe(Effect.flip)
            expect(failure).toBeInstanceOf(ToolFailure)
            expect(failure.message).toContain("could not list existing terminals")
            expect(mutating(yield* fake.commands)).toEqual([])
            expect(yield* fake.sent).toBe("")
          }),
        )
        yield* withFakeHc({ ...item.files, send: admitted }, (fake) =>
          Effect.gen(function* () {
            const token = `v2:t9:4242:${fake.revision}`
            yield* fake.setGet(liveTerminal(ownedLabels({ "opencode.primed": token, "opencode.peer_ready": token })))
            const failure = yield* fake.run({}).pipe(Effect.flip)
            expect(failure.message).toContain("could not list existing terminals")
            expect(fake.calls.resolved).toBe(0)
            expect(mutating(yield* fake.commands)).toEqual([])
          }),
        )
      }),
    ),
  )

  const unverifiable: ReadonlyArray<{ name: string; files: Record<string, string>; detail?: string }> = [
    { name: "a non-zero exit", files: { "get.t1": ownedAt("t1"), "get.t1.exit": "1" } },
    // An exit configured without a response must not be masked as a vanished terminal.
    { name: "a non-zero exit with no output", files: { "get.t1.exit": "1" }, detail: "hc get t1 exited 1" },
    {
      name: "a non-zero exit configured for every lookup",
      files: { "get.exit": "2" },
      detail: "hc get t1 exited 2",
    },
    {
      name: "exit 3 without a not_found error",
      files: { "get.t1": JSON.stringify({ error: { kind: "unavailable" } }), "get.t1.exit": "3" },
    },
    { name: "malformed JSON", files: { "get.t1": "live" } },
    { name: "another terminal's address", files: { "get.t1": ownedAt("t2") } },
  ]
  unverifiable.forEach((item) =>
    it.live(`fails closed when a listed candidate's hc get returns ${item.name}`, () =>
      withFakeHc(
        { ...item.files, ls: listing("t1"), "get.run": liveTerminal(ownedLabels(migrationOwner)), send: admitted },
        (fake) =>
          Effect.gen(function* () {
            const failure = yield* fake.run({ activation: "act_1", epoch: 3 }).pipe(Effect.flip)
            expect(failure).toBeInstanceOf(ToolFailure)
            expect(failure.message).toContain("could not list existing terminals")
            if (item.detail) expect(failure.message).toContain(item.detail)
            expect((yield* fake.commands).slice(-1)).toEqual(["get t1"])
            expect(mutating(yield* fake.commands)).toEqual([])
            expect(yield* fake.sent).toBe("")
          }),
      ),
    ),
  )

  it.live("skips a listed candidate whose hc get exits 3 with not_found and continues", () =>
    withFakeHc(
      {
        ls: listing("t1"),
        "get.t1": JSON.stringify({ error: { kind: "not_found", message: "no terminal" } }),
        "get.t1.exit": "3",
        "get.run": liveTerminal(ownedLabels(migrationOwner)),
        send: admitted,
      },
      (fake) =>
        Effect.gen(function* () {
          yield* fake.run({ activation: "act_1", epoch: 3 })
          const changes = mutating(yield* fake.commands)
          expect(changes[0]).toStartWith("run ")
          expect(changes.filter((command) => /^(kill|rm) /.test(command))).toEqual([])
        }),
    ),
  )

  const unretired = [
    { name: "kill", file: "kill.t1.exit", changes: ["kill t1"] },
    { name: "rm", file: "rm.t1.exit", changes: ["kill t1", "rm t1"] },
  ]
  unretired.forEach((item) =>
    it.live(`fails closed when an owned earlier incarnation's hc ${item.name} fails`, () =>
      withFakeHc(
        {
          ls: listing("t1"),
          "get.t1": ownedAt("t1"),
          [item.file]: "1",
          "get.run": liveTerminal(ownedLabels(migrationOwner)),
          send: admitted,
        },
        (fake) =>
          Effect.gen(function* () {
            const failure = yield* fake.run({ activation: "act_1", epoch: 3 }).pipe(Effect.flip)
            expect(failure.message).toContain("could not retire the earlier terminal")
            expect(failure.message).toContain("(t1)")
            expect(mutating(yield* fake.commands)).toEqual(item.changes)
            expect(yield* fake.sent).toBe("")
            expect(yield* fake.labels).toBe("")
          }),
      ),
    ),
  )

  it.live("validates the persona, retires an alternate beside a primed terminal, and sends only the follow-up", () =>
    withFakeHc({ send: admitted, ls: listing("t9", "t1"), "get.t1": ownedAt("t1") }, (fake) =>
      Effect.gen(function* () {
        const token = `v2:t9:4242:${fake.revision}`
        yield* fake.setGet(
          liveTerminal(ownedLabels({ ...migrationOwner, "opencode.primed": token, "opencode.peer_ready": token })),
        )
        const overBudget = yield* fake
          .run({
            activation: "act_1",
            epoch: 3,
            resolveInitialPrompt: () => Effect.fail(new ToolFailure({ message: "OVER_BUDGET" })),
          })
          .pipe(Effect.flip)
        expect(overBudget.message).toBe("OVER_BUDGET")
        expect(yield* fake.commands).toEqual(["get opencode-fake-worker", migrationLs, "get t1"])
        expect(yield* fake.sent).toBe("")

        yield* fake.run({ activation: "act_1", epoch: 3 })
        expect(fake.calls.resolved).toBe(2)
        expect(mutating(yield* fake.commands)).toEqual(["kill t1", "rm t1", "send t9"])
        expect(yield* fake.sent).toBe("FAKE_TASK\n")

        // Once the alternate is gone, a clean follow-up resolves nothing.
        yield* fake.write("ls", listing("t9"))
        yield* fake.run({ activation: "act_1", epoch: 3 })
        expect(fake.calls.resolved).toBe(2)
        expect(mutating(yield* fake.commands)).toEqual(["kill t1", "rm t1", "send t9", "send t9"])
        expect(yield* fake.sent).toBe("FAKE_TASK\nFAKE_TASK\n")
      }),
    ),
  )

  it.live("retries a same-name v2 baseline in place while retiring a separate owned alternate", () =>
    withFakeHc(
      {
        get: liveTerminal(ownedLabels(migrationOwner)),
        ls: listing("t9", "t1"),
        "get.t1": ownedAt("t1", { "opencode.primed": "t1:4000:REV" }),
        send: admitted,
      },
      (fake) =>
        Effect.gen(function* () {
          yield* fake.run({ activation: "act_1", epoch: 3 })
          expect(fake.calls.resolved).toBe(1)
          expect(mutating(yield* fake.commands)).toEqual([
            "kill t1",
            "rm t1",
            "send t9",
            `label --json t9 opencode.primed=v2:t9:4242:${fake.revision} opencode.peer_ready=v2:t9:4242:${fake.revision}`,
          ])
          expect(yield* fake.sent).toContain("FAKE_BASELINE")
        }),
    ),
  )
})

// Waits in real time (bounded) for a fake hc to reach a state, for tests that race a real child process.
const until = (condition: Effect.Effect<boolean>) =>
  condition.pipe(
    Effect.flatMap((done) => (done ? Effect.void : Effect.fail("pending" as const))),
    Effect.retry({ schedule: Schedule.spaced("20 millis") }),
    Effect.timeout("10 seconds"),
    Effect.orDie,
  )

const refusals = [
  { name: "a missing terminal (hc get exits 3)", get: undefined },
  {
    name: "a finished terminal",
    get: (token: string) =>
      JSON.stringify({
        address: "t9",
        state: "finished",
        pid: 4242,
        labels: ownedLabels({ "opencode.primed": token, "opencode.peer_ready": token }),
      }),
  },
  {
    name: "a live terminal without a pid",
    get: (token: string) => liveTerminal(ownedLabels({ "opencode.primed": token, "opencode.peer_ready": token }), null),
  },
  {
    name: "another owner",
    get: (token: string) =>
      liveTerminal(
        ownedLabels({ "opencode.session": "ses_other", "opencode.primed": token, "opencode.peer_ready": token }),
      ),
  },
  {
    name: "another activation and epoch",
    get: (token: string) =>
      liveTerminal(
        ownedLabels({
          "opencode.activation": "act_2",
          "opencode.epoch": "3",
          "opencode.primed": token,
          "opencode.peer_ready": token,
        }),
      ),
    activation: "act_1",
    epoch: 2,
  },
  {
    name: "a protocol other than v2",
    get: (token: string) =>
      liveTerminal(ownedLabels({ "opencode.protocol": "v1", "opencode.primed": token, "opencode.peer_ready": token })),
  },
  {
    name: "no priming label",
    get: (token: string) => liveTerminal(ownedLabels({ "opencode.peer_ready": token })),
  },
  {
    name: "no peer-readiness label",
    get: (token: string) => liveTerminal(ownedLabels({ "opencode.primed": token })),
  },
  {
    name: "tokens copied from an earlier incarnation after a respawn",
    get: (token: string) =>
      liveTerminal(ownedLabels({ "opencode.primed": token, "opencode.peer_ready": token }), 5151, "t10"),
  },
  {
    name: "valid readiness labels plus a non-string label",
    get: (token: string) =>
      JSON.stringify({
        address: "t9",
        state: "live",
        pid: 4242,
        labels: { ...ownedLabels({ "opencode.primed": token, "opencode.peer_ready": token }), extra: 123 },
      }),
  },
]

describe.skipIf(process.platform === "win32")("HerdrCli peer delivery", () => {
  refusals.forEach((item) =>
    it.live(`refuses ${item.name} alike in sendPeer, the helper's send and its --read`, () =>
      withFakeHc({ send: admitted }, (fake) =>
        Effect.gen(function* () {
          if (item.get) yield* fake.setGet(item.get(`v2:t9:4242:${fake.revision}`))
          const options = { activation: item.activation, epoch: item.epoch }
          const failure = yield* fake.sendPeer(options).pipe(Effect.flip)
          expect(failure).toBeInstanceOf(ToolFailure)
          expect(failure.message).toContain("Herdr teammate fake-worker (opencode-fake-worker) is not ready/primed yet")
          const sent = yield* fake.peerSend(options)
          expect(sent.exitCode).toBe(1)
          expect(sent.stderr).toContain("Herdr teammate fake-worker (opencode-fake-worker) is not ready/primed yet")
          const read = yield* fake.peerRead(options)
          expect(read.exitCode).toBe(1)
          expect(read.stdout).toBe("")
          expect(read.stderr).toContain("Herdr teammate fake-worker (opencode-fake-worker) is not ready/primed yet")
          // The same reason from all three: one predicate.
          expect(read.stderr.trim()).toBe(failure.message)
          expect(sent.stderr.trim()).toBe(failure.message)
          expect(yield* fake.commands).toEqual([
            "get opencode-fake-worker",
            "get opencode-fake-worker",
            "get opencode-fake-worker",
          ])
          expect(yield* fake.readArgs).toBe("")
          expect(yield* fake.sent).toBe("")
          expect(yield* fake.labels).toBe("")
        }),
      ),
    ),
  )

  it.live("sends a peer message once to a primed worker's validated address without labelling it", () =>
    withFakeHc({ send: admitted, screen: "reply" }, (fake) =>
      Effect.gen(function* () {
        const token = `v2:t9:4242:${fake.revision}`
        yield* fake.setGet(liveTerminal(ownedLabels({ "opencode.primed": token, "opencode.peer_ready": token })))
        const answer = yield* fake.sendPeer({ message: "PEER_TASK_ONE" })
        expect(answer).toBe("REPLY_TO PEER_TASK_ONE")
        expect(fake.calls.resolved).toBe(0)
        expect(yield* fake.commands).toEqual(["get opencode-fake-worker", "read t9", "send t9", "read t9"])
        expect(yield* fake.sent).toBe("PEER_TASK_ONE\n")
        expect(yield* fake.labels).toBe("")
      }),
    ),
  )

  const unconfirmed = [
    {
      name: "started: false",
      send: JSON.stringify({ started: false, wait: { ended: true, reason: "status", status: "idle" } }),
    },
    {
      name: "wait.reason not_started",
      send: JSON.stringify({ started: null, wait: { ended: true, reason: "not_started" } }),
    },
  ]
  unconfirmed.forEach((item) =>
    it.live(`fails a peer message on a zero-exit ${item.name} without labelling`, () =>
      withFakeHc({ send: item.send }, (fake) =>
        Effect.gen(function* () {
          const token = `v2:t9:4242:${fake.revision}`
          yield* fake.setGet(liveTerminal(ownedLabels({ "opencode.primed": token, "opencode.peer_ready": token })))
          const failure = yield* fake.sendPeer().pipe(Effect.flip)
          expect(failure).toBeInstanceOf(ToolFailure)
          expect(failure.message).toContain("could not confirm")
          expect(failure.message).toContain("before resending")
          expect((yield* fake.commands).filter((command) => command.startsWith("label"))).toEqual([])
          expect(yield* fake.labels).toBe("")
        }),
      ),
    ),
  )

  it.live("interrupts the validated address when a peer message is cancelled mid-send", () =>
    withFakeHc({ send: admitted, "send.hold": "" }, (fake) =>
      Effect.gen(function* () {
        const token = `v2:t9:4242:${fake.revision}`
        yield* fake.setGet(liveTerminal(ownedLabels({ "opencode.primed": token, "opencode.peer_ready": token })))
        const failure = yield* fake
          .sendPeer({ cancel: until(fake.commands.pipe(Effect.map((commands) => commands.includes("send t9")))) })
          .pipe(Effect.flip)
        expect(failure.message).toBe("Herdr worker was stopped")
        expect(yield* fake.commands).toEqual(["get opencode-fake-worker", "read t9", "send t9", "interrupt t9"])
        expect(yield* fake.labels).toBe("")
      }),
    ),
  )

  it.live("releases a peer message waiting on the terminal lock when cancelled, without leaking the lock", () =>
    withFakeHc({ send: admitted, "send.hold": "" }, (fake) =>
      Effect.gen(function* () {
        const token = `v2:t9:4242:${fake.revision}`
        yield* fake.setGet(liveTerminal(ownedLabels({ "opencode.primed": token, "opencode.peer_ready": token })))
        const stopFirst = yield* Deferred.make<void>()
        const stopSecond = yield* Deferred.make<void>()
        const first = yield* fake
          .sendPeer({ message: "PEER_FIRST", cancel: Deferred.await(stopFirst) })
          .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
        yield* until(fake.commands.pipe(Effect.map((commands) => commands.includes("send t9"))))
        // The second message resolves the core without starting it and waits on the lock the first one holds.
        const second = yield* fake
          .sendPeer({ message: "PEER_SECOND", cancel: Deferred.await(stopSecond) })
          .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
        yield* Effect.yieldNow
        expect(second.pollUnsafe()).toBeUndefined()
        expect(yield* fake.commands).toEqual(["get opencode-fake-worker", "read t9", "send t9"])
        expect(yield* fake.serverStarts).toBe(0)
        yield* Deferred.succeed(stopSecond, undefined)
        expect((yield* Fiber.join(second)).message).toBe("Herdr worker was stopped")
        expect(yield* fake.commands).toEqual(["get opencode-fake-worker", "read t9", "send t9"])

        yield* Deferred.succeed(stopFirst, undefined)
        expect((yield* Fiber.join(first)).message).toBe("Herdr worker was stopped")
        expect((yield* fake.commands).filter((command) => command.startsWith("interrupt"))).toEqual(["interrupt t9"])

        // Neither cancelled caller kept the lock: the next message gets it and is delivered.
        yield* fake.remove("send.hold")
        yield* fake.sendPeer({ message: "PEER_THIRD" }).pipe(Effect.timeout("15 seconds"))
        expect(yield* fake.sent).toBe("PEER_FIRST\nPEER_THIRD\n")
        expect(yield* fake.labels).toBe("")
      }),
    ),
  )

  it.live("reads a primed teammate's screen as plain text from its validated address", () =>
    withFakeHc({}, (fake) =>
      Effect.gen(function* () {
        const token = `v2:t9:4242:${fake.revision}`
        yield* fake.setGet(liveTerminal(ownedLabels({ "opencode.primed": token, "opencode.peer_ready": token })))
        const read = yield* fake.peerRead()
        expect(read.exitCode).toBe(0)
        expect(read.stdout).toBe("FAKE_SCREEN\n")
        expect(yield* fake.readArgs).toBe("--lines 120 -- t9\n")
        // A terminal name resolves to the same teammate, and the read still targets the address.
        expect((yield* fake.peerRead({ args: ["opencode-fake-worker"] })).exitCode).toBe(0)
        expect(yield* fake.readArgs).toBe("--lines 120 -- t9\n--lines 120 -- t9\n")
        expect(yield* fake.commands).toEqual([
          "get opencode-fake-worker",
          "read t9",
          "get opencode-fake-worker",
          "read t9",
        ])

        // Usage errors and unknown teammates run no hc command at all.
        const usage = [[], ["fake-worker", "extra"]]
        yield* Effect.forEach(usage, (args) =>
          fake.peerRead({ args }).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                expect(result.exitCode).toBe(1)
                expect(result.stderr).toContain("Usage: --read <worker-id>")
              }),
            ),
          ),
        )
        const unknown = yield* fake.peerRead({ args: ["stranger"] })
        expect(unknown.exitCode).toBe(1)
        expect(unknown.stderr).toContain("Unknown Herdr teammate")
        expect(yield* fake.commands).toHaveLength(4)

        // After a same-name respawn the stale tokens no longer match, so nothing is read.
        yield* fake.setGet(
          liveTerminal(ownedLabels({ "opencode.primed": token, "opencode.peer_ready": token }), 5151, "t10"),
        )
        const respawned = yield* fake.peerRead()
        expect(respawned.exitCode).toBe(1)
        expect(respawned.stderr).toContain("not ready/primed yet")
        expect((yield* fake.commands).filter((command) => command.startsWith("read"))).toHaveLength(2)
      }),
    ),
  )
})

describe.skipIf(process.platform === "win32")("HerdrCli one-shot fallback", () => {
  it.live("delivers the cached persona to each fresh process with one manifest read", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        withEnv(
          {
            PATH: `${dir.path}${path.delimiter}${process.env.PATH}`,
            OPENCODE_HERDR_HC: "0",
            XDG_DATA_HOME: "/app/data",
            [Herdr.userDirsEnv]: "{}",
          },
          () =>
            Effect.gen(function* () {
              const global = yield* Global.Service
              const processes = yield* AppProcess.Service
              const setup = yield* countedStorage
              yield* writeScript(
                path.join(dir.path, "claude"),
                String.raw`#!/bin/sh
env | grep '^XDG_' > "$0.dirs"
n=$(ls "$0".stdin.* 2>/dev/null | wc -l | tr -d ' ')
cat > "$0.stdin.$n"
echo '{"is_error":false,"result":"ONE_SHOT_OK"}'
`,
              )
              const manifest = sizedManifest("ONE-SHOT-SKILL", 8 * 1024)
              const skill = yield* importSkill(setup.fs, setup.data, "one-shot", manifest)
              const worker = { id: "solo", engine: "claude" as const, rules: "SOLO-RULES", importedSkills: [skill] }
              expect(HerdrCli.supportsHc(worker, global, processes)).toBe(false)

              const task = (text: string) =>
                HerdrCli.persona(worker, setup.storage).pipe(
                  Effect.flatMap((personal) =>
                    HerdrCli.run({
                      worker,
                      mode: "programming",
                      directory: dir.path,
                      prompt: `${personal}\n\n${text}`,
                      global,
                      processes,
                    }),
                  ),
                )
              expect(yield* task("FIRST_TASK")).toBe("ONE_SHOT_OK")
              expect(yield* task("SECOND_TASK")).toBe("ONE_SHOT_OK")
              // The profile's folders stay with OpenCode: the user has set none of their own here.
              expect(yield* readText(path.join(dir.path, "claude.dirs"))).toBe("")
              const first = yield* readText(path.join(dir.path, "claude.stdin.0"))
              const second = yield* readText(path.join(dir.path, "claude.stdin.1"))
              ;[first, second].forEach((stdin) => {
                expect(stdin).toContain("SOLO-RULES")
                expect(stdin).toContain(manifest)
              })
              expect(first).toContain("FIRST_TASK")
              expect(second).toContain("SECOND_TASK")
              expect(setup.reads).toHaveLength(1)
            }),
        ),
      ),
    ),
  )
})
