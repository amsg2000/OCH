import { useNavigate } from "@solidjs/router"
import { createEffect, onCleanup, untrack } from "solid-js"
import { Herdr } from "@opencode/schema/herdr"
import type { HomeProjectsController } from "./controller"
import { HomeProjectsView } from "./view"
import type { HomeScrollController } from "../scroll"
import { projectHref } from "@/herdr/project-route"
import { usePlatform } from "@/runtime/platform/platform"
import { ServerConnection } from "@/runtime/server/registry"
import { useGlobal, type ServerCtx } from "@/runtime/server/runtime"
import { useSettings } from "@/settings/model"
import type { LocalProject } from "@/shell/state/layout"

export function HomeProjects(props: {
  projects: HomeProjectsController
  scroll?: HomeScrollController
  dropdown?: boolean
  scope?: boolean
  /** Runs after a project or server is picked, or a project is added (which selects it). */
  onPick?: () => void
}) {
  const settings = useSettings()
  const navigate = useNavigate()
  const platform = usePlatform()
  const global = useGlobal()

  // These builds always have Herdr. In others a server's Herdr settings or a project folder's flag turn it on.
  const herdrBuild =
    import.meta.env.OPENCODE_HERDR_RELEASE === "true" ||
    Herdr.isRelease(platform.version) ||
    Herdr.isDevelopment(platform.version)

  // Home is the first screen, so nothing else has loaded the flags of the projects it lists.
  createEffect(() => {
    if (herdrBuild) return

    const run = new AbortController()
    onCleanup(() => run.abort())

    const servers = props.projects.server.list()

    servers.forEach((server) => {
      const key = ServerConnection.key(server)
      const ctx = global.serverCtx(key)

      if (ctx?.sdk.connection.status() !== "connected") return

      if (settings.herdr.get(key)) return

      // A single server has no row to collapse: the view lists its projects whatever the stored preference says.
      if (servers.length > 1 && props.projects.server.collapsed(server)) return

      const projects = props.projects.server
        .projects(server)
        .flatMap((project) => (project.id ? [{ directory: project.worktree }] : []))

      if (projects.length > 0) untrack(() => void loadFlags(ctx.data.location, projects, run.signal))
    })
  })

  const canOpenProjectPage = (server: ServerConnection.Any, project: LocalProject) => {
    if (!project.id) return false

    if (herdrBuild) return true

    const key = ServerConnection.key(server)

    if (settings.herdr.get(key)) return true

    const location = global.serverCtx(key)?.data.location

    return !!(location?.flags.list({ directory: project.worktree })?.herdr ?? location?.flag("herdr"))
  }

  const openProjectPage = (server: ServerConnection.Any, project: LocalProject) => {
    const projectID = project.id

    if (!projectID) return

    const open = (conn: ServerConnection.Any) => {
      navigate(projectHref(ServerConnection.key(conn), projectID, project.worktree))
      props.onPick?.()
    }

    if (props.projects.server.authenticate(server, open)) return
    open(server)
  }

  return (
    <HomeProjectsView
      dropdown={props.dropdown}
      scope={props.scope}
      serverScope={settings.appearance.homeSearch()}
      language={props.projects.copy.language}
      servers={props.projects.server.list()}
      projects={props.projects.project.list()}
      selection={props.projects.selection.value()}
      serverHealth={props.projects.server.health}
      serverLabel={props.projects.server.label}
      projectsForServer={props.projects.server.projects}
      collapsed={props.projects.server.collapsed}
      canRevealProject={props.projects.project.canReveal}
      hasUnread={props.projects.project.hasUnread}
      onWheel={(event) => props.scroll?.viewport.containWheel(event)}
      onChooseProject={(server) => {
        props.projects.project.choose(server)
        props.onPick?.()
      }}
      onFocusServer={(server) => {
        props.projects.server.focus(server)
        props.onPick?.()
      }}
      onAuthenticateServer={props.projects.server.authenticate}
      onToggleCollapsed={props.projects.server.toggleCollapsed}
      onEditServer={props.projects.server.edit}
      canRemoveServer={props.projects.server.canRemove}
      onRemoveServer={props.projects.server.remove}
      canHideServer={props.projects.server.canHide}
      onHideServer={props.projects.server.hide}
      onSelectProject={(server, directory) => {
        props.projects.project.select(server, directory)
        props.onPick?.()
      }}
      onOpenProjectNewSession={props.projects.project.openNewSession}
      canOpenProjectPage={canOpenProjectPage}
      onOpenProjectPage={openProjectPage}
      canImportSession={props.projects.project.canImportSession}
      importingSession={props.projects.project.importingSession()}
      onImportSession={props.projects.project.importSession}
      onEditProject={props.projects.project.edit}
      onRevealProject={props.projects.project.reveal}
      onClearNotifications={props.projects.project.clearNotifications}
      onHideProject={props.projects.project.hide}
      onOpenSettings={props.projects.utility.settings}
      onOpenHelp={props.projects.utility.help}
      automations={props.projects.utility.automations}
    />
  )
}

/**
 * Loads the flags no one has loaded yet: the server's own first, which a project shows until its folder answers. Asking
 * for a folder's flags starts its Location on the server, so the folders go one at a time, and each only once.
 */
async function loadFlags(
  location: ServerCtx["data"]["location"],
  projects: { readonly directory: string }[],
  signal: AbortSignal,
) {
  for (const ref of [undefined, ...projects]) {
    if (signal.aborted) return

    if (location.flags.list(ref)) continue

    // A folder that cannot answer, such as a deleted one, keeps the server's own flags.
    await location
      .syncInfo(ref)
      .then(() => location.flags.sync(ref))
      .catch(() => undefined)
  }
}
