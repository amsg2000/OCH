import type { SessionInfo } from "@opencode/client/promise"
import { Herdr } from "@opencode/schema/herdr"
import { Option, Schema } from "effect"

const decodeMembership = Schema.decodeUnknownOption(Herdr.Membership)

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.MutableJson))

export function herdrMembershipJson(member: Herdr.Membership) {
  return decodeJson(JSON.stringify(member))
}

export function readHerdrMembership(metadata: SessionInfo["metadata"]) {
  if (metadata?.herdr !== undefined) return Option.getOrUndefined(decodeMembership(metadata.herdr))
}

function teamCatalog(catalog: Herdr.Settings["catalog"], profile: Herdr.Profile) {
  if (!catalog) return

  const tools = new Set(profile.workers.flatMap((worker) => Herdr.cliID(worker) ?? []))

  return tools.size ? catalog.filter((tool) => tools.has(tool.id)) : undefined
}

export function herdrMembership(
  saved: Herdr.Settings | undefined,
  mode: Herdr.Selection | undefined,
): Herdr.Membership | undefined {
  if (!mode) return

  const custom = Herdr.customPersona(saved, mode)

  if (!custom && mode !== "planning" && mode !== "programming") return

  const profile = custom ?? Herdr.profile(saved, mode === "planning" ? mode : "programming")
  const coordinator = Herdr.coordinator(saved)
  const catalog = teamCatalog(saved?.catalog, profile)

  const selected = custom
    ? { personas: [custom] }
    : {
        [mode]: {
          rules: profile.rules,
          skills: profile.skills,
          importedSkills: profile.importedSkills,
          workers: profile.workers,
        },
      }

  const needsPlanning = mode === "programming" || custom?.behavior === "programming"
  const planning = needsPlanning ? Herdr.profile(saved, "planning") : undefined
  const planningCatalog = planning && teamCatalog(saved?.catalog, planning)

  return {
    mode,
    settings: { ...selected, ...(coordinator && { coordinator }), ...(catalog && { catalog }) },
    ...(planning && { planning: { profile: planning, ...(planningCatalog && { catalog: planningCatalog }) } }),
  }
}
