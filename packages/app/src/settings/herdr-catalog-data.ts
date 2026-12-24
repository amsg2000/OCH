import type { HerdrCliModel } from "@opencode/client/promise"
import { Herdr } from "@opencode/schema/herdr"

/** The built-in tools. Their models are what the settings show while a CLI has not listed its own. */
export function defaultCliCatalog(): Herdr.Cli[] {
  return [
    {
      id: "antigravity",
      defaultModel: "gemini-4-neon-high",
      models: [
        ...["low", "medium", "high", "xhigh"].map((effort) => `gemini-4-neon-${effort}`),
        ...["low", "medium", "high"].map((effort) => `gemini-4-carbon-${effort}`),
        ...["low", "medium", "high", "xhigh"].map((effort) => `gemini-helium-${effort}`),
        ...["low", "medium", "high", "xhigh"].map((effort) => `gemini-4-hydrogen-${effort}`),
        ...["low", "medium", "high"].map((effort) => `claude-sonnet-5-5-${effort}`),
        ...["low", "medium", "high"].map((effort) => `claude-opus-5-5-${effort}`),
        "gemini-pro-orchestrator-neon",
        "gemini-pro-orchestrator",
        "gemini-pro-orchestrator-argon",
      ],
    },
    { id: "claude", defaultModel: "sonnet", models: ["sonnet", "opus", "haiku", "fable", "opusplan"] },
    {
      id: "codex",
      defaultModel: "gpt-6.2-sol",
      models: [
        "gpt-6.3-astra",
        "gpt-6.2-sol",
        "gpt-6.2-astra",
        "gpt-6.1-terra",
        "gpt-6.1-sol",
        "gpt-6-astra",
        "gpt-6-sol",
        "gpt-6-luna",
        "gpt-5.6-luna",
      ],
    },
  ]
}

/** The models the user added to a tool, without the built-in ones and those its CLI lists itself. */
export function addedModels(tool: Herdr.Cli, offered: readonly HerdrCliModel[]) {
  const builtIn = defaultCliCatalog().find((entry) => entry.id === tool.id)?.models ?? []

  return tool.models.filter((id) => !builtIn.includes(id) && !offered.some((model) => model.id === id))
}

/** What the user can choose for a tool: the models its CLI offers now, then the ones they added. */
export function cliModels(tool: Herdr.Cli, offered: readonly HerdrCliModel[]) {
  if (offered.length === 0) return tool.models.map((id) => ({ id, name: id }))

  return [
    ...offered.map((model) => ({ id: model.id, name: model.name?.trim() || model.id })),
    ...addedModels(tool, offered).map((id) => ({ id, name: id })),
  ]
}

/** What a tool's list shows once: a model, with the IDs it goes by when the tool lists each effort as its own model. */
export type CliModelGroup = {
  id: string
  name: string
  levels: readonly { effort: Herdr.Effort; id: string }[]
}

/** Gathers IDs such as `gemini-4-neon-high` and `gemini-4-neon-low`, which are one model at two efforts. */
export function groupLevels(models: readonly { id: string; name: string }[]): CliModelGroup[] {
  const entries = models.map((model) => {
    const effort = Herdr.Effort.literals.find((level) => model.id.endsWith(`-${level}`))
    const base = effort && model.id.slice(0, -effort.length - 1)

    // Not a level when the rest is a model too: the ID only happens to end that way.
    if (!effort || !base || models.some((other) => other.id === base))
      return { id: model.id, name: model.name, levels: [] }

    return {
      id: base,
      name: model.name === model.id ? base : model.name.replace(/\s*\((?:low|medium|x?-?high|extra high|max)\)$/i, ""),
      levels: [{ effort, id: model.id }],
    }
  })

  const order = (level: { effort: Herdr.Effort }) => Herdr.Effort.literals.indexOf(level.effort)

  return [...Map.groupBy(entries, (entry) => entry.id).values()].flatMap(([first, ...rest]) =>
    first
      ? [
          {
            ...first,
            levels: [first, ...rest].flatMap((entry) => entry.levels).toSorted((a, b) => order(a) - order(b)),
          },
        ]
      : [],
  )
}
