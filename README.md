<p align="center"><img src="packages/ui/src/assets/brand/och.png" alt="" width="112"></p>
<h1 align="center">OCH</h1>
<p align="center">A desktop app that lets Claude Code, Codex, Antigravity and OpenCode work as one team.</p>
<p align="center">English | <a href="README.ar.md">العربية</a></p>

> [!IMPORTANT]
> OCH is an unofficial, personal project based on [OpenCode](https://github.com/anomalyco/opencode). It is not built by the OpenCode team or the Herdr team, and it is not affiliated with or endorsed by either of them. Please don't report OCH problems to them.
>
> I made my changes on macOS with the interface in English. Other systems are untested, and other languages, including Arabic, may have rough edges.

## The idea

I already use several coding agents, each in its own terminal, and I was the one carrying messages between them. OCH puts them in one app and lets them work as a team:

1. You write to the team in one conversation, in English or Arabic.
2. Your message goes straight to a worker such as Claude Code, Codex or Antigravity. An Arabic message is translated to English first. The worker's answer comes back to you unchanged.
3. Workers ask each other questions directly, through a tool OCH gives them. They don't type commands into each other's terminals.
4. An OpenCode model coordinates: it writes the plan from the workers' answers, following your rules and skills, and no work package starts until the plan is approved.

OpenCode is an open source AI coding agent. OCH starts from its desktop app (OpenCode 2.4.4) and adds these **Herdr teams**. Claude, Codex and Antigravity workers run on your own command-line subscriptions.

![A conversation with a Herdr team. Colored dots show what each worker is doing, and the plan waits for approval.](assets/screenshots/team.png)

<sub>The screenshots show the real interface with made-up demo data.</sub>

## What I added

### New in 3.2.0

- **Ready teams.** A new team can start from TechDraw or FreeCAD, with rules and skills already written. See [Ready teams](#ready-teams).
- **Skills you control.** Turn a skill off for OCH's own agents or remove it, under Settings → Extensions → Skills. Removed files are kept in OCH's data folder.
- **Current models.** The model list comes live from each command-line tool, and a session shows which model each worker runs.
- **Workers by name.** Type `@` to pick a worker by its name. The mention gets its own color, and new names show up in open sessions.
- **Live work.** You see a worker's text while it is being written, and what it is doing now.
- **Codex tool approvals.** When Codex wants to use an MCP tool, OCH asks you, as it does for other workers.
- **Clearer Herdr settings.** The page is reorganized, Antigravity models are listed once with a separate effort setting, and opening a worker no longer makes the page jump.

### Agent teams

- **Plan, Build or Chat.** Pick what you want done. The **Herdr** switch decides who does it: your team when it is on, or the OpenCode model alone when it is off. Chat always talks to the model directly.
- Plan and Build teams, plus custom teams of your own, each with its own rules, skills and models.
- Workers that run on OpenCode models or on the command-line tools you already use: Claude Code, Antigravity, Codex, or another CLI you add.
- `@name`, `@all` or `@coordinator` picks who gets a message.
- One color per state: green is working, orange has finished, red has stopped and gray is idle.
- An optional Auto mode for Claude workers. It is off by default.

<img src="assets/screenshots/modes.png" alt="A new session with the Plan, Build and Chat menu open and Herdr switched on" width="49%"> <img src="assets/screenshots/agents.png" alt="The Agents pane listing four workers with their state" width="49%">

### Ready teams

Choose **Add team** in the Herdr settings, then **Use** next to a ready team. You can change everything in it afterwards.

- **TechDraw** plans a part and builds it, or makes the drawing of a model you already have. A designer writes the brief, a drafter is the only one who changes the document, and a checker measures the result and answers PASS or FAIL.
- **FreeCAD** builds a parametric model, and a second worker reviews it.

<img src="assets/screenshots/ready-teams.png" alt="A new team in the Herdr settings, offering the ready TechDraw and FreeCAD teams" width="49%"> <img src="assets/screenshots/techdraw.png" alt="A drawing of a mounting plate with a top view, a section and ten dimensions" width="49%">

<sub>Right: a drawing the TechDraw team made in FreeCAD from a written description. Its checker passed it.</sub>

Both need a running FreeCAD whose MCP server has modeling and TechDraw tools, set up in the command-line tools your workers use. I tested TechDraw on one simple part with my own FreeCAD build. The FreeCAD team, assemblies and exported drawings are untested.

### A plan with checks

- Work is split into small packages. No package starts until the team agrees on the plan and it is approved.
- Each package needs a report from the worker who did it and a review. It can also have an acceptance command that must pass.
- A package that fails three times is blocked instead of being retried forever.
- The plan, reports and notes open beside the conversation and stay up to date while the team works. You can export them, translate them, or import an existing plan from a project folder.

![The plan open beside the conversation](assets/screenshots/plan.png)

### The desktop app

- A translucent glass look across the whole app.
- A sidebar with your projects, sessions, library and scheduled tasks.
- Arabic and English interface text, with a right-to-left layout for Arabic.
- Its own name, version, data folder and background service, so it runs apart from a regular OpenCode install.

![The same conversation in the Arabic interface](assets/screenshots/arabic.png)

### OpenCode features that OCH turns on

OpenCode's own releases still keep these behind experimental flags. OCH turns them on by default:

- **Memory** gives every session a shared folder for your preferences and decisions. Once a day a maintenance session sends recent conversations to your default model to tidy that folder, which uses that model's credit.
- **Conversation search** lets the model search the text of your past sessions.
- **Artifacts** let the model publish a page or report. They stay on your computer unless you connect an OpenCode Console account that can share them.

To turn one off, set `home_memory`, `sqlite_fts` or `artifacts` to `false` under `experimental` in OCH's `opencode.json`.

Everything else, including the agent itself, the editor, the model providers and the terminal interface, is the work of OpenCode and its contributors.

## Status

- This is a personal build. I build and use it on macOS with Apple Silicon and the English interface. I have not tested it on Windows or Linux.
- There are no ready-made downloads. Local builds are not signed with an Apple certificate, so macOS may ask for Keychain access again after each update.
- Translation with OpenCode's free models depends on their usage limits and may be refused. You can pick another model in the Herdr settings.

## Build it

You need macOS, [Bun](https://bun.sh) 1.4.4, Node.js, and [herdr-core](https://github.com/herdrdev/herdr-core) installed at `~/.local/bin/hc`. Set `OPENCODE_HC_BINARY` if it is somewhere else.

```bash
bun install

export OPENCODE_CHANNEL=herdr-rc
export OPENCODE_VERSION=$(node -p 'require("./packages/desktop/package.json").version')

(cd packages/cli && OPENCODE_VERSION="$OPENCODE_VERSION+$(date +%s)" bun run build --single)
(cd packages/desktop && bun run build && bun run pack)
```

OCH has its own version number, set in `packages/desktop/package.json`. The number after `+` is different for each build, so an updated app replaces the background service that an earlier build left running.

The app is written to `packages/desktop/dist/mac-arm64/OCH.app`. To use Claude Code, Antigravity or Codex as workers, install and sign in to those tools first.

## Credits and licenses

OCH stands on other people's work, and most of the code in this repository is OpenCode's.

| Project | What OCH uses | License |
| --- | --- | --- |
| [OpenCode](https://github.com/anomalyco/opencode) | The base of the whole app | [MIT](LICENSE), Copyright (c) 2025 opencode |
| [herdr-core](https://github.com/herdrdev/herdr-core) | Runs terminals for command-line workers. The built app bundles it. | [Apache 2.0](packages/desktop/resources/herdr-core-license.txt) |
| The changes in this repository | Everything under "What I added" | [MIT](LICENSE), the same as OpenCode |

- OpenCode's license and full commit history are kept in this repository. For the original project, see [opencode.ai](https://opencode.ai).
- The build also adds `hc-licenses.txt` to the app, with the licenses of the libraries inside herdr-core.
- The OCH app icon combines artwork from the OpenCode and Herdr logos to show what the app joins. Those logos belong to their owners, and the licenses above do not cover them. If you own one of them and want it changed, please open an issue.
- The sidebar layout is inspired by the Claude desktop app and the glass look by Apple's Liquid Glass. OCH is not affiliated with Anthropic or Apple.

OpenCode, Herdr, Claude, Antigravity, Codex, Apple and other product names and logos belong to their owners. Their names are used here only to say what OCH works with or takes after.
