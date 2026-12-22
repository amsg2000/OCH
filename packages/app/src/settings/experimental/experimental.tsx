import { Show, type Component } from "solid-js"
import { Switch } from "@opencode/ui/switch"
import { Select } from "@opencode/ui/select"
import { useLanguage } from "@/runtime/i18n/language"
import { SettingsList } from "@/settings/list"
import { useSettings } from "@/settings/model"
import { SettingsRow } from "@/settings/row"
import { firstEnable } from "@/shell/navigation/first-enable"
import { createNavigationMigration } from "@/shell/navigation/first-run"
import type { SeedInput } from "@/shell/navigation/model"
import { seedNavigation } from "@/shell/navigation/seed"
import { createCustomizedSubagents } from "@/shell/titlebar/sidebar-customized"
import "@/settings/settings.css"

export const experimentalSettingsAvailable = true

export const SettingsExperimental: Component = () => {
  const language = useLanguage()
  const settings = useSettings()

  const customizedSubagents = createCustomizedSubagents()

  const migration = createNavigationMigration()

  // The first enable migrates, then seeds from the current layout, read before the switch hides it. Once seeded it
  // never runs again.
  const setNewNavigation = (enabled: boolean) => {
    if (!enabled || settings.navigation.get().seeded) return settings.navigation.set({ enabled })

    const layout = {
      tabLayout: settings.appearance.tabLayout(),
      sidebarOrganize: settings.general.sidebarOrganize(),
      tabGroups: settings.general.tabGroups(),
      prototypeNavigation: settings.appearance.navigation(),
      prototypeGrouping: settings.appearance.tabGrouping(),
      customizeSubagents: customizedSubagents(),
    } satisfies Omit<SeedInput, "current">

    void firstEnable({
      stores: migration.stores,
      enable: () => settings.navigation.set({ enabled: true }),
      pending: () => settings.navigation.get().enabled && !settings.navigation.get().seeded,
      migrate: migration.run,
      seed: () => settings.navigation.set(seedNavigation({ ...layout, current: settings.navigation.get() })),
    })
  }

  return (
    <>
      <div class="settings-tab-header">
        <div class="settings-tab-header-row">
          <div class="flex flex-col gap-1">
            <h2 class="settings-tab-title">{language.t("settings.tab.experimental")}</h2>
            <span class="text-11-regular text-v2-text-text-muted">
              {language.t("settings.experimental.description")}
            </span>
          </div>
        </div>
      </div>

      <div class="settings-tab-body">
        <div class="settings-section">
          <SettingsList>
            <SettingsRow
              title={language.t("navigation.experiment.title")}
              description={language.t("navigation.experiment.description")}
            >
              <div data-action="settings-new-navigation">
                <Switch checked={settings.general.newNavigation()} onChange={setNewNavigation} hideLabel>
                  {language.t("navigation.experiment.title")}
                </Switch>
              </div>
            </SettingsRow>
            <Show when={!settings.general.newNavigation()}>
              <SettingsRow
                title={language.t("settings.experimental.row.tabGroups.title")}
                description={language.t("settings.experimental.row.tabGroups.description")}
              >
                <div data-action="settings-tab-groups">
                  <Switch
                    checked={settings.general.tabGroups()}
                    onChange={(checked) => settings.general.setTabGroups(checked)}
                    hideLabel
                  >
                    {language.t("settings.experimental.row.tabGroups.title")}
                  </Switch>
                </div>
              </SettingsRow>
              <SettingsRow
                title={language.t("settings.experimental.row.sidebarOrganize.title")}
                description={language.t("settings.experimental.row.sidebarOrganize.description")}
              >
                <Select
                  data-action="settings-sidebar-organize"
                  options={settings.general.sidebarOrganizeOptions}
                  current={settings.general.sidebarOrganize()}
                  label={(mode) => language.t(`settings.experimental.sidebarOrganize.${mode}`)}
                  onSelect={(mode) => mode && settings.general.setSidebarOrganize(mode)}
                  placement="bottom-end"
                  gutter={6}
                />
              </SettingsRow>
            </Show>
            <SettingsRow
              title={language.t("settings.experimental.row.newTimeline.title")}
              description={language.t("settings.experimental.row.newTimeline.description")}
            >
              <div data-action="settings-new-timeline">
                <Switch
                  checked={settings.general.newTimeline()}
                  onChange={(checked) => settings.general.setNewTimeline(checked)}
                  hideLabel
                >
                  {language.t("settings.experimental.row.newTimeline.title")}
                </Switch>
              </div>
            </SettingsRow>
            <SettingsRow
              title={language.t("settings.experimental.row.newCodeModeTimeline.title")}
              description={language.t("settings.experimental.row.newCodeModeTimeline.description")}
            >
              <div data-action="settings-new-code-mode-timeline">
                <Switch
                  checked={settings.general.newTimeline() && settings.general.newCodeModeTimeline()}
                  disabled={!settings.general.newTimeline()}
                  onChange={(checked) => settings.general.setNewCodeModeTimeline(checked)}
                  hideLabel
                >
                  {language.t("settings.experimental.row.newCodeModeTimeline.title")}
                </Switch>
              </div>
            </SettingsRow>
            <Show when={settings.general.questionComposerAvailable}>
              <SettingsRow
                title={language.t("settings.experimental.row.questionComposer.title")}
                description={language.t("settings.experimental.row.questionComposer.description")}
              >
                <div data-action="settings-question-composer">
                  <Switch
                    checked={settings.general.questionComposer()}
                    onChange={(checked) => settings.general.setQuestionComposer(checked)}
                    hideLabel
                  >
                    {language.t("settings.experimental.row.questionComposer.title")}
                  </Switch>
                </div>
              </SettingsRow>
            </Show>
          </SettingsList>
        </div>
      </div>
    </>
  )
}
