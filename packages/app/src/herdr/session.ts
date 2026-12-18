import type { SessionInfo } from "@opencode/client/promise"
import { Herdr } from "@opencode/schema/herdr"
import { uuid } from "@opencode/util/uuid"
import { Option, Schema } from "effect"

const decodeMembership = Schema.decodeUnknownOption(Herdr.Membership)

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.MutableJson))

export function herdrMembershipJson(member: Herdr.Membership) {
  return decodeJson(JSON.stringify(member))
}

export function readHerdrMembership(metadata: SessionInfo["metadata"]) {
  if (metadata?.herdr !== undefined) return Option.getOrUndefined(decodeMembership(metadata.herdr))
}

export function activeHerdrPersonas(
  saved: Herdr.Settings | undefined,
  member: Herdr.Membership | undefined,
  mode: Herdr.Selection | undefined,
): readonly Herdr.CustomPersona[] {
  const list = saved?.personas ?? []
  const current = Herdr.customPersona(member?.settings, mode)

  return current && !list.some((entry) => entry.id === current.id) ? [...list, current] : list
}

export function buildSessionHerdrMetadata(
  info: SessionInfo,
  saved: Herdr.Settings | undefined,
  selected: Herdr.Selection | undefined,
) {
  const next = herdrMembership(saved, selected)

  if (selected && !next) return

  const current = info.metadata ?? {}

  if (!next && current.herdr === undefined) return

  const rest = Object.fromEntries(Object.entries(current).filter(([key]) => key !== "herdr"))

  return next ? { ...rest, herdr: herdrMembershipJson({ ...next, activation: uuid() }) } : rest
}

/**
 * The session's team with each worker turned on or off as Settings has it now, or undefined when nothing differs.
 * Everything else in the team stays as it was when the session chose it.
 */
export function herdrWorkerStates(member: Herdr.Membership, saved: Herdr.Settings | undefined) {
  const mode = member.mode ?? "programming"
  const custom = Herdr.customPersona(member.settings, mode)
  const fixed = mode === "planning" || mode === "programming" ? member.settings[mode] : undefined

  const savedTeam = custom
    ? Herdr.customPersona(saved, custom.id)
    : fixed && Herdr.profile(saved, mode === "planning" ? "planning" : "programming")

  const persona = custom && Herdr.withWorkerStates(custom, savedTeam)
  const team = fixed && Herdr.withWorkerStates(fixed, savedTeam)
  const planning = member.planning && Herdr.withWorkerStates(member.planning.profile, Herdr.profile(saved, "planning"))

  if (persona === custom && team === fixed && planning === member.planning?.profile) return

  return {
    ...member,
    settings: {
      ...member.settings,
      ...(persona && {
        personas: member.settings.personas?.map((entry) => (entry.id === persona.id ? persona : entry)),
      }),
      ...(team && { [mode]: team }),
    },
    ...(member.planning && planning && { planning: { ...member.planning, profile: planning } }),
  }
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

/** The folder a session's exported files start in: its project's root, else its own folder. */
export function herdrProjectDirectory(
  session: Pick<SessionInfo, "projectID" | "location">,
  projects: readonly { readonly id?: string; readonly worktree: string }[],
) {
  // Every folder without its own project shares the "global" row, so that row never names this session's folder.
  const project = session.projectID === "global" ? undefined : projects.find((item) => item.id === session.projectID)

  return project?.worktree ?? session.location.directory
}
