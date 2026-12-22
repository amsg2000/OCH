import { createEffect, For, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { prefersReducedMotion } from "@opencode/ui/motion"

const letters = ["o", "c", "h"] as const

export function AnimatedWordmark(props: { active: boolean }) {
  const [state, setState] = createStore({ letters: [...letters] })
  const timers = new Set<ReturnType<typeof setTimeout>>()

  createEffect(
    on(
      () => props.active,
      (active) => {
        timers.forEach(clearTimeout)
        timers.clear()

        if (!active || prefersReducedMotion()) {
          setState("letters", [...letters])

          return
        }

        const starts = letters.map(() => letters[Math.floor(Math.random() * letters.length)])
        const settles = letters.map(() => 6 + Math.floor(Math.random() * 8))
        const last = Math.max(...settles)
        setState("letters", starts)

        Array.from({ length: last }, (_, index) => index + 1).forEach((tick) => {
          const timer = setTimeout(() => {
            setState(
              "letters",
              letters.map((letter, index) =>
                tick >= settles[index] ? letter : letters[Math.floor(Math.random() * letters.length)],
              ),
            )
            timers.delete(timer)
          }, tick * 75)

          timers.add(timer)
        })
      },
    ),
  )

  onCleanup(() => timers.forEach(clearTimeout))

  return (
    <svg class="settings-about-wordmark" viewBox="0 0 84 42" aria-hidden="true">
      <defs>
        <symbol id="settings-about-letter-o" viewBox="0 0 24 42">
          <path class="settings-about-letter-shadow" d="M18 30H6V18H18V30Z" />
          <path d="M18 12H6V30H18V12ZM24 36H0V6H24V36Z" />
        </symbol>
        <symbol id="settings-about-letter-c" viewBox="0 0 24 42">
          <path class="settings-about-letter-shadow" d="M24 30H6V18H24V30Z" />
          <path d="M24 12H6V30H24V36H0V6H24V12Z" />
        </symbol>
        <symbol id="settings-about-letter-h" viewBox="0 0 24 42">
          <path class="settings-about-letter-shadow" d="M18 36H6V24H18V36Z" />
          <path d="M6 6V18H18V6H24V36H18V24H6V36H0V6H6Z" />
        </symbol>
      </defs>
      <For each={state.letters}>
        {(letter, index) => <use href={`#settings-about-letter-${letter}`} x={index() * 30} width="24" height="42" />}
      </For>
    </svg>
  )
}
