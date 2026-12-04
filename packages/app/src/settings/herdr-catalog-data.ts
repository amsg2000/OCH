import { Herdr } from "@opencode/schema/herdr"

export function defaultCliCatalog(): Herdr.Cli[] {
  return [
    {
      id: "antigravity",
      defaultModel: "gemini-4-neon-high",
      models: [
        ...["low", "medium", "high", "xhigh"].map((effort) => `gemini-4-neon-${effort}`),
        ...["low", "medium", "high"].map((effort) => `gemini-4-carbon-${effort}`),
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

