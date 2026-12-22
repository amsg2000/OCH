import { createEffect, createMemo, on, onCleanup, Show } from "solid-js"
import { useDialog } from "@opencode/ui/context/dialog"
import { Icon } from "@opencode/ui/icon"
import { Keybind } from "@opencode/ui/keybind"
import { Menu } from "@opencode/ui/menu"
import { ProgressCircle } from "@opencode/ui/progress-circle"
import { useLanguage } from "@/runtime/i18n/language"
import { ServerProvider } from "@/runtime/server/current"
import { inferHomeDirectory } from "@/runtime/server/global-sync/bootstrap"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"
import { useSettingsCommand } from "@/settings/command"
import { useSettingsSurface } from "@/settings/surface"
import { useCommand } from "@/shell/commands/command"
import { goMeter } from "@/usage/limits"

/**
 * The Sessions sidebar's foot: who runs the current server and which server it is, over a menu of settings. OCH has no
 * accounts, so the name is the server's home folder. A signed-in OpenCode Go plan adds its usage as a ring.
 */
export function NavigationAccount() {
  const language = useLanguage()
  const command = useCommand()
  const dialog = useDialog()
  const global = useGlobal()
  const servers = useServers()
  const surface = useSettingsSurface()
  const openSettings = useSettingsCommand()

  const connection = createMemo(() => servers.visible.find(servers.current) ?? servers.visible[0])

  const context = () => {
    const conn = connection()

    return conn && global.serverCtx(ServerConnection.key(conn))
  }

  const label = () => {
    const conn = connection()

    return conn ? servers.label(conn) : ""
  }

  // The server says where it runs, which may be outside a home folder; its projects then tell whose they are.
  const home = createMemo(() => {
    const ctx = context()

    if (!ctx) return ""

    return (
      ctx.sync.data.path.home ||
      (ctx.projects
        .used()
        .map((item) => inferHomeDirectory(item.worktree))
        .find(Boolean) ??
        "")
    )
  })

  const name = () => home().split(/[/\\]/).findLast(Boolean) ?? label()

  const usage = () => context()?.data.location.usage

  const used = createMemo(() => {
    const go = usage()?.limits()?.go

    if (!go) return
    const meter = goMeter(go)

    return meter.kind === "limited" ? 100 : meter.percent
  })

  createEffect(
    on(
      () => context()?.sdk.connection.status() === "connected" && context(),
      (ctx) => {
        if (!ctx) return
        const load = () => void ctx.data.location.usage.sync().catch(() => undefined)

        load()
        // Usage moves with every turn, but only a plan that has some is worth asking about again.
        onCleanup(
          ctx.data.on("session.execution.succeeded", () => {
            if (!ctx.data.location.usage.limits()?.go) return
            ctx.data.location.usage.invalidate()
            load()
          }),
        )
      },
    ),
  )

  const showUsage = async () => {
    const conn = connection()
    const directory = context()?.sync.data.path.directory

    if (!conn || !directory) return
    const { DialogUsage } = await import("@/usage/dialog")
    void dialog.show(() => (
      <ServerProvider conn={conn}>
        <DialogUsage location={{ directory }} />
      </ServerProvider>
    ))
  }

  return (
    <div data-slot="navigation-account" class="relative flex w-full shrink-0 pt-2">
      <span aria-hidden="true" data-slot="navigation-divider" />
      <Menu gutter={6} modal={false} placement="top-start" sameWidth>
        <Menu.Trigger
          as="button"
          type="button"
          data-titlebar-tab-action
          data-action="navigation-account"
          aria-label={language.t("navigation.account.menu", { name: name() })}
          class="flex h-9 w-full min-w-0 items-center gap-2 rounded-[var(--glass-radius-row)] px-1.5 text-start text-[13px] leading-[var(--line-height-compact)] text-v2-text-text-base"
        >
          <span
            aria-hidden="true"
            class="flex size-6 shrink-0 items-center justify-center rounded-full bg-v2-background-bg-accent text-[12px] leading-none font-medium text-v2-text-text-contrast uppercase"
          >
            {[...name()][0]}
          </span>
          <span class="flex min-w-0 flex-1 items-center gap-1">
            <bdi class="min-w-0 truncate">{name()}</bdi>
            <Show when={label() && label() !== name()}>
              <span class="shrink-0 text-v2-text-text-faint" aria-hidden="true">
                ·
              </span>
              <bdi class="min-w-0 shrink-[2] truncate text-v2-text-text-faint">{label()}</bdi>
            </Show>
            <Icon name="chevron-down" class="shrink-0 text-v2-icon-icon-muted" />
          </span>
          <Show when={used() !== undefined}>
            <ProgressCircle percentage={used() ?? 0} size={16} class="me-1 shrink-0" />
          </Show>
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content class="min-w-52">
            <Menu.Item
              onSelect={() => openSettings()}
              shortcut={<Keybind keys={command.keybindParts("settings.open")} variant="neutral" dir="ltr" />}
            >
              <Icon name="settings-gear" />
              {language.t("sidebar.settings")}
            </Menu.Item>
            <Menu.Item onSelect={() => surface.open("appearance")}>
              <Icon name="appearance" />
              {language.t("settings.general.section.appearance")}
            </Menu.Item>
            <Menu.Item onSelect={() => surface.open("shortcuts")}>
              <Icon name="keyboard" />
              {language.t("settings.shortcuts.title")}
            </Menu.Item>
            <Menu.Separator />
            <Menu.Item onSelect={() => void showUsage()}>
              <Icon name="speed-test" />
              {language.t("usage.title")}
            </Menu.Item>
            <Menu.Item onSelect={() => surface.open("servers")}>
              <Icon name="server" />
              {language.t("settings.section.server")}
            </Menu.Item>
            <Menu.Item onSelect={() => surface.open("about")}>
              <Icon name="info" />
              {language.t("settings.tab.about")}
            </Menu.Item>
          </Menu.Content>
        </Menu.Portal>
      </Menu>
    </div>
  )
}
