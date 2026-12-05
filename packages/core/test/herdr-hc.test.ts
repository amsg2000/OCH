import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { chmod } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { HerdrDaemon } from "@opencode/core/persistent-pty/herdr"
import { HerdrSession } from "@opencode/core/session/herdr"
import { HerdrCli } from "@opencode/core/tool/plugin/herdr-cli"
import { which } from "@opencode/core/util/which"
import { Session } from "@opencode/schema/session"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { withEnv } from "./fixture/env"
import { tempGlobalLayer } from "./fixture/global"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const hcPath = which("hc", undefined, path.join(homedir(), ".local", "bin"))
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Global.node, AppProcess.node]), [Global.node.replace(tempGlobalLayer)]),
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
            yield* Effect.promise(async () => {
              const claudeFile = path.join(dir.path, "claude")
              const agyFile = path.join(dir.path, "agy")
              await Bun.write(claudeFile, claudeScript)
              await Bun.write(agyFile, agyScript)
              await chmod(claudeFile, 0o755)
              await chmod(agyFile, 0o755)
            })

            const architect = { id: "architect", engine: "claude" as const, cliModel: "opus" }
            const critic = { id: "critic", engine: "antigravity" as const, cliModel: "gemini-test" }

            return yield* Effect.gen(function* () {
              expect(HerdrCli.supportsHc(architect, global, processes)).toBe(true)

              // Turn 1: architect pre-boots critic and messages critic directly over hc.
              const first = yield* HerdrCli.runHc({
                worker: architect,
                terminalName: architectTerminal,
                sessionID,
                mode: "planning",
                directory: dir.path,
                initialPrompt: "ASK_CRITIC",
                followupPrompt: "ASK_CRITIC",
                teammates: [{ worker: critic, terminalName: criticTerminal }],
                global,
                processes,
              })
              expect(first).toContain("ARCHITECT_TURN_1:CRITIC_ACK:DIRECT_PEER_OK")

              // Turn 2: architect and critic run in parallel; architect reuses its existing hc session (turn 2).
              const [second, parallelCritic] = yield* Effect.all(
                [
                  HerdrCli.runHc({
                    worker: architect,
                    terminalName: architectTerminal,
                    sessionID,
                    mode: "planning",
                    directory: dir.path,
                    initialPrompt: "SHOULD_NOT_BE_SENT",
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
                    initialPrompt: "DIRECT_CRITIC_TASK",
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
})
