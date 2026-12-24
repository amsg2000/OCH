export * as SkillLibrary from "./library.js"

import type { Skill as SkillSchema } from "@opencode/schema/skill"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import path from "path"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Clock, Context, Effect, Layer, type PlatformError, Schema } from "effect"
import { Config } from "../config.js"
import { ManagedPolicy } from "../managed-policy.js"
import { Skill } from "../skill.js"

/** Where removed skills are kept, under the data folder, so the user can put one back. */
export const removedFolder = "removed-skills"

/** The skill's files are not in a folder of skills: a plugin, an MCP server or a download supplies it. */
export class NotRemovableError extends Schema.TaggedError<NotRemovableError>()("SkillLibrary.NotRemovableError", {
  skill: Schema.String,
}) {}

export interface Interface {
  /** Every skill of this Location, also the ones turned off. */
  readonly list: () => Effect.Effect<SkillSchema.Installed[]>
  /** Takes a skill's files out of its skills folder. The folder is watched, so the skill leaves the list by itself. */
  readonly remove: (
    id: Skill.ID,
  ) => Effect.Effect<void, Skill.NotFoundError | NotRemovableError | PlatformError.PlatformError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SkillLibrary") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const skills = yield* Skill.Service

    /** The folders whose skills the user put there: the config folders', the configured ones, `.claude` and `.agents`. */
    const folders = Effect.fnUntraced(function* () {
      const compatibility = config.compatibility ? yield* config.compatibility() : { claude: [], agents: [] }
      const roots = [
        ...(yield* config.entries()).flatMap((entry) =>
          entry.type === "directory"
            ? [path.join(entry.path, "skill"), path.join(entry.path, "skills")]
            : (entry.info.skills ?? [])
                .map((item) => (item.startsWith("~/") ? path.join(global.home, item.slice(2)) : item))
                .filter((item) => path.isAbsolute(item)),
        ),
        ...[...compatibility.claude, ...compatibility.agents].map((root) => path.join(root, "skills")),
      ]
      const resolved = yield* Effect.forEach(roots, (root) => fs.realPath(root).pipe(Effect.orElseSucceed(() => root)))
      return [...new Set([...roots, ...resolved])]
    })

    return Service.of({
      list: Effect.fn("SkillLibrary.list")(function* () {
        const statements = ManagedPolicy.statements(yield* config.entries())
        const roots = yield* folders()
        const describe = (skill: Skill.Info, enabled: boolean): SkillSchema.Installed => ({
          id: skill.id,
          name: skill.name,
          ...(skill.description === undefined ? {} : { description: skill.description }),
          path: skill.path,
          enabled,
          locked:
            !enabled &&
            ManagedPolicy.decision(
              statements.filter((policy) => policy.action !== "skill.use" || policy.resource !== skill.id),
              "skill.use",
              skill.id,
            ) === "deny",
          removable: files(skill, roots) !== undefined,
        })
        return [
          ...(yield* skills.list()).map((skill) => describe(skill, true)),
          ...(yield* skills.disabled()).map((skill) => describe(skill, false)),
        ]
      }),
      remove: Effect.fn("SkillLibrary.remove")(function* (id) {
        const skill = (yield* skills.get(id)) ?? (yield* skills.disabled()).find((item) => item.id === id)
        if (!skill) return yield* new Skill.NotFoundError({ skill: id })
        const target = files(skill, yield* folders())
        if (!target) return yield* new NotRemovableError({ skill: id })
        const folder = path.join(global.data, removedFolder, String(yield* Clock.currentTimeMillis))
        yield* fs.makeDirectory(folder, { recursive: true })
        // Renaming a link moves the link itself, so a skill another folder shares stays there.
        yield* fs.rename(target, path.join(folder, path.basename(target)))
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Config.node, FSUtil.node, Global.node, Skill.node],
})

/** What removing the skill takes away, or undefined when it has no files of its own in one of `roots`. */
function files(skill: Skill.Info, roots: readonly string[]) {
  const location = Skill.locate(skill)
  if (location._tag === "virtual") return undefined
  const target = path.basename(skill.path) === Skill.manifest ? location.directory : skill.path
  return roots.some((root) => path.resolve(root) !== path.resolve(target) && FSUtil.contains(root, target))
    ? target
    : undefined
}
