import { Herdr } from "@opencode/schema/herdr"
import { For } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"

export interface HerdrSelection {
  mode: () => Herdr.Selection | undefined
  personas?: readonly Herdr.CustomPersona[]
  disabled?: boolean
  active?: boolean
  set: (mode?: Herdr.Selection) => void
}

export function HerdrToggle(props: HerdrSelection) {
  const language = useLanguage()

  return (
    <select
      aria-label={language.t(props.active ? "herdr.changeTeam" : "herdr.enable")}
      class="h-7 min-w-0 shrink-0 truncate rounded-[4px] bg-transparent px-1.5 text-v2-text-text-base hover:bg-[var(--v2-background-bg-layer-01)] disabled:opacity-60"
      classList={{ "max-w-[40%]": props.active }}
      disabled={props.disabled}
      onChange={(event) => {
        const value = event.currentTarget.value
        event.currentTarget.value = props.mode() ?? ""
        props.set(value || undefined)
      }}
    >
      <option value="" selected={!props.mode()}>
        {language.t("herdr.off")}
      </option>
      <For each={Herdr.Mode.literals}>
        {(mode) => (
          <option value={mode} selected={props.mode() === mode}>
            {props.active
              ? language.t("herdr.activeTeam", { team: language.t(`herdr.mode.${mode}`) })
              : language.t(`herdr.mode.${mode}`)}
          </option>
        )}
      </For>
      <For each={props.personas}>
        {(persona) => (
          <option value={persona.id} selected={props.mode() === persona.id}>
            {props.active
              ? language.t("herdr.activeTeam", { team: persona.name?.trim() || language.t("herdr.team.unnamed") })
              : persona.name?.trim() || language.t("herdr.team.unnamed")}
          </option>
        )}
      </For>
    </select>
  )
}
