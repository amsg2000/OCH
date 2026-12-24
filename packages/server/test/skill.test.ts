import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Effect } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

it.live("lists configured skills and reads their files", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-skill-endpoint-")))
    yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, "skills", "demo"), { recursive: true }))
    yield* Effect.promise(() =>
      fs.writeFile(
        path.join(tmp.path, "skills", "demo", "SKILL.md"),
        "---\nname: demo\ndescription: Demo skill\n---\nbody\n",
      ),
    )
    yield* Effect.promise(() =>
      fs.writeFile(path.join(tmp.path, "opencode.json"), JSON.stringify({ skills: [path.join(tmp.path, "skills")] })),
    )
    const server = yield* serveRoutes({
      database: { path: ":memory:" },
      config: { directory: tmp.path },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    yield* server.pluginsLoaded(tmp.path)
    const url = new URL("/api/skill", "http://opencode.local")
    url.searchParams.set("location[directory]", tmp.path)
    const response = yield* Effect.promise(() => server.fetch(url))

    expect(response.status).toBe(200)
    const body: unknown = yield* Effect.promise(() => response.json())
    if (!isRecord(body) || !Array.isArray(body["data"])) throw new Error("Expected a skill list response")
    expect(body["data"].some((skill) => isRecord(skill) && skill["name"] === "demo")).toBeTrue()

    const file = (id: string, name: string) => {
      const url = new URL(`/api/experimental/skill/${id}/file/${name}`, "http://opencode.local")
      url.searchParams.set("location[directory]", tmp.path)
      return Effect.promise(() => server.fetch(url))
    }
    const found = yield* file("demo", "SKILL.md")
    expect(found.status).toBe(200)
    expect(yield* Effect.promise(() => found.text())).toBe("body\n")
    const missingFile = yield* file("demo", "other.md")
    expect(missingFile.status).toBe(404)
    expect(yield* Effect.promise(() => missingFile.json())).toMatchObject({ _tag: "FileNotFoundError" })
    const unsafe = yield* file("demo", "..%2Fsecret")
    expect(unsafe.status).toBe(404)
    expect(yield* Effect.promise(() => unsafe.json())).toMatchObject({ _tag: "FileNotFoundError" })
    // The router itself refuses a path that isn't valid percent-encoding.
    expect((yield* file("demo", "%ZZ")).status).toBe(404)
    const missingSkill = yield* file("missing", "SKILL.md")
    expect(missingSkill.status).toBe(404)
    expect(yield* Effect.promise(() => missingSkill.json())).toMatchObject({ _tag: "SkillNotFoundError" })
  }),
)

it.live("turns skills off and on, and takes a removed skill's folder out of the skills folder", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-skill-manage-")))
    const folder = path.join(tmp.path, "skills")
    const add = (name: string, directory = path.join(folder, name)) =>
      Effect.promise(async () => {
        await fs.mkdir(directory, { recursive: true })
        await fs.writeFile(
          path.join(directory, "SKILL.md"),
          `---\nname: ${name}\ndescription: ${name} skill\n---\nbody\n`,
        )
      })
    yield* add("demo")
    yield* add("other")
    const single = path.join(tmp.path, "single")
    yield* add("single", single)
    const config = path.join(tmp.path, "opencode.jsonc")
    yield* Effect.promise(() =>
      fs.writeFile(
        config,
        `{
  // Mine.
  "skills": [${JSON.stringify(folder)}, ${JSON.stringify(single)}],
  "policies": [{ "action": "tool.use", "resource": "shell:rm *", "effect": "deny" }]
}
`,
      ),
    )
    const server = yield* serveRoutes({
      database: { path: ":memory:" },
      config: { directory: tmp.path },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    yield* server.pluginsLoaded(tmp.path)
    const request = (pathname: string, init?: RequestInit) => {
      const url = new URL(pathname, "http://opencode.local")
      url.searchParams.set("location[directory]", tmp.path)
      return Effect.promise(() => server.fetch(url, init))
    }
    const names = (pathname: string) =>
      Effect.gen(function* () {
        const response = yield* request(pathname)
        expect(response.status).toBe(200)
        const body: unknown = yield* Effect.promise(() => response.json())
        if (!isRecord(body) || !Array.isArray(body["data"])) throw new Error("Expected a skill list response")
        return body["data"].filter(isRecord)
      })
    const installed = (id: string) =>
      names("/api/experimental/skill").pipe(Effect.map((list) => list.find((skill) => skill["id"] === id)))
    const use = (skills: Record<string, boolean>) =>
      request("/api/experimental/config", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ skill_use: skills }),
      })

    expect(yield* installed("demo")).toMatchObject({ enabled: true, locked: false, removable: true })
    // The folder the settings name is the skill itself: taking it away would leave the setting pointing nowhere.
    expect(yield* installed("single")).toMatchObject({ removable: false })

    expect((yield* use({ demo: false })).status).toBe(204)
    expect((yield* names("/api/skill")).some((skill) => skill["id"] === "demo")).toBeFalse()
    expect(yield* installed("demo")).toMatchObject({ name: "demo", enabled: false, locked: false, removable: true })
    const saved = yield* Effect.promise(() => fs.readFile(config, "utf8"))
    expect(saved).toContain("// Mine.")
    expect(saved).toContain('"shell:rm *"')

    expect((yield* use({ demo: true })).status).toBe(204)
    expect((yield* names("/api/skill")).some((skill) => skill["id"] === "demo")).toBeTrue()
    expect(yield* Effect.promise(() => fs.readFile(config, "utf8"))).not.toContain("skill.use")

    expect((yield* request("/api/experimental/skill/missing", { method: "DELETE" })).status).toBe(404)
    expect((yield* request("/api/experimental/skill/single", { method: "DELETE" })).status).toBe(400)
    expect((yield* request("/api/experimental/skill/demo", { method: "DELETE" })).status).toBe(204)
    expect(yield* Effect.promise(() => fs.readdir(folder))).toEqual(["other"])
  }),
)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
