import { Effect, Schema } from "effect"
import { chmod } from "node:fs/promises"
import path from "node:path"

// A scripted hc that records each command, so outcomes the real core rarely produces can be driven exactly.
// `get` answers a lookup with the "get.<target>" file, otherwise (by name or address) with the "get" file, so a
// replacement is simulated by changing it; it exits with "get.<target>.exit", otherwise "get.exit", chosen
// independently of the response, and only a lookup with neither file nor exit configured gets exit-3 not_found;
// a successful `label` also updates that file, as the real core would. `ls` logs its label filters and answers the
// "ls" file (default: no terminals); `kill` and `rm` take a per-target exit from "<cmd>.<target>.exit". `read`
// answers JSON with `--json` and plain text otherwise, and appends its full arguments to "read.args". A "send.hold"
// file keeps `send` running until it is killed, so a test can cancel a send in flight; each `server` call is counted
// in "server".
export const fakeHc = String.raw`import fs from "node:fs"
import path from "node:path"

const at = (name) => path.join(process.env.FAKE_HC_DIR, name)
const text = (name) => (fs.existsSync(at(name)) ? fs.readFileSync(at(name), "utf8") : undefined)
const log = (line) => fs.appendFileSync(at("log"), line + "\n")
const code = (name) => Number(text(name + ".exit") ?? 0)
const [cmd, ...args] = process.argv.slice(2)
const out = (value) => process.stdout.write(value)

if (cmd === "ls") {
  log("ls " + args.filter((arg, index) => args[index - 1] === "--label").join(" "))
  out(text("ls") ?? JSON.stringify({ terminals: [] }) + "\n")
  process.exit(code("ls"))
}

if (cmd === "server") {
  fs.appendFileSync(at("server"), args.join(" ") + "\n")
  out("{}\n")
} else if (cmd === "get") {
  log("get " + args.at(-1))
  // The response and the exit code are chosen independently, per target first; only a lookup with neither
  // configured gets the default exit-3 not_found response.
  const current = text("get." + args.at(-1)) ?? text("get")
  const exit = text("get." + args.at(-1) + ".exit") ?? text("get.exit")
  if (current === undefined && exit === undefined) {
    out(JSON.stringify({ error: { kind: "not_found", message: "no terminal" } }) + "\n")
    process.exit(3)
  }
  out(current ?? "")
  process.exit(Number(exit ?? 0))
} else if (cmd === "run") {
  log("run " + args.filter((arg, index) => args[index - 1] === "--label").join(" "))
  fs.writeFileSync(at("run.program"), args[args.indexOf("--") + 1])
  fs.writeFileSync(at("run.args"), args.slice(args.indexOf("--") + 2).join(" "))
  if (text("get.run") !== undefined) fs.copyFileSync(at("get.run"), at("get"))
  out(text("run.out") ?? JSON.stringify({ address: "t9", state: "live" }))
  process.exit(code("run"))
} else if (cmd === "send") {
  log("send " + args.at(-2))
  fs.appendFileSync(at("sent"), args.at(-1) + "\n")
  fs.writeFileSync(at("sent.last"), args.at(-1))
  if (text("send.hold") !== undefined) await new Promise(() => setInterval(() => {}, 60_000))
  out(text("send") ?? "")
  process.exit(code("send"))
} else if (cmd === "label") {
  log("label " + args.join(" "))
  const exit = code("label")
  const current = text("get")
  if (exit === 0) {
    fs.appendFileSync(at("labels"), args.join(" ") + "\n")
    const info = current === undefined ? undefined : JSON.parse(current)
    if (info && info.address === args[1]) {
      info.labels = info.labels ?? {}
      args.slice(2).forEach((pair) => {
        const key = pair.slice(0, pair.indexOf("="))
        const value = pair.slice(pair.indexOf("=") + 1)
        if (value) info.labels[key] = value
        else delete info.labels[key]
      })
      fs.writeFileSync(at("get"), JSON.stringify(info))
    }
  }
  process.exit(exit)
} else if (cmd === "read") {
  log("read " + args.at(-1))
  fs.appendFileSync(at("read.args"), args.join(" ") + "\n")
  const last = text("sent.last")
  const mode = text("screen")
  // "ack": the worker processed the baseline and printed the joined token it was asked for.
  // "echo": the screen was redrawn with only the wrapped echo of the sent prompt, so the anchor is lost.
  // The "screen.before" and "screen.after" files replace the whole screen before and after the first message.
  // "reply": the worker answered the last message with one distinctive line.
  const ack = last?.match(/HERDR_ACK_ followed immediately by ([0-9a-f]+) and ([0-9a-f]+)/)
  const shown = text(last === undefined ? "screen.before" : "screen.after")
  const screen =
    shown !== undefined
      ? shown
      : last === undefined
        ? "FAKE_SCREEN"
        : mode === "ack" && ack
          ? "FAKE_SCREEN\nHERDR_ACK_" + ack[1] + ack[2] + "\nWORKED"
          : mode === "echo"
            ? last.replace(/(.{37})/g, "$1\n")
            : mode === "reply"
              ? "FAKE_SCREEN\nREPLY_TO " + last
              : "FAKE_SCREEN"
  out(args.includes("--json") ? JSON.stringify({ text: screen }) + "\n" : screen + "\n")
} else {
  log(cmd + " " + args.at(-1))
  out("{}\n")
  process.exit(Number(text(cmd + "." + args.at(-1) + ".exit") ?? code(cmd)))
}
`

