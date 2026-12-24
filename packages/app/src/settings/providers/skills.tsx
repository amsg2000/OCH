import type { SkillInstalled } from "@opencode/client/promise"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Icon } from "@opencode/ui/icon"
import { Switch } from "@opencode/ui/switch"
import { useQuery } from "@tanstack/solid-query"
import { createMemo, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { formatServerError } from "@/runtime/server/errors"
import { DialogConfirmRemoval } from "@/settings/confirm-removal"
import { ExtensionLoadFailed } from "@/settings/extension-load"
import { SettingsList } from "@/settings/list"
import { showToast } from "@/shell/notifications/toast"
import { ConsoleName, type createConsoleSources } from "./console-link"

/** The skills available to all projects, each with a switch and, when it has files of its own, a way to remove it. */
export function SettingsSkills(props: { sources: ReturnType<typeof createConsoleSources> }) {
  const language = useLanguage()
  const server = useServerSDK()
  const dialog = useDialog()
  // What the user chose for a skill, until the server's list says the same.
  const [chosen, setChosen] = createStore<Record<string, boolean | undefined>>({})

  const query = useQuery(() => ({
    queryKey: [server.scope, "installed-skills"],
    queryFn: async () => (await server.api.experimental.skill.installed()).data,
  }))

  onCleanup(server.event.on("skill.updated", () => void query.refetch()))

  const skills = createMemo(() => [...(query.data ?? [])].toSorted((a, b) => a.name.localeCompare(b.name)))

  const run = (request: Promise<void>) =>
    request
      .then(() => query.refetch())
      .catch((error) =>
        showToast({ title: language.t("common.requestFailed"), description: formatServerError(error, language.t) }),
      )

  const toggle = async (skill: SkillInstalled, enabled: boolean) => {
    setChosen(skill.id, enabled)

    await run(server.api.experimental.config.update({ skill_use: { [skill.id]: enabled } }))

    setChosen(skill.id, undefined)
  }

  const remove = (skill: SkillInstalled) =>
    void dialog.push(() => (
      <DialogConfirmRemoval
        title={language.t("settings.extensions.skills.remove.title", { name: skill.name })}
        description={language.t("settings.extensions.skills.remove.description", { path: skill.path })}
        action={language.t("settings.extensions.skills.remove")}
        onConfirm={() => void run(server.api.experimental.skill.remove({ skillID: skill.id }))}
      />
    ))

  return (
    <Show
      when={!query.isError}
      fallback={
        <ExtensionLoadFailed
          message={language.t("settings.extensions.skills.loadFailed")}
          retry={language.t("common.retry")}
          onRetry={() => void query.refetch()}
        />
      }
    >
      <SettingsList variant="catalog">
        <For each={skills()}>
          {(skill) => {
            const enabled = () => chosen[skill.id] ?? skill.enabled

            return (
              <div class="settings-extension-row settings-skill-row" data-disabled={enabled() ? undefined : ""}>
                <div class="settings-extension-lead">
                  <Icon name="post-skill" class="text-v2-icon-icon-muted shrink-0" />
                  <Show
                    when={props.sources.skill(skill)}
                    fallback={
                      <span class="settings-extension-name truncate" title={skill.path}>
                        {skill.name}
                      </span>
                    }
                  >
                    {(href) => <ConsoleName name={skill.name} href={href()} />}
                  </Show>
                </div>
                <div class="settings-extension-trailing">
                  <Show when={skill.locked}>
                    <span class="text-v2-text-text-muted">{language.t("settings.extensions.skills.locked")}</span>
                  </Show>
                  <Show when={skill.removable}>
                    <Button
                      size="small"
                      variant="ghost-muted"
                      aria-label={language.t("settings.extensions.skills.removeNamed", { name: skill.name })}
                      onClick={() => remove(skill)}
                    >
                      {language.t("settings.extensions.skills.remove")}
                    </Button>
                  </Show>
                  <Switch
                    hideLabel
                    checked={enabled()}
                    disabled={skill.locked || chosen[skill.id] !== undefined}
                    onChange={(value) => void toggle(skill, value)}
                  >
                    {skill.name}
                  </Switch>
                </div>
              </div>
            )
          }}
        </For>
      </SettingsList>
      <Show when={query.data?.length}>
        <p class="text-13-regular text-v2-text-text-muted">{language.t("settings.extensions.skills.scope")}</p>
      </Show>
    </Show>
  )
}
