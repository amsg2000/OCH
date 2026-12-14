import { describe, expect } from "bun:test"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, FileSystem, Schema } from "effect"
import { ChildProcess } from "effect/process"
import { randomUUID } from "node:crypto"
import { chmod } from "node:fs/promises"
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
import { tempGlobalLayer } from "./fixture/global"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const hcPath = which("hc", undefined, path.join(homedir(), ".local", "bin"))
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Global.node, AppProcess.node, LayerNodePlatform.filesystem]), [
    Global.node.replace(tempGlobalLayer),
  ]),
)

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

describe.skipIf(process.platform === "win32" || !hcPath)("HerdrCli persistent hc workers", () => {
  it.live("keeps worker sessions alive across turns, runs in parallel, and supports direct hc peer messaging", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        withEnv({ PATH: `${dir.path}${path.delimiter}${path.dirname(hcPath!)}${path.delimiter}${process.env.PATH}` }, () =>
          Effect.gen(function* () {
            const global = yield* Global.Service
            const processes = yield* AppProcess.Service
            const daemon = HerdrDaemon.make(HerdrDaemon.profilePath(global), global, processes)
            if (!daemon) return yield* Effect.die("Expected HerdrDaemon on POSIX")

            const sessionID = Session.ID.make("ses_herdr_hc_test")
            const architectTerminal = HerdrSession.terminalName(sessionID, "architect")
            const criticTerminal = HerdrSession.terminalName(sessionID, "critic")

            // Interactive fake claude: keeps a turn counter and talks directly to critic via hc when asked.
            const claudeScript = `#!/bin/sh
printf '\\033]7501;state=idle\\033\\\\'
turn=0
while IFS= read -r line; do
  case "$line" in
    *"ASK_CRITIC"*)
      turn=$((turn + 1))
      printf '\\033]7501;state=working\\033\\\\'
      hc send --wait --timeout 15 ${criticTerminal} "PING_FROM_ARCHITECT" >/dev/null 2>&1 || true
      peer=$(hc read --lines 20 ${criticTerminal} 2>/dev/null | grep "CRITIC_ACK" | tail -n 1)
      echo "ARCHITECT_TURN_$turn:$peer"
      printf '\\033]7501;state=idle\\033\\\\'
      ;;
    *"SECOND_TURN"*)
      turn=$((turn + 1))
      printf '\\033]7501;state=working\\033\\\\'
      echo "ARCHITECT_REMEMBERED_TURN_$turn"
      printf '\\033]7501;state=idle\\033\\\\'
      ;;
  esac
done
`
            // Interactive fake agy: stays alive and replies to direct hc messages from architect.
            const agyScript = `#!/bin/sh
printf '\\033]7501;state=idle\\033\\\\'
while IFS= read -r line; do
  case "$line" in
    *"PING_FROM_ARCHITECT"*)
      printf '\\033]7501;state=working\\033\\\\'
      echo "CRITIC_ACK:DIRECT_PEER_OK"
      printf '\\033]7501;state=idle\\033\\\\'
      ;;
    *"DIRECT_CRITIC_TASK"*)
      printf '\\033]7501;state=working\\033\\\\'
      echo "CRITIC_PARALLEL_OK"
      printf '\\033]7501;state=idle\\033\\\\'
      ;;
  esac
done
`
            yield* writeScript(path.join(dir.path, "claude"), claudeScript)
            yield* writeScript(path.join(dir.path, "agy"), agyScript)

            const architect: Herdr.Persona & { engine: "claude" } = { id: "architect", engine: "claude", cliModel: "opus" }
            const critic: Herdr.Persona & { engine: "antigravity" } = {
              id: "critic",
              engine: "antigravity",
              cliModel: "gemini-test",
            }

            return yield* Effect.gen(function* () {
              expect(HerdrCli.supportsHc(architect, global, processes)).toBe(true)

              // Turn 1: architect pre-boots critic and messages critic directly over hc.
              const first = yield* HerdrCli.runHc({
                worker: architect,
                terminalName: architectTerminal,
                sessionID,
                mode: "planning",
                directory: dir.path,
                personaRevision: HerdrInstructions.personaRevision(architect),
                resolveInitialPrompt: () => Effect.succeed("ASK_CRITIC"),
                followupPrompt: "ASK_CRITIC",
                teammates: [{ worker: critic, terminalName: criticTerminal }],
                global,
                processes,
              })
              expect(first).toContain("ARCHITECT_TURN_1:CRITIC_ACK:DIRECT_PEER_OK")

              // Turn 2: architect and critic run in parallel; architect reuses its primed hc session, while the
              // pre-booted critic was never primed and receives its baseline.
              const [second, parallelCritic] = yield* Effect.all(
                [
                  HerdrCli.runHc({
                    worker: architect,
                    terminalName: architectTerminal,
                    sessionID,
                    mode: "planning",
                    directory: dir.path,
                    personaRevision: HerdrInstructions.personaRevision(architect),
                    resolveInitialPrompt: () => Effect.succeed("SHOULD_NOT_BE_SENT"),
                    followupPrompt: "SECOND_TURN",
                    global,
                    processes,
                  }),
                  HerdrCli.runHc({
                    worker: critic,
                    terminalName: criticTerminal,
                    sessionID,
                    mode: "planning",
                    directory: dir.path,
                    personaRevision: HerdrInstructions.personaRevision(critic),
                    resolveInitialPrompt: () => Effect.succeed("DIRECT_CRITIC_TASK"),
                    followupPrompt: "SHOULD_NOT_SKIP_INITIAL_PROMPT",
                    global,
                    processes,
                  }),
                ],
                { concurrency: "unbounded" },
              )
              expect(second).toContain("ARCHITECT_REMEMBERED_TURN_2")
              expect(parallelCritic).toContain("CRITIC_PARALLEL_OK")

              // Live hc workers are discoverable by session label for the API/UI.
              const listed = yield* daemon.listSession(sessionID)
              expect(listed.map((item) => item.name).sort()).toEqual([architectTerminal, criticTerminal].sort())

              // Session cleanup kills both hc terminals.
              yield* daemon.cleanupSession(sessionID)
            }).pipe(Effect.ensuring(daemon.stop.pipe(Effect.ignore)))
          }),
        ),
      ),
    ),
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
                  readText(capture).pipe(
                    Effect.map((text) => ({ text: text.slice(from), end: text.length })),
                  )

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
                  const token1 = `${incarnation1.address}:${incarnation1.pid}:${revision}`
                  expect(incarnation1.pid).toBeGreaterThan(0)
                  expect(incarnation1.labels["opencode.primed"]).toBe(token1)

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
                    `${incarnation2.address}:${incarnation2.pid}:${revision}`,
                  )

                  // A label copied from an earlier incarnation is never trusted.
                  yield* hc(["label", "--json", terminalName, `opencode.primed=${token1}`])
                  expect(yield* turn("TASK_FOUR")).toContain("DONE_TASK_FOUR")
                  expect(calls.resolved).toBe(3)
                  const fourth = yield* received(third.end)
                  expect(fourth.text).toContain("ALPHA-RULES")
                  expect((yield* terminal).labels["opencode.primed"]).toBe(
                    `${incarnation2.address}:${incarnation2.pid}:${revision}`,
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
})

