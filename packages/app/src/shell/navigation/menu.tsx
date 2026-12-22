import { Show } from "solid-js"
import { Icon } from "@opencode/ui/icon"
import { Menu } from "@opencode/ui/menu"
import { useLanguage } from "@/runtime/i18n/language"
import { useSettingsSurface } from "@/settings/surface"
import { useCommand } from "@/shell/commands/command"
import { useLayout } from "@/shell/state/layout"
import type { AppScreen } from "@/shell/tabs/tabs"
import { SidebarAction } from "@/shell/titlebar/sidebar-action"

/** The Sessions sidebar's fixed rows after New: Search, the app's own screens, then everything else under More. */
export function NavigationMenu(props: {
  /** Herdr is on, so its files have a library to show and its settings page exists. */
  herdr: boolean
  onHome: () => void
  onScreen: (screen: AppScreen) => void
}) {
  const language = useLanguage()
  const command = useCommand()
  const layout = useLayout()
  const settings = useSettingsSurface()

  const route = () => layout.route().type

  return (
    <>
      <SidebarAction
        action="vertical-tabs-search"
        icon="magnifying-glass"
        label={language.t("navigation.menu.search")}
        description={language.t("command.session.search")}
        keybind={command.keybindParts("sessions.search")}
        onClick={() => command.trigger("sessions.search")}
      />
      <SidebarAction
        action="navigation-projects"
        icon="folder"
        label={language.t("navigation.menu.projects")}
        current={route() === "projects"}
        onClick={() => props.onScreen("projects")}
      />
      <Show when={props.herdr}>
        <SidebarAction
          action="navigation-library"
          icon="file-document"
          label={language.t("navigation.menu.library")}
          current={route() === "library"}
          onClick={() => props.onScreen("library")}
        />
      </Show>
      <SidebarAction
        action="vertical-tabs-automations"
        icon="clock"
        label={language.t("navigation.menu.scheduled")}
        keybind={command.keybindParts("automations.open")}
        current={route() === "automations"}
        onClick={() => props.onScreen("automations")}
      />
      <SidebarAction
        action="navigation-explore"
        icon="outline-globe"
        label={language.t("navigation.menu.explore")}
        onClick={() => settings.open("extensions")}
      />
      <Menu gutter={4} modal={false} placement="bottom-start">
        <Menu.Trigger
          as={SidebarAction}
          action="navigation-more"
          icon="outline-dots"
          label={language.t("navigation.menu.more")}
        />
        <Menu.Portal>
          <Menu.Content class="w-56">
            <Menu.Item onSelect={() => props.onHome()}>
              <Icon name="sessions-stack" />
              {language.t("navigation.allSessions")}
            </Menu.Item>
            <Menu.Item onSelect={() => command.trigger("command.palette")}>
              <Icon name="magnifying-glass-menu" />
              {language.t("command.palette")}
            </Menu.Item>
            <Menu.Separator />
            <Show when={props.herdr}>
              <Menu.Item onSelect={() => settings.open("herdr")}>
                <Icon name="sliders" />
                {language.t("herdr.settings")}
              </Menu.Item>
            </Show>
            <Menu.Item onSelect={() => settings.open("models")}>
              <Icon name="models" />
              {language.t("settings.models.title")}
            </Menu.Item>
            <Menu.Item onSelect={() => settings.open("providers")}>
              <Icon name="providers" />
              {language.t("settings.providers.title")}
            </Menu.Item>
            <Menu.Item onSelect={() => settings.open("workspaces")}>
              <Icon name="outline-worktree" />
              {language.t("settings.tab.workspaces")}
            </Menu.Item>
          </Menu.Content>
        </Menu.Portal>
      </Menu>
    </>
  )
}