// A stateful scripted hc for several named terminals at once. "terminals.json" maps each terminal name to its
// current incarnation; `run` creates a new address and pid, `label` updates the labels of the addressed incarnation,
// `send` records the payload and adds a distinctive "<WORKER>_SCREEN_DELTA_<n>" line to that terminal's screen, and
// `ls` lists the live terminals (all with `--all`) carrying every `--label K=V` it was given.
// Every command is logged to "log.jsonl" with its full arguments, the target it named (a terminal name or address,
// recorded even when the lookup misses) and the terminal name it resolved to.
export const statefulFakeHc = String.raw`import fs from "node:fs"
import path from "node:path"

const at = (name) => path.join(process.env.FAKE_HC_DIR, name)
const state = fs.existsSync(at("terminals.json"))
  ? JSON.parse(fs.readFileSync(at("terminals.json"), "utf8"))
  : { next: 1, terminals: {} }
const save = () => fs.writeFileSync(at("terminals.json"), JSON.stringify(state, null, 2))
const [cmd, ...args] = process.argv.slice(2)
const find = (target) =>
  Object.entries(state.terminals).find(([name, item]) => name === target || item.address === target)
const log = (target, terminal) =>
  fs.appendFileSync(at("log.jsonl"), JSON.stringify({ cmd, args, target, terminal }) + "\n")
const out = (value) => process.stdout.write(value)
const missing = () => {
  out(JSON.stringify({ error: { kind: "not_found", message: "no terminal" } }) + "\n")
  process.exit(3)
}
const admitted = { started: true, status: "idle", wait: { ended: true, reason: "status", status: "idle" } }

if (cmd === "ls") {
  const wanted = args
    .filter((arg, index) => args[index - 1] === "--label")
    .map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)])
  log(wanted.map((pair) => pair.join("=")).join(" "), undefined)
  const matching = Object.entries(state.terminals).filter(
    ([, item]) =>
      (args.includes("--all") || item.state === "live") && wanted.every(([key, value]) => item.labels[key] === value),
  )
  out(JSON.stringify({ terminals: matching.map(([name, item]) => ({ address: item.address, name, state: item.state })) }) + "\n")
  process.exit(0)
}

if (cmd === "run") {
  const name = args[args.indexOf("--name") + 1]
  log(name, name)
  const labels = Object.fromEntries(
    args
      .filter((arg, index) => args[index - 1] === "--label")
      .map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]),
  )
  const id = state.next++
  state.terminals[name] = { address: "t" + id, state: "live", pid: 5000 + id, labels, screen: "BOOT " + name, sent: [] }
  save()
  out(JSON.stringify({ address: "t" + id, state: "live" }) + "\n")
} else if (["get", "read", "send", "label", "kill", "rm", "interrupt", "wait"].includes(cmd)) {
  const target = cmd === "send" ? args.at(-2) : cmd === "label" ? args.find((arg) => !arg.startsWith("--")) : args.at(-1)
  const found = find(target)
  log(target, found?.[0])
  if (!found) missing()
  const name = found[0]
  const item = found[1]
  if (cmd === "get") out(JSON.stringify({ name, address: item.address, state: item.state, pid: item.pid, labels: item.labels }) + "\n")
  if (cmd === "read") out(args.includes("--json") ? JSON.stringify({ text: item.screen }) + "\n" : item.screen + "\n")
  if (cmd === "send") {
    item.sent.push(args.at(-1))
    item.screen += "\n" + (item.labels["opencode.worker"] ?? name).toUpperCase() + "_SCREEN_DELTA_" + item.sent.length
    save()
    out(JSON.stringify(admitted) + "\n")
  }
  if (cmd === "label") {
    args.slice(args.indexOf(target) + 1).forEach((pair) => {
      item.labels[pair.slice(0, pair.indexOf("="))] = pair.slice(pair.indexOf("=") + 1)
    })
    save()
    out("{}\n")
  }
  if (cmd === "kill") {
    item.state = "exited"
    item.pid = null
    save()
    out("{}\n")
  }
  if (cmd === "rm") {
    delete state.terminals[name]
    save()
    out("{}\n")
  }
  if (cmd === "interrupt" || cmd === "wait") out("{}\n")
} else {
  log(args.at(-1), undefined)
  out("{}\n")
}
`