// A scripted hc that records each command, so outcomes the real core rarely produces can be driven exactly.
const fakeHc = String.raw`#!/bin/sh
D="$FAKE_HC_DIR"
cmd="$1"
shift
case "$cmd" in
  server) echo '{}' ;;
  get)
    echo get >> "$D/log"
    [ -f "$D/get" ] || exit 1
    cat "$D/get" ;;
  run)
    echo run >> "$D/log"
    if [ -f "$D/get.run" ]; then cp "$D/get.run" "$D/get"; fi
    echo '{}' ;;
  send)
    echo send >> "$D/log"
    for text; do :; done
    printf '%s\n' "$text" >> "$D/sent"
    if [ -f "$D/send" ]; then cat "$D/send"; fi
    exit "$(cat "$D/send.exit" 2>/dev/null || echo 0)" ;;
  label)
    echo "label $*" >> "$D/log"
    code="$(cat "$D/label.exit" 2>/dev/null || echo 0)"
    if [ "$code" = 0 ]; then echo "$*" >> "$D/labels"; fi
    exit "$code" ;;
  read) echo '{"text":"FAKE_SCREEN"}' ;;
  *)
    echo "$cmd" >> "$D/log"
    echo '{}' ;;
esac
`

const liveTerminal = (labels: Record<string, string> = {}, pid: number | null = 4242) =>
  JSON.stringify({ address: "t9", state: "live", pid, labels })
