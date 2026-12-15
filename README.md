<h1 align="center">OCH</h1>
<p align="center">A desktop app for running teams of coding agents, built on OpenCode.</p>
<p align="center">English | <a href="README.ar.md">العربية</a></p>

> [!IMPORTANT]
> OCH is an unofficial, personal project based on [OpenCode](https://github.com/anomalyco/opencode). It is not built by the OpenCode team or the Herdr team, and it is not affiliated with or endorsed by either of them. Please don't report OCH problems to them.

## What it is

OpenCode is an open source AI coding agent. OCH starts from its desktop app (version 2.4.4) and adds **Herdr teams**: one coordinator talks to you, several workers do the work, and a plan you approve keeps them on track. Workers that use a command-line tool run in [herdr-core](https://github.com/herdrdev/herdr-core), which keeps their terminals alive in the background.

## What I added

**Agent teams**

- Planning and Programming teams, plus custom teams of your own, each with its own rules, skills and models.
- Workers that run on OpenCode models or on the command-line tools you already use: Claude Code, Antigravity, Codex, or another CLI you add.
- Workers that message each other directly instead of passing everything through the coordinator.
- An optional Auto mode for Claude workers. It is off by default.

**A plan with checks**

- Work is split into small packages. No package starts until the team agrees on the plan and you approve it.
- Each package needs a report from the worker who did it and a review. It can also have an acceptance command that must pass.
- A package that fails three times is blocked instead of being retried forever.

**Plans and reports inside the app**

- The plan and its reports open beside the conversation and stay up to date while the team works.
- Files on the Home page collects each project's plans, reports and notes.
- You can import an existing plan and its reports from a project folder.
- You can export any of these files, or translate them with a model you choose.

**The desktop app**

- An Agents pane that shows the live workers and their terminals.
- Its own name, data folder and background service, so it runs apart from a regular OpenCode install.
- English and Arabic text for the Herdr screens.

Everything else, including the agent itself, the editor, the model providers and the terminal interface, is the work of OpenCode and its contributors.

## Status

- This is a personal build. I use it on macOS with Apple Silicon and have not tested it on other systems.
- There are no ready-made downloads. Local builds are not signed with an Apple certificate, so macOS may ask for Keychain access again after each update.
- Translation with OpenCode's free models depends on their usage limits and may be refused. You can pick another model in the Herdr settings.

## Build it

You need macOS, [Bun](https://bun.sh) 1.4.4, Node.js, and [herdr-core](https://github.com/herdrdev/herdr-core) installed at `~/.local/bin/hc`. Set `OPENCODE_HC_BINARY` if it is somewhere else.

```bash
bun install

export OPENCODE_CHANNEL=herdr-rc
export OPENCODE_VERSION="2.4.4-herdr.rc.$(date +%s)"

(cd packages/cli && bun run build --single)
(cd packages/desktop && bun run build && bun run pack)
```

The app is written to `packages/desktop/dist/mac-arm64/OCH.app`. To use Claude Code, Antigravity or Codex as workers, install and sign in to those tools first.

## Credits and licenses

- **[OpenCode](https://github.com/anomalyco/opencode)** is the base of this project. Copyright (c) 2025 opencode, [MIT License](LICENSE). Its license and full commit history are kept in this repository. For the original project, see [opencode.ai](https://opencode.ai).
- **[herdr-core](https://github.com/herdrdev/herdr-core)** runs the command-line workers' terminals and is bundled in the built app. [Apache License 2.0](packages/desktop/resources/herdr-core-license.txt).
- The changes in this repository are available under the same [MIT License](LICENSE).

OpenCode, Herdr, Claude, Antigravity, Codex and other product names and logos belong to their owners. They are used here only to say what OCH works with.
