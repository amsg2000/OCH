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
  type Mapped = { readonly error: string } | { readonly clean: string }
  const mapped: Mapped[] = files.map((raw) => {
    const trimmed = raw.trim()
    if (!trimmed || path.isAbsolute(trimmed)) return { error: `Package file must be a relative path: ${raw}` }
    const resolved = path.resolve(root, trimmed)
    if (resolved !== root && !resolved.startsWith(root + path.sep))
      return { error: `Package file escapes workspace: ${raw}` }
    return { clean: path.relative(root, resolved) }
  })
  const failure = mapped.find((entry): entry is { readonly error: string } => "error" in entry)
  if (failure) return { error: failure.error }
  return [...new Set(mapped.filter((entry): entry is { readonly clean: string } => "clean" in entry).map((entry) => entry.clean))]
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

  const status = yield* git(["status", "--porcelain=v1", "-z", "--", ...files])
  if (status.exitCode !== 0)
    return yield* Effect.fail(new Error(`git status failed: ${status.stderr.toString("utf8").trim()}`))
  if (status.stdout.length === 0) return { committed: false, reason: "No changes in declared package files" }

  const headRef = yield* git(["symbolic-ref", "--short", "HEAD"])
  const currentBranch = headRef.exitCode === 0 ? headRef.stdout.toString("utf8").trim() : "HEAD"
  const branch = protectedBranches.has(currentBranch)
    ? yield* switchToTaskBranch(git, input.branchName?.trim() || "herdr-work")
    : currentBranch

  // Stage and commit ONLY the package's declared paths; never touch unrelated user files.
  const added = yield* git(["add", "--", ...files])
  if (added.exitCode !== 0)
    return yield* Effect.fail(new Error(`git add failed: ${added.stderr.toString("utf8").trim()}`))

  const message = `${input.pkg.id}: ${input.pkg.title}`
  const committed = yield* git(["commit", "--only", "-m", message, "--", ...files])
  if (committed.exitCode !== 0)
    return yield* Effect.fail(new Error(`git commit failed: ${committed.stderr.toString("utf8").trim()}`))

  const [sha, diffTree] = yield* Effect.all([
    git(["rev-parse", "--short", "HEAD"]),
    git(["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "HEAD"]),
  ])
  const committedFiles = diffTree.stdout.toString("utf8").split("\0").filter(Boolean)
  return {
    committed: true,
    branch,
    sha: sha.stdout.toString("utf8").trim(),
    files: committedFiles.length > 0 ? committedFiles : files,
  }
})

function switchToTaskBranch(git: (args: readonly string[]) => ReturnType<AppProcess.Interface["run"]>, target: string) {
  return Effect.gen(function* () {
    const exists = yield* git(["show-ref", "--verify", "--quiet", `refs/heads/${target}`])
    const checkoutArgs = exists.exitCode === 0 ? ["checkout", target] : ["checkout", "-b", target]
    const switched = yield* git(checkoutArgs)
    if (switched.exitCode !== 0)
      return yield* Effect.fail(
        new Error(`Could not switch to task branch ${target}: ${switched.stderr.toString("utf8").trim()}`),
      )
    return target
  })
}