const admitted = JSON.stringify({
  started: true,
  status: "idle",
  wait: { ended: true, reason: "status", status: "idle" },
})

const withFakeHc = <A, E, R>(
  files: Record<string, string>,
  body: (input: {
    run: (options: {
      worker?: Herdr.Persona & { engine: Herdr.BuiltInCli }
      resolveInitialPrompt?: () => Effect.Effect<string, ToolFailure>
    }) => Effect.Effect<string, ToolFailure>
    calls: { resolved: number }
    revision: string
    commands: Effect.Effect<string[]>
    sent: Effect.Effect<string>
    labels: Effect.Effect<string>
  }) => Effect.Effect<A, E, R>,
) =>
  tmpdirScoped().pipe(
    Effect.flatMap((dir) =>
      withEnv(
        { PATH: `${dir.path}${path.delimiter}${process.env.PATH}`, FAKE_HC_DIR: dir.path, OPENCODE_HERDR_HC: undefined },
        () =>
          Effect.gen(function* () {
            const global = yield* Global.Service
            const processes = yield* AppProcess.Service
            yield* writeScript(path.join(dir.path, "hc"), fakeHc)
            yield* writeScript(path.join(dir.path, "claude"), "#!/bin/sh\nexit 0\n")
            yield* Effect.promise(() =>
              Promise.all(Object.entries(files).map(([name, text]) => Bun.write(path.join(dir.path, name), text))),
            )
            const worker = { id: "fake-worker", engine: "claude" as const, rules: "FAKE-RULES" }
            const revision = HerdrInstructions.personaRevision(worker)
            const calls = { resolved: 0 }
            return yield* body({
              calls,
              revision,
              run: (options) =>
                HerdrCli.runHc({
                  worker: options.worker ?? worker,
                  terminalName: "opencode-fake-worker",
                  sessionID: "ses_fake_hc",
                  mode: "programming",
                  directory: dir.path,
                  personaRevision: revision,
                  resolveInitialPrompt: () =>
                    Effect.sync(() => calls.resolved++).pipe(
                      Effect.andThen(options.resolveInitialPrompt?.() ?? Effect.succeed("FAKE_BASELINE\n\nFAKE_TASK")),
                    ),
                  followupPrompt: "FAKE_TASK",
                  global,
                  processes,
                }),
              commands: readText(path.join(dir.path, "log")).pipe(
                Effect.map((text) => text.split("\n").filter(Boolean)),
              ),
              sent: readText(path.join(dir.path, "sent")),
              labels: readText(path.join(dir.path, "labels")),
            })
          }),
      ),
    ),
  )