/** Writes `script` as `hc` (a /bin/sh wrapper running it on this Bun) into `directory`, which goes first on PATH. */
export const installFakeHc = (directory: string, script: string) =>
  Effect.promise(async () => {
    await Bun.write(path.join(directory, "hc.mjs"), script)
    await Bun.write(
      path.join(directory, "hc"),
      `#!/bin/sh\nexec '${process.execPath}' '${path.join(directory, "hc.mjs")}' "$@"\n`,
    )
    await chmod(path.join(directory, "hc"), 0o755)
  })

const Terminal = Schema.Struct({
  address: Schema.String,
  state: Schema.String,
  pid: Schema.NullOr(Schema.Number),
  labels: Schema.Record(Schema.String, Schema.String),
  screen: Schema.String,
  sent: Schema.Array(Schema.String),
})
const State = Schema.Struct({ next: Schema.Number, terminals: Schema.Record(Schema.String, Terminal) })
const decodeState = Schema.decodeUnknownSync(Schema.fromJsonString(State))
const Command = Schema.Struct({
  cmd: Schema.String,
  args: Schema.Array(Schema.String),
  target: Schema.optionalKey(Schema.String),
  terminal: Schema.optionalKey(Schema.String),
})
const decodeCommand = Schema.decodeUnknownSync(Schema.fromJsonString(Command))

/** Reads and changes the state of a `statefulFakeHc` installed in `directory`. */
export const statefulFakeHcState = (directory: string) => {
  const file = path.join(directory, "terminals.json")
  const read = Effect.promise(async () =>
    (await Bun.file(file).exists())
      ? decodeState(await Bun.file(file).text())
      : decodeState(JSON.stringify({ next: 1, terminals: {} })),
  )
  return {
    terminal: (name: string) => read.pipe(Effect.map((state) => state.terminals[name])),
    commands: Effect.promise(async () => {
      const log = Bun.file(path.join(directory, "log.jsonl"))
      return (await log.exists())
        ? (await log.text())
            .split("\n")
            .filter(Boolean)
            .map((line) => decodeCommand(line))
        : []
    }),
    /**
     * Replaces a terminal's incarnation as a same-name respawn would: a new address and pid, the labels built from
     * the previous ones and the new incarnation (stale ones copied from before, for example) and a fresh screen.
     */
    respawn: (
      name: string,
      labels: (
        previous: Readonly<Record<string, string>>,
        next: { address: string; pid: number },
      ) => Record<string, string>,
    ) =>
      read.pipe(
        Effect.flatMap((state) =>
          Effect.promise(() => {
            const previous = state.terminals[name]
            const id = state.next
            return Bun.write(
              file,
              JSON.stringify({
                next: id + 1,
                terminals: {
                  ...state.terminals,
                  [name]: {
                    address: `t${id}`,
                    state: "live",
                    pid: 5000 + id,
                    labels: labels(previous?.labels ?? {}, { address: `t${id}`, pid: 5000 + id }),
                    screen: `BOOT ${name}`,
                    sent: [],
                  },
                },
              }),
            )
          }),
        ),
        Effect.asVoid,
      ),
  }
}
