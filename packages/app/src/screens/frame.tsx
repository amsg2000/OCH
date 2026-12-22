import type { JSX, ParentProps } from "solid-js"
import { CollapsedSidebarToggleSpace } from "@/shell/sidebar-toggle"

/** One of the app's own screens: a glass panel with a titled header over one scrolling column. */
export function ScreenFrame(props: ParentProps<{ name: string; title: string; actions?: JSX.Element }>) {
  return (
    <div
      data-slot="screen-panel"
      data-screen={props.name}
      class="mx-[var(--shell-inline-inset,8px)] mb-[var(--shell-bottom-inset,8px)] mt-[var(--shell-top-inset,8px)] flex min-h-0 flex-1 flex-col self-stretch overflow-hidden glass-panel"
    >
      <header data-tauri-drag-region class="flex h-12 shrink-0 items-center gap-2 px-3">
        <CollapsedSidebarToggleSpace />
        <h1 class="min-w-0 truncate ps-1.5 text-[13px] leading-[var(--line-height-compact)] [font-weight:530] text-v2-text-text-base">
          {props.title}
        </h1>
        <div class="ms-auto flex shrink-0 items-center gap-1.5 [app-region:no-drag]">{props.actions}</div>
      </header>
      <div data-scrollable class="min-h-0 flex-1 overflow-y-auto">
        <div class="mx-auto w-full max-w-[768px] px-3 lg:px-6">{props.children}</div>
      </div>
    </div>
  )
}
