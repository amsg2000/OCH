import { Show } from "solid-js"
import { displayName } from "@opencode/ui/project-avatar"
import { Select } from "@opencode/ui/select"
import { HomeFiles } from "@/home/files"
import { createHomeController } from "@/home/model"
import { useLanguage } from "@/runtime/i18n/language"
import { ScreenFrame } from "./frame"

/** Your library: a project's saved Herdr plans, reports and notes, on their own screen. */
export function LibraryScreen() {
  const language = useLanguage()
  const home = createHomeController()

  // Home may have no project selected; the library then opens on the one a new session would use.
  const selected = () => home.project.selected() ?? home.project.newSession()

  const choose = (directory: string) => {
    const conn = home.server.focused()

    // Selecting the selected project again would clear Home's selection.
    if (conn && directory !== home.project.selected()?.worktree) home.project.select(conn, directory)
  }

  return (
    <ScreenFrame
      name="library"
      title={language.t("navigation.menu.library")}
      actions={
        <Show when={home.project.list().length > 0}>
          <Select
            data-action="library-project"
            aria-label={language.t("home.projects")}
            options={home.project.list().map((project) => project.worktree)}
            current={selected()?.worktree}
            label={(directory) =>
              displayName(
                home.project.list().find((project) => project.worktree === directory) ?? { worktree: directory },
              )
            }
            onSelect={(directory) => directory && choose(directory)}
            placement="bottom-end"
            gutter={6}
          />
        </Show>
      }
    >
      <HomeFiles home={{ server: home.server, project: { ...home.project, selected } }} />
    </ScreenFrame>
  )
}
