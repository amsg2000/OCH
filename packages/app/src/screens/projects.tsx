import { For, Show } from "solid-js"
import { Button } from "@opencode/ui/button"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { Menu } from "@opencode/ui/menu"
import { displayName } from "@opencode/ui/project-avatar"
import { createHomeController } from "@/home/model"
import { useProjectBrowser } from "@/home/projects/browse"
import { createHomeProjectsController } from "@/home/projects/controller"
import { ProjectMenuItems } from "@/home/projects/menu"
import { HomeProjectAvatar } from "@/home/projects/view"
import { useLanguage } from "@/runtime/i18n/language"
import { ServerConnection } from "@/runtime/server/registry"
import { ScreenFrame } from "./frame"

/** Projects: every project of every server. A project opens its sessions; its menu holds the rest. */
export function ProjectsScreen() {
  const language = useLanguage()
  const home = createHomeController()
  const projects = createHomeProjectsController(home)
  const browse = useProjectBrowser()

  const servers = () => projects.server.list()

  return (
    <ScreenFrame
      name="projects"
      title={language.t("navigation.menu.projects")}
      actions={
        <Show when={home.server.focused()}>
          {(conn) => (
            <Button
              data-action="projects-add"
              variant="neutral"
              size="small"
              onClick={() => projects.project.choose(conn())}
            >
              <Icon name="plus" />
              {language.t("session.new.project.add")}
            </Button>
          )}
        </Show>
      }
    >
      <div class="flex flex-col gap-6 pt-4 pb-16">
        <For each={servers()}>
          {(conn) => (
            <section class="flex flex-col gap-2" aria-label={projects.server.label(conn)}>
              <Show when={servers().length > 1}>
                <h2 class="px-2 text-[13px] leading-[var(--line-height-compact)] [font-weight:530] text-v2-text-text-muted">
                  <bdi>{projects.server.label(conn)}</bdi>
                </h2>
              </Show>
              <Show
                when={projects.server.projects(conn).length > 0}
                fallback={
                  <p class="px-2 text-[13px] leading-[var(--line-height-base)] text-v2-text-text-muted">
                    {language.t("settings.projects.empty.description")}
                  </p>
                }
              >
                <ul class="grid grid-cols-1 gap-2 md:grid-cols-2">
                  <For each={projects.server.projects(conn)}>
                    {(project) => (
                      <li
                        data-slot="project-card"
                        class="glass-raised relative flex min-w-0 !rounded-[var(--glass-radius-card)]"
                      >
                        <button
                          type="button"
                          class="flex min-w-0 flex-1 items-center gap-3 rounded-[inherit] p-3 pe-12 text-start hover:bg-v2-overlay-simple-overlay-hover"
                          onClick={() => browse({ server: ServerConnection.key(conn), directory: project.worktree })}
                        >
                          <HomeProjectAvatar project={project} />
                          <span class="flex min-w-0 flex-col items-start gap-0.5 text-[13px] leading-[var(--line-height-compact)]">
                            <bdi class="max-w-full truncate [font-weight:530] text-v2-text-text-base">
                              {displayName(project)}
                            </bdi>
                            <bdi dir="ltr" class="max-w-full truncate text-v2-text-text-faint">
                              {project.worktree}
                            </bdi>
                          </span>
                        </button>
                        <div class="absolute inset-y-0 end-2 flex items-center">
                          <Menu gutter={4} modal={false} placement="bottom-end">
                            <Menu.Trigger
                              as={IconButton}
                              variant="ghost-muted"
                              size="normal"
                              icon={<Icon name="outline-dots" />}
                              aria-label={`${language.t("common.moreOptions")}: ${displayName(project)}`}
                            />
                            <Menu.Portal>
                              <Menu.Content>
                                <ProjectMenuItems
                                  server={conn}
                                  project={project}
                                  unread={projects.project.hasUnread(conn, project)}
                                  onViewHistory={browse}
                                  canImportSession={projects.project.canImportSession}
                                  importingSession={projects.project.importingSession()}
                                  canRevealProject={projects.project.canReveal}
                                  onOpenProjectNewSession={projects.project.openNewSession}
                                  onImportSession={projects.project.importSession}
                                  onEditProject={projects.project.edit}
                                  onRevealProject={projects.project.reveal}
                                  onClearNotifications={projects.project.clearNotifications}
                                  onHideProject={projects.project.hide}
                                />
                              </Menu.Content>
                            </Menu.Portal>
                          </Menu>
                        </div>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </section>
          )}
        </For>
      </div>
    </ScreenFrame>
  )
}
