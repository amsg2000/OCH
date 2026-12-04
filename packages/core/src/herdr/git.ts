export * as HerdrGit from "./git.js"

import { HerdrWorkflow } from "@opencode/schema/herdr-workflow"
import { AppProcess } from "@opencode/util/process"
import { Effect } from "effect"
import { ChildProcess } from "effect/process"
import path from "node:path"

const protectedBranches = new Set(["main", "master", "dev"])

export type CommitResult =
  | { readonly committed: true; readonly branch: string; readonly sha: string; readonly files: readonly string[] }
  | { readonly committed: false; readonly reason: string }

function sanitizeRelativeFiles(directory: string, files: readonly string[]): string[] | { error: string } {
  const root = path.resolve(directory)
  const clean: string[] = []
  for (const raw of files) {
    const trimmed = raw.trim()
    if (!trimmed || path.isAbsolute(trimmed)) return { error: `Package file must be a relative path: ${raw}` }
    const resolved = path.resolve(root, trimmed)
    if (resolved !== root && !resolved.startsWith(root + path.sep))
      return { error: `Package file escapes workspace: ${raw}` }
    clean.push(path.relative(root, resolved))
  }
  return [...new Set(clean)]
}

export const commitPackage = Effect.fn("HerdrGit.commitPackage")(function* (input: {
  directory: string
  pkg: HerdrWorkflow.WorkPackage
  branchName?: string
  processes: AppProcess.Interface
}): Effect.fn.Return<CommitResult, Error> {
  const files = sanitizeRelativeFiles(input.directory, input.pkg.files)
  if (!Array.isArray(files)) return yield* Effect.fail(new Error(files.error))
  if (files.length === 0) return { committed: false, reason: "Package declares no files" }

  const git = (args: readonly string[]) =>
    input.processes.run(ChildProcess.make("git", [...args], { cwd: input.directory, stdin: "ignore" }), {
      timeout: "15 seconds",
      maxOutputBytes: 256 * 1024,
      maxErrorBytes: 16 * 1024,
    })

  const inside = yield* git(["rev-parse", "--is-inside-work-tree"])
  if (inside.exitCode !== 0 || inside.stdout.toString("utf8").trim() !== "true")
    return { committed: false, reason: "Workspace is not a git repository" }

  const status = yield* git(["status", "--porcelain=v1", "--", ...files])
  if (status.exitCode !== 0)
    return yield* Effect.fail(new Error(`git status failed: ${status.stderr.toString("utf8").trim()}`))
  const changed = status.stdout
    .toString("utf8")
    .split("\n")
    .map((line) => line.slice(3).trim())
    .filter(Boolean)
    .map((entry) => (entry.includes(" -> ") ? entry.split(" -> ").pop()!.trim() : entry))
  if (changed.length === 0) return { committed: false, reason: "No changes in declared package files" }

  const headRef = yield* git(["symbolic-ref", "--short", "HEAD"])
  let branch = headRef.exitCode === 0 ? headRef.stdout.toString("utf8").trim() : "HEAD"
  if (protectedBranches.has(branch)) {
    const target = input.branchName?.trim() || "herdr-work"
    const switched = yield* git(["checkout", "-B", target])
    if (switched.exitCode !== 0)
      return yield* Effect.fail(new Error(`Could not switch to task branch ${target}: ${switched.stderr.toString("utf8").trim()}`))
    branch = target
  }

  // Stage and commit ONLY the package's declared changed files; never touch unrelated user files.
  const added = yield* git(["add", "--", ...changed])
  if (added.exitCode !== 0)
    return yield* Effect.fail(new Error(`git add failed: ${added.stderr.toString("utf8").trim()}`))

  const message = `${input.pkg.id}: ${input.pkg.title}`
  const committed = yield* git(["commit", "--only", "-m", message, "--", ...changed])
  if (committed.exitCode !== 0)
    return yield* Effect.fail(new Error(`git commit failed: ${committed.stderr.toString("utf8").trim()}`))

  const sha = yield* git(["rev-parse", "--short", "HEAD"])
  return {
    committed: true,
    branch,
    sha: sha.stdout.toString("utf8").trim(),
    files: changed,
  }
})
