import { Effect } from "effect"
import { chmod, readFile } from "node:fs/promises"
import path from "node:path"

export const longReply = `  Leading spaces stay.\n${"Every line of the reply arrives.\n".repeat(600)}\nTHE END\n`

/**
 * One script that speaks Claude's stream-json, Codex's app-server protocol or Antigravity's ACP, by the name it runs
 * as. It logs what it receives, and the prompt chooses what it does: `LONG` answers with a long text, `RUN <command>`
 * asks for approval first, `WRITE <file>` writes to the project, `ASK <json>` asks a teammate with the team's MCP tool,
 * `HANG` never ends the turn, and `CRASH` exits. It keeps a conversation as a file, so an unknown one cannot be resumed.
 */
const script = `import fs from "node:fs"
import path from "node:path"
import readline from "node:readline"

const cli = path.basename(process.argv[1])
const dir = process.env.FAKE_CLI_DIR
const argv = process.argv.slice(2)
const log = (entry) => fs.appendFileSync(path.join(dir, "log"), JSON.stringify({ cli, ...entry }) + "\\n")
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n")
const saved = (id) => path.join(dir, "conversation-" + id)
const longReply = ${JSON.stringify(longReply)}
log({ argv })

const waiting = new Map()
let interrupt = () => {}
// What the agent does with a prompt; \`say\` sends one message and \`ask\` resolves to whether it may run the command.
const act = async (prompt, say, ask, team) => {
  log({ prompt })
  const last = prompt.split("\\n").findLast((line) => /^(LONG|RUN|WRITE|ASK|HANG|CRASH)\\b/.test(line)) ?? ""
  const [verb, ...rest] = last.split(" ")
  const arg = rest.join(" ")
  if (verb === "LONG") return say(longReply)
  if (verb === "RUN") return say("Working on it."), say((await ask(arg)) + ": " + arg)
  if (verb === "ASK") {
    say("I need help.")
    const question = JSON.parse(arg)
    const answer = await call(team, "tools/call", { name: "ask_teammate", arguments: question })
    return say(question.to + (answer.isError ? " failed: " : " said: ") + answer.content[0].text)
  }
  if (verb === "WRITE") {
    try { fs.writeFileSync(arg, "x"); return say("written") } catch (error) { return say("refused " + error.code) }
  }
  if (verb === "HANG") return new Promise((resolve) => { interrupt = resolve; log({ hanging: true }) })
  if (verb === "CRASH") { process.stderr.write("fake crash"); process.exit(3) }
  say(cli + " heard: " + prompt.split("\\n").filter((line) => !line.startsWith("<")).at(-1))
}

// One request to the team's MCP server, as the CLI was told to reach it.
const call = async (team, method, params) => {
  const response = await fetch(team.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: team.authorization },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  })
  const text = await response.text()
  return JSON.parse(text.split("\\n").find((line) => line.startsWith("data: {")).slice(6)).result
}

const lines = readline.createInterface({ input: process.stdin })
lines.on("close", () => process.exit(0))

if (cli === "claude") {
  const flag = (name) => argv.find((arg) => arg.startsWith(name + "="))?.slice(name.length + 1)
  const resume = flag("--resume")
  const id = resume ?? flag("--session-id")
  const server = JSON.parse(flag("--mcp-config") ?? "{}").mcpServers?.och_team
  const team = server && { url: server.url, authorization: server.headers.Authorization.replace("\${OCH_TEAM_TOKEN}", process.env.OCH_TEAM_TOKEN) }
  const result = (value) => send({ is_error: false, session_id: id, ...value, type: "result" })
  if (resume && !fs.existsSync(saved(resume))) {
    result({ is_error: true, errors: ["No conversation found with session ID: " + resume] })
    process.exit(1)
  }
  lines.on("line", async (line) => {
    const message = JSON.parse(line)
    if (message.type === "control_response") return waiting.get(message.response.request_id)(message.response.response)
    if (message.type === "control_request") { log({ interrupted: true }); return interrupt() }
    fs.writeFileSync(saved(id), "")
    let text
    await act(
      message.message.content,
      (value) => { text = value; send({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text }] } }) },
      (command) => new Promise((resolve) => {
        waiting.set("ask", (answer) => { log({ answer }); resolve(answer.behavior === "allow" ? "ran" : "denied") })
        send({ type: "control_request", request_id: "ask", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command } } })
      }),
      team,
    )
    result({ result: text })
  })
} else {
  let next = 0
  let team
  const reply = (id, result) => send({ jsonrpc: "2.0", id, result })
  const refuse = (id, message) => send({ jsonrpc: "2.0", id, error: { code: -32600, message } })
  const request = (method, params) => new Promise((resolve) => {
    const id = "ask-" + next++
    waiting.set(id, resolve)
    send({ jsonrpc: "2.0", id, method, params })
  })
  const open = (id) => { fs.writeFileSync(saved(id), ""); return id }
  lines.on("line", async (line) => {
    const { id, method, params, result } = JSON.parse(line)
    if (!method) { log({ answer: result }); return waiting.get(id)(result) }
    if (method !== "initialized") log({ method, params })
    if (method === "initialize") return reply(id, {})
    const servers = cli === "codex" ? params?.config?.["mcp_servers.och_team"] : params?.mcpServers?.[0]
    if (servers) team = { url: servers.url, authorization: servers.http_headers?.Authorization ?? servers.headers[0].value }
    if (cli === "codex") {
      if (method === "thread/start") return reply(id, { thread: { id: open("thread-" + process.pid) } })
      if (method === "thread/resume")
        return fs.existsSync(saved(params.threadId)) ? reply(id, { thread: { id: params.threadId } }) : refuse(id, "no rollout found")
      if (method === "turn/interrupt") { log({ interrupted: true }); reply(id, {}); return interrupt() }
      if (method !== "turn/start") return
      reply(id, { turn: { id: "turn" } })
      const notify = (name, extra) => send({ jsonrpc: "2.0", method: name, params: { threadId: params.threadId, ...extra } })
      await act(
        params.input[0].text,
        (text) => notify("item/completed", { item: { type: "agentMessage", text } }),
        async (command) => (await request("item/commandExecution/requestApproval", { threadId: params.threadId, command })).decision === "accept" ? "ran" : "denied",
        team,
      )
      return notify("turn/completed", { turn: { id: "turn", status: "completed" } })
    }
    if (method === "session/new") return reply(id, { sessionId: open("agy-" + process.pid) })
    if (method === "session/resume")
      return fs.existsSync(saved(params.sessionId)) ? reply(id, {}) : refuse(id, "Failed to read session")
    if (method === "session/cancel") { log({ interrupted: true }); return interrupt() }
    if (method !== "session/prompt") return reply(id, {})
    let count = 0
    await act(
      params.prompt[0].text,
      (text) => {
        const messageId = "step-" + count++
        for (const part of text.match(/[^]{1,997}/g))
          send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: part } } } })
      },
      async (command) => (await request("session/request_permission", {
        toolCall: { kind: "execute", title: command, rawInput: { CommandLine: command } },
        options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }],
      })).outcome.optionId === "yes" ? "ran" : "denied",
      team,
    )
    reply(id, { stopReason: "end_turn" })
  })
}
`

export interface Entry {
  readonly cli: string
  readonly argv?: readonly string[]
  readonly prompt?: string
  readonly method?: string
  readonly params?: Record<string, unknown>
  readonly answer?: unknown
  readonly hanging?: boolean
  readonly interrupted?: boolean
}

/** Installs the fakes in `directory`; run with it first on PATH and as FAKE_CLI_DIR. */
export const installFakeCli = (directory: string) =>
  Effect.promise(() =>
    Promise.all(
      ["claude", "codex", "agy"].map(async (name) => {
        const file = path.join(directory, name)
        await Bun.write(file, `#!${process.execPath}\n${script}`)
        await chmod(file, 0o755)
      }),
    ),
  )

export const fakeCliLog = (directory: string) =>
  Effect.promise(async () =>
    (await readFile(path.join(directory, "log"), "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line): Entry => JSON.parse(line)),
  )
