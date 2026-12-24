import { Effect } from "effect"
import { chmod, readFile } from "node:fs/promises"
import path from "node:path"

export const longReply = `  Leading spaces stay.\n${"Every line of the reply arrives.\n".repeat(600)}\nTHE END\n`

/**
 * One script that speaks Claude's stream-json, Codex's app-server protocol or Antigravity's ACP, by the name it runs
 * as. It logs what it receives, and the prompt chooses what it does: `LONG` answers with a long text, `RUN <command>`
 * announces the command and asks for approval first, `HALF <text>` starts a message and, when it is stopped, passes it off as complete as Claude does, `WRITE <file>` writes to the project, `ASK <json>` asks a teammate with the team's MCP tool,
 * `ELICIT <json>` makes Codex pass on an MCP server's request, `HANG` never ends the turn, and `CRASH` exits. It keeps a
 * conversation as a file, so an unknown one cannot be resumed. It lists its models, and says which one a turn runs on:
 * `REROUTE <model>` makes Codex switch to another.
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
if (cli === "agy" && argv[0] === "models") {
  process.stdout.write("Fetching available models...\\ngemini-new-high\\tGemini New (High)\\n")
  process.exit(0)
}

const fragments = (text) => text.match(/[^]{1,997}/g)
const waiting = new Map()
let interrupt = () => {}
let cancelled = false
// What the agent does with a prompt; \`say\` sends one message and \`ask\` resolves to whether it may run the command.
const act = async (prompt, { write, end, ask }, team, elicit, reroute) => {
  log({ prompt })
  const say = (text) => { write(text); end(text) }
  const last = prompt.split("\\n").findLast((line) => /^(LONG|HALF|RUN|WRITE|ASK|ELICIT|REROUTE|HANG|CRASH)\\b/.test(line)) ?? ""
  const [verb, ...rest] = last.split(" ")
  const arg = rest.join(" ")
  if (verb === "LONG") return say(longReply)
  if (verb === "HALF") return write(arg), new Promise((resolve) => { interrupt = () => { end(arg); resolve() }; log({ hanging: true }) })
  if (verb === "RUN") return say("Working on it."), say((await ask(arg)) + ": " + arg)
  if (verb === "ELICIT") return say("elicitation: " + (await elicit(JSON.parse(arg))).action)
  if (verb === "REROUTE") return reroute(arg), say("rerouted")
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
    if (message.type === "control_request" && message.request.subtype === "initialize")
      return send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { models: [
        { value: "default", displayName: "Default (recommended)" },
        { value: "opus", displayName: "Opus New" },
      ] } } })
    if (message.type === "control_request") { log({ interrupted: true }); return interrupt() }
    fs.writeFileSync(saved(id), "")
    send({ type: "system", subtype: "init", model: "claude-" + (flag("--model") ?? "default") + "-new" })
    let text
    const stream = (event) => send({ type: "stream_event", parent_tool_use_id: null, event })
    const write = (value) => {
      stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })
      for (const part of fragments(value)) stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: part } })
    }
    await act(
      message.message.content,
      {
        write,
        end: (value) => { text = value; send({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text }] } }) },
        ask: (command) => new Promise((resolve) => {
          waiting.set("ask", (answer) => { log({ answer }); resolve(answer.behavior === "allow" ? "ran" : "denied") })
          send({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "tool", name: "Bash", input: { command } }] } })
          send({ type: "control_request", request_id: "ask", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command } } })
        }),
      },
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
      if (method === "model/list") return reply(id, { data: [{ id: "one", model: "gpt-new", displayName: "GPT New" }], nextCursor: null })
      if (method === "thread/start") return reply(id, { thread: { id: open("thread-" + process.pid) }, model: params.model ?? "gpt-default" })
      if (method === "thread/resume")
        return fs.existsSync(saved(params.threadId)) ? reply(id, { thread: { id: params.threadId }, model: params.model ?? "gpt-default" }) : refuse(id, "no rollout found")
      if (method === "turn/interrupt") { log({ interrupted: true }); reply(id, {}); return interrupt() }
      if (method !== "turn/start") return
      reply(id, { turn: { id: "turn" } })
      const notify = (name, extra) => send({ jsonrpc: "2.0", method: name, params: { threadId: params.threadId, ...extra } })
      const write = (text) => {
        notify("item/started", { item: { type: "agentMessage", text: "" } })
        for (const delta of fragments(text)) notify("item/agentMessage/delta", { delta })
      }
      await act(
        params.input[0].text,
        {
          write,
          end: (text) => notify("item/completed", { item: { type: "agentMessage", text } }),
          ask: async (command) => {
            notify("item/started", { item: { type: "commandExecution", command: "/bin/zsh -lc '" + command + "'", commandActions: [{ type: "unknown", command }] } })
            return (await request("item/commandExecution/requestApproval", { threadId: params.threadId, command })).decision === "accept" ? "ran" : "denied"
          },
        },
        team,
        (elicitation) => request("mcpServer/elicitation/request", { threadId: params.threadId, turnId: "turn", ...elicitation }),
        (toModel) => notify("model/rerouted", { turnId: "turn", fromModel: "gpt-default", toModel }),
      )
      return notify("turn/completed", { turn: { id: "turn", status: "completed" } })
    }
    if (method === "session/new") return reply(id, { sessionId: open("agy-" + process.pid), models: { currentModelId: "gemini-default-high" } })
    if (method === "session/set_config_option")
      return reply(id, { configOptions: [{ id: "model", currentValue: "gemini-default" }, { id: params.configId, currentValue: params.value }] })
    if (method === "session/resume")
      return fs.existsSync(saved(params.sessionId)) ? reply(id, {}) : refuse(id, "Failed to read session")
    if (method === "session/cancel") { cancelled = true; log({ interrupted: true }); return interrupt() }
    if (method !== "session/prompt") return reply(id, {})
    let count = 0
    const update = (value) => send({ jsonrpc: "2.0", method: "session/update", params: { update: value } })
    const write = (text) => {
      const messageId = "step-" + count++
      for (const part of fragments(text)) update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: part } })
    }
    await act(
      params.prompt[0].text,
      {
        write,
        end: () => {},
        ask: async (command) => {
          const call = { kind: "execute", title: command, rawInput: { CommandLine: command } }
          update({ sessionUpdate: "tool_call", status: "in_progress", ...call })
          return (await request("session/request_permission", {
            toolCall: call,
            options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }],
          })).outcome.optionId === "yes" ? "ran" : "denied"
        },
      },
      team,
    )
    reply(id, { stopReason: cancelled ? "cancelled" : "end_turn" })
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
