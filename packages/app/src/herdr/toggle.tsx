import { Herdr } from "@opencode/schema/herdr"
import { useLanguage } from "@/runtime/i18n/language"

export interface HerdrSelection {
  mode: () => Herdr.Selection | undefined
  defaultMode?: () => Herdr.Mode
  personas?: readonly Herdr.CustomPersona[]
  disabled?: boolean
  active?: boolean
  set: (mode?: Herdr.Selection) => void
}

export function HerdrToggle(props: HerdrSelection) {
  const language = useLanguage()
  const on = () => Boolean(props.mode())

  return (
    <button
      type="button"
      role="switch"
      aria-checked={on()}
      aria-label={language.t(on() ? "herdr.on" : "herdr.off")}
      class="flex h-7 min-w-0 shrink-0 items-center gap-1.5 rounded-[4px] px-2 text-[12px] font-medium transition-colors disabled:opacity-60"
      classList={{
        "bg-v2-surface-surface-raised text-v2-text-text-strong hover:bg-[var(--v2-background-bg-layer-01)]": on(),
        "bg-transparent text-v2-text-text-muted hover:bg-[var(--v2-background-bg-layer-01)] hover:text-v2-text-text-base":
          !on(),
      }}
      disabled={props.disabled}
      onClick={() => props.set(on() ? undefined : (props.defaultMode?.() ?? "programming"))}
    >
      <span
        aria-hidden="true"
        class="size-1.5 shrink-0 rounded-full"
        classList={{
          "bg-v2-text-feedback-success": on(),
          "bg-v2-text-text-weak": !on(),
        }}
      />
      <span class="truncate">{language.t(on() ? "herdr.on" : "herdr.off")}</span>
    </button>
  )
}
