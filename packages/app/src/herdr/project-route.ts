import { base64Encode } from "@opencode/util/encode"
import type { ServerConnection } from "@/runtime/server/registry"

// Startup modules import this file, so it stays free of UI and page imports.

export function projectHref(server: ServerConnection.Key, projectID: string, directory?: string) {
  const path = `/project/${base64Encode(server)}/${encodeURIComponent(projectID)}`

  return projectID === "global" && directory ? `${path}?directory=${encodeURIComponent(directory)}` : path
}

/**
 * The real folder of a routed project. Every folder without its own project shares the "global" row, so a global route
 * names its folder itself and is never looked up.
 */
export function resolveProjectDirectory(
  projectID: string,
  directory: string | undefined,
  projects: readonly { readonly id?: string; readonly worktree: string }[] | undefined,
) {
  if (projectID === "global") return directory || undefined

  return projects?.find((item) => item.id === projectID)?.worktree
}
