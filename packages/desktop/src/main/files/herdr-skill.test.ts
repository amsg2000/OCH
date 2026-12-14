import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Herdr } from "@opencode/schema/herdr"
import { importHerdrSkill, removeHerdrSkill } from "./herdr-skill"

test("copies a skill and its relative references independently of the download", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "opencode-import-skill-"))
  const source = path.join(root, "review-docs")
  const data = path.join(root, "profile")
  // Multi-byte characters make the UTF-8 length differ from the string length.
  const manifest = "---\nname: review-docs\n---\nRead references/checklist.md — vérifier les exemples ✓."

  try {
    await mkdir(path.join(source, "references"), { recursive: true })
    await writeFile(path.join(source, "SKILL.md"), manifest)
    await writeFile(path.join(source, "references", "checklist.md"), "Verify the examples.")

    const result = await importHerdrSkill(source, data)

    if (result.status !== "imported") throw new Error(`Import returned ${result.status}`)

    await rm(source, { recursive: true })
    const copy = path.join(data, Herdr.importedSkillsFolder, result.skill.id)

    expect(result.skill.name).toBe("review-docs")
    expect(result.skill.bytes).toBe(Buffer.byteLength(manifest, "utf8"))
    expect(result.skill.bytes).toBe((await readFile(path.join(copy, "SKILL.md"))).byteLength)
    expect(result.skill.bytes).toBeGreaterThan(manifest.length)
    expect(await readFile(path.join(copy, "SKILL.md"), "utf8")).toBe(manifest)
    expect(await readFile(path.join(copy, "references", "checklist.md"), "utf8")).toBe("Verify the examples.")

    await removeHerdrSkill("../ignored", data)
    expect((await readdir(path.join(data, Herdr.importedSkillsFolder))).length).toBe(1)

    await removeHerdrSkill(result.skill.id, data)
    expect(await readdir(path.join(data, Herdr.importedSkillsFolder))).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test.each([
  { content: undefined, status: "invalid" },
  { content: "   ", status: "invalid" },
  { content: "x".repeat(Herdr.maxSkillManifestBytes + 1), status: "too-large" },
])("rejects an invalid or oversized manifest with $status", async ({ content, status }) => {
  const root = await mkdtemp(path.join(tmpdir(), "opencode-import-skill-"))
  const source = path.join(root, "download")
  const data = path.join(root, "profile")
  const store = path.join(data, Herdr.importedSkillsFolder)

  try {
    await mkdir(source)
    await mkdir(store, { recursive: true })

    if (content !== undefined) await writeFile(path.join(source, "SKILL.md"), content)

    expect(await importHerdrSkill(source, data)).toEqual({ status })
    expect(await readdir(store)).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
