import { type ComponentProps } from "solid-js"
import icon from "../assets/brand/och.png"

/** The OCH app icon, for compact places. */
export const Mark = (props: { class?: string }) => {
  return (
    <img
      src={icon}
      alt=""
      draggable={false}
      data-component="logo-mark"
      classList={{ [props.class ?? ""]: !!props.class }}
    />
  )
}

/** The OCH app icon while the app starts. */
export const Splash = (props: Pick<ComponentProps<"img">, "ref" | "class">) => {
  return (
    <img
      ref={props.ref}
      src={icon}
      alt=""
      draggable={false}
      data-component="logo-splash"
      classList={{ [props.class ?? ""]: !!props.class }}
    />
  )
}

/** The OCH wordmark, centred on the 78 columns by 14 rows of three units that the new session's pin board draws on. */
export const Logo = (props: { class?: string }) => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 234 42"
      fill="none"
      classList={{ [props.class ?? ""]: !!props.class }}
    >
      <g>
        <path d="M93 30H81V18H93V30Z" fill="var(--icon-weak-base)" />
        <path d="M93 12H81V30H93V12ZM99 36H75V6H99V36Z" fill="var(--icon-base)" />
        <path d="M129 30H111V18H129V30Z" fill="var(--icon-weak-base)" />
        <path d="M129 12H111V30H129V36H105V6H129V12Z" fill="var(--icon-base)" />
        <path d="M153 36H141V24H153V36Z" fill="var(--icon-weak-base)" />
        <path d="M141 6V18H153V6H159V36H153V24H141V36H135V6H141Z" fill="var(--icon-strong-base)" />
      </g>
    </svg>
  )
}
