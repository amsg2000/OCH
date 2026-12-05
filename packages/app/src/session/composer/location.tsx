import type { SessionInfo } from "@opencode/client/promise"
import { Herdr } from "@opencode/schema/herdr"
import { Icon } from "@opencode/ui/icon"
import {
  displayName,
  getProjectAvatarGenerated,
  getProjectAvatarSource,
  getProjectAvatarVariant,
  ProjectAvatar,
} from "@opencode/ui/project-avatar"
import { sameDirectory } from "@opencode/util/path"
import { uuid } from "@opencode/util/uuid"
import { createMemo, Show } from "solid-js"
import { herdrMembership, herdrMembershipJson, readHerdrMembership } from "@/herdr/session"
import { HerdrToggle } from "@/herdr/toggle"
import { useWorktreeDialog } from "@/new-session/location/dialog"
import { useLanguage } from "@/runtime/i18n/language"
import { useServer } from "@/runtime/server/current"
import { useLocal } from "@/providers/models/selection"
import { useSettings } from "@/settings/model"
import { errorMessage } from "@/shell/layout/helpers"
import { showToast } from "@/shell/notifications/toast"
import { createWorktree } from "@/workspaces/create"
import { useDirectoryPicker } from "@/workspaces/selection/picker"

const trigger =
  "flex h-7 min-w-0 items-center gap-1.5 rounded-[4px] px-1.5 text-start enabled:hover:bg-v2-overlay-simple-overlay-hover enabled:hover:text-v2-text-text-base disabled:opacity-60"

export function SessionComposerLocation(props: {
  session: SessionInfo
  disabled: boolean
  setChanging: (changing: boolean) => void
}) {
  const server = useServer()
  const language = useLanguage()
  const local = useLocal()
  const settings = useSettings()
  const pickDirectory = useDirectoryPicker()
  const pickWorktree = useWorktreeDialog()
  const directory = () => props.session.location.directory
  const project = createMemo(() => server.ctx.projects.forSession(props.session))
  const name = () => displayName(project() ?? { worktree: directory() })

  const branch = () => {
    if (!project()?.vcs) return

    const vcs = server.ctx.data.location.vcs.info(props.session.location)

    return vcs && (vcs.branch.current || language.t("session.location.noBranch"))
  }

  const member = createMemo(() => readHerdrMembership(props.session.metadata))
  const mode = () => member() && (member()?.mode ?? "programming")

  const herdrEnabled = () => {
    const location = server.ctx.data.location

    return location.flags.list(props.session.location)?.herdr ?? location.flag("herdr")
  }

  const saved = () => settings.herdr.get(server.key)

  const personas = createMemo(() => {
    const list = saved()?.personas ?? []
    const current = Herdr.customPersona(member()?.settings, mode())

    return current && !list.some((entry) => entry.id === current.id) ? [...list, current] : list
  })

  const change = async (
    failure: "session.location.moveFailed" | "herdr.changeTeamFailed",
    action: () => Promise<void>,
  ) => {
    if (props.disabled) return

    props.setChanging(true)

    try {
      await action()
    } catch (error) {
      showToast({
        variant: "error",
        title: language.t(failure),
        description: errorMessage(error, language.t("common.requestFailed")),
      })
    } finally {
      props.setChanging(false)
    }
  }

  const move = (destination?: string) =>
    change("session.location.moveFailed", async () => {
      const session = props.session
      const api = server.ctx.sdk.api
      const data = server.ctx.data
      const directory = destination ?? (await createWorktree({ api, data, directory: session.location.directory }))

      if (sameDirectory(directory, session.location.directory)) return

      await api.session.move({ sessionID: session.id, directory })
      await api.session.wait({ sessionID: session.id })
      data.session.invalidate(session.id)
      await data.session.sync(session.id)
    })

  const chooseProject = () =>
    pickDirectory({
      server: server.conn,
      location: props.session.location,
      title: language.t("session.location.changeProject"),
      onSelect: (result) => {
        const destination = Array.isArray(result) ? result[0] : result

        if (destination) void move(destination)
      },
    })

  const chooseWorktree = () => {
    const current = project()

    if (!current?.id) return

    pickWorktree({
      project: { ...current, worktrees: server.ctx.sync.worktrees.cached(current.id) },
      omit: directory(),
      onSelect: (value) => {
        if (value === "create") return void move()
        void move(value === "main" ? current.worktree : value)
      },
    })
  }

  const chooseTeam = (selected?: Herdr.Selection) => {
    if (selected === mode() || !herdrEnabled()) return
    const next = herdrMembership(saved(), selected)

    if (selected && !next) return

    void change("herdr.changeTeamFailed", async () => {
      const sessionID = props.session.id
      const { herdr: previous, ...metadata } = props.session.metadata ?? {}

      if (!next && previous === undefined) return

      await server.ctx.sdk.api.session.update({
        sessionID,
        metadata: next ? { ...metadata, herdr: herdrMembershipJson({ ...next, activation: uuid() }) } : metadata,
      })
      server.ctx.data.session.invalidate(sessionID)
      await server.ctx.data.session.sync(sessionID)
    })
  }

  return (
    <div class="@container bg-v2-background-bg-base">
      <div class="flex min-h-9 min-w-0 items-center gap-3 px-3 text-[13px] font-[440] leading-[var(--line-height-compact)] tracking-[-0.04px] text-v2-text-text-muted">
        <button
          type="button"
          class={trigger}
          title={language.t("session.location.changeProject")}
          disabled={props.disabled}
          onClick={chooseProject}
        >
          <ProjectAvatar
            class="shrink-0"
            aria-hidden="true"
            fallback={name()}
            src={getProjectAvatarSource(project()?.id, project()?.icon)}
            variant={getProjectAvatarVariant(project()?.icon?.color)}
            generated={getProjectAvatarGenerated(project() ?? { worktree: directory() })}
          />
          <bdi dir="auto" class="min-w-0 truncate">
            {name()}
          </bdi>
          <Icon name="chevron-down" class="shrink-0 text-v2-icon-icon-muted" />
        </button>
        <Show when={project()?.id && project()?.vcs === "git"}>
          <button
            type="button"
            class={trigger}
            aria-label={language.t("session.location.worktree")}
            title={branch()}
            disabled={props.disabled}
            onClick={chooseWorktree}
          >
            <Icon name="branch" class="shrink-0 text-v2-icon-icon-muted" />
            <bdi dir="auto" class="min-w-0 truncate">
              {branch() ?? language.t("session.location.worktree")}
            </bdi>
          </button>
        </Show>
        <Show when={herdrEnabled() || member()}>
          <HerdrToggle
            active
            mode={mode}
            defaultMode={() => (local.agent.current()?.name === "plan" ? "planning" : "programming")}
            personas={personas()}
            set={chooseTeam}
            disabled={props.disabled || !herdrEnabled()}
          />
        </Show>
        <button
          type="button"
          title={directory()}
          aria-label={language.t("session.location.changeProject")}
          class={`${trigger} ms-auto text-v2-text-text-faint @max-[560px]:hidden`}
          disabled={props.disabled}
          onClick={chooseProject}
        >
          <bdi dir="ltr" class="min-w-0 truncate">
            {directory()}
          </bdi>
        </button>
      </div>
    </div>
  )
}
