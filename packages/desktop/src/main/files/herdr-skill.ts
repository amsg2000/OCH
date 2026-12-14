import { randomUUID } from "node:crypto"
import { copyFile, lstat, mkdir, opendir, readFile, rm } from "node:fs/promises"
import path from "node:path"
import { Option, Schema } from "effect"
import { Herdr } from "@opencode/schema/herdr"

const maxEntries = 512

const maxBytes = 16 * 1024 * 1024

const decodeSkillID = Schema.decodeUnknownOption(Herdr.ImportedSkill.fields.id)

export async function removeHerdrSkill(id: string, data: string): Promise<void> {
  const valid = Option.getOrUndefined(decodeSkillID(id))

  if (!valid) return

  const target = path.join(data, Herdr.importedSkillsFolder, valid)
  await rm(target, { recursive: true, force: true }).catch(() => undefined)
}

export async function importHerdrSkill(source: string, data: string): Promise<Herdr.SkillImport> {
  const manifest = path.join(source, "SKILL.md")
  const directory = await lstat(source).catch(() => undefined)
  const info = await lstat(manifest).catch(() => undefined)

  if (!directory?.isDirectory() || !info?.isFile()) return { status: "invalid" }

  if (info.size > Herdr.maxSkillManifestBytes) return { status: "too-large" }

  const id = randomUUID()
  const root = path.join(data, Herdr.importedSkillsFolder)
  const destination = path.join(root, id)
  const budget = { entries: 0, bytes: 0 }

  const result = await copySkill(source, destination, root, budget)
    .then(async (fits) => {
      if (!fits) return { status: "too-large" } as const

      const content = await readFile(path.join(destination, "SKILL.md"))

      if (content.byteLength > Herdr.maxSkillManifestBytes) return { status: "too-large" } as const

      const text = new TextDecoder("utf-8", { fatal: true }).decode(content)

      if (!text.trim() || text.includes("\0")) return { status: "invalid" } as const

      return {
        status: "imported",
        skill: { id, name: path.basename(source).slice(0, 120), bytes: content.byteLength },
      } as const
    })
    .catch(() => ({ status: "failed" }) as const)

  if (result.status !== "imported") await rm(destination, { recursive: true, force: true }).catch(() => undefined)

  return result
}

async function copySkill(
  source: string,
  destination: string,
  root: string,
  budget: { entries: number; bytes: number },
): Promise<boolean> {
  await mkdir(destination, { recursive: true, mode: 0o700 })

  for await (const entry of await opendir(source)) {
    const input = path.join(source, entry.name)

    // A chosen ancestor may contain the import store. Never recurse into our own copies or Git internals.
    if (input === root || entry.name === ".git" || (!entry.isFile() && !entry.isDirectory())) continue

    if (++budget.entries > maxEntries) return false

    const output = path.join(destination, entry.name)

    if (entry.isDirectory()) {
      if (!(await copySkill(input, output, root, budget))) return false

      continue
    }

    const info = await lstat(input)

    if (!info.isFile()) continue

    budget.bytes += info.size

    if (budget.bytes > maxBytes) return false

    await copyFile(input, output)
  }

  return true
}
