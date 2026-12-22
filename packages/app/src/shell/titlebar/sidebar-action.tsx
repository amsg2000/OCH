import { Show, splitProps, type ComponentProps } from "solid-js"
import { Icon } from "@opencode/ui/icon"
import { Keybind } from "@opencode/ui/keybind"

/** One full-width sidebar button: an icon, a name, and its shortcut while hovered or focused. */
export function SidebarAction(
  props: Omit<ComponentProps<"button">, "class" | "type"> & {
    action: string
    icon: ComponentProps<typeof Icon>["name"]
    label: string
    /** The full name for assistive technology when `label` is a short form of it. */
    description?: string
    keybind?: string[]
    pressed?: boolean
    current?: boolean
  },
) {
  const [local, rest] = splitProps(props, [
    "action",
    "icon",
    "label",
    "description",
    "keybind",
    "pressed",
    "current",
    "children",
  ])

  return (
    <button
      {...rest}
      type="button"
      data-titlebar-tab-action
      data-action={local.action}
      data-state={local.pressed || local.current ? "pressed" : undefined}
      class="group flex h-7 w-full shrink-0 items-center gap-2 rounded-[var(--glass-radius-row)] px-2 text-[13px] leading-[var(--line-height-compact)] text-v2-text-text-faint hover:text-v2-text-text-base data-[state=pressed]:text-v2-text-text-base"
      aria-label={local.description ?? local.label}
      aria-pressed={local.pressed}
      aria-current={local.current ? "page" : undefined}
    >
      <Icon name={local.icon} class="shrink-0" />
      <span class="min-w-0 truncate">{local.label}</span>
      {local.children}
      <Show when={local.keybind?.length ? local.keybind : undefined}>
        {(keys) => (
          <div class="ms-auto hidden shrink-0 group-hover:block group-focus-visible:block" aria-hidden="true">
            <Keybind keys={keys()} variant="neutral" dir="ltr" />
          </div>
        )}
      </Show>
    </button>
  )
}