describe.skipIf(process.platform === "win32")("HerdrCli hc priming fail-safes", () => {
  const indeterminate = [
    {
      name: "started: false",
      send: JSON.stringify({ started: false, wait: { ended: true, reason: "status", status: "idle" } }),
    },
    { name: "wait.reason not_started", send: JSON.stringify({ started: null, wait: { ended: true, reason: "not_started" } }) },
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
      }),
    ),
  )

  it.live("accepts started: null from a CLI without OSC 7501 status and labels the live incarnation", () =>
    withFakeHc(
      {
        get: liveTerminal(),
        send: JSON.stringify({ started: null, status: null, wait: { ended: false, reason: "timeout", status: null } }),
      },
      (fake) =>
        Effect.gen(function* () {
          yield* fake.run({})
          expect(fake.calls.resolved).toBe(1)
          expect(yield* fake.labels).toBe(`--json t9 opencode.primed=t9:4242:${fake.revision}\n`)
        }),
    ),
  )

  it.live("sends only the task to a terminal whose label matches its live incarnation", () =>
    withFakeHc({ send: admitted }, (fake) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            path.join(process.env.FAKE_HC_DIR!, "get"),
            liveTerminal({ "opencode.primed": `t9:4242:${fake.revision}` }),
          ),
        )
        yield* fake.run({})
        expect(fake.calls.resolved).toBe(0)
        expect(yield* fake.sent).toBe("FAKE_TASK\n")
        expect((yield* fake.commands).filter((command) => command.startsWith("label"))).toEqual([])
      }),
    ),
  )

  it.live("re-sends the baseline to a terminal without a live pid and never trusts or writes its label", () =>
    withFakeHc({ send: admitted }, (fake) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            path.join(process.env.FAKE_HC_DIR!, "get"),
            liveTerminal({ "opencode.primed": `t9:4242:${fake.revision}` }, null),
          ),
        )
        const answer = yield* fake.run({})
        expect(answer).toContain("no live process id")
        expect(fake.calls.resolved).toBe(1)
        expect(yield* fake.sent).toContain("FAKE_BASELINE")
        expect((yield* fake.commands).filter((command) => command.startsWith("label"))).toEqual([])
      }),
    ),
    10_000,
  )

  it.live("re-reads a newly spawned terminal for its pid before labelling it", () =>
    withFakeHc({ "get.run": liveTerminal(), send: admitted }, (fake) =>
      Effect.gen(function* () {
        yield* fake.run({})
        const commands = yield* fake.commands
        expect(commands.slice(0, 2)).toEqual(["get", "run"])
        expect(commands.indexOf("get", 2)).toBeLessThan(commands.indexOf("send"))
        expect(yield* fake.labels).toBe(`--json t9 opencode.primed=t9:4242:${fake.revision}\n`)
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
      yield* withFakeHc({ "get.run": liveTerminal(), send: admitted }, (fake) =>
        Effect.gen(function* () {
          const failure = yield* fake.run({ worker: oversized, resolveInitialPrompt }).pipe(Effect.flip)
          expect(failure.message).toContain("Herdr Settings")
          expect(failure.message).toContain('"oversized"')
          expect(yield* fake.commands).toEqual(["get"])
          expect(yield* fake.sent).toBe("")
        }),
      )

      // Pre-booted worker: no baseline is typed into the live terminal.
      yield* withFakeHc({ get: liveTerminal(), send: admitted }, (fake) =>
        Effect.gen(function* () {
          const failure = yield* fake.run({ worker: oversized, resolveInitialPrompt }).pipe(Effect.flip)
          expect(failure.message).toContain("Herdr Settings")
          expect(failure.message).toContain('"oversized"')
          expect(yield* fake.commands).toEqual(["get"])
          expect(yield* fake.sent).toBe("")
        }),
      )
    }),
  )
})

describe.skipIf(process.platform === "win32")("HerdrCli one-shot fallback", () => {
  it.live("delivers the cached persona to each fresh process with one manifest read", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        withEnv({ PATH: `${dir.path}${path.delimiter}${process.env.PATH}`, OPENCODE_HERDR_HC: "0" }, () =>
          Effect.gen(function* () {
            const global = yield* Global.Service
            const processes = yield* AppProcess.Service
            const setup = yield* countedStorage
            yield* writeScript(
              path.join(dir.path, "claude"),
              String.raw`#!/bin/sh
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
