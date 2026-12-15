// Reading `localStorage` throws where it is missing or blocked, so both functions touch it only inside their `try`.
export function getLastActiveUrl(windowID: string) {
  try {
    return acceptedLastActiveUrl(localStorage.getItem(windowLastActiveUrlKey(windowID)))
  } catch {
    return "/"
  }
}

export function setLastActiveUrl(windowID: string, value: string) {
  try {
    localStorage.setItem(windowLastActiveUrlKey(windowID), value)
  } catch {}
}

export function acceptedLastActiveUrl(value: string | null | undefined) {
  if (value === "/") return value
  const path = value?.split(/[?#]/, 1)[0]

  if (path === "/settings") return value ?? "/"

  if (path === "/new-session") return value ?? "/"

  if (/^\/server\/[^/]+\/session\/[^/]+$/.test(path ?? "")) return value ?? "/"

  if (/^\/project\/[^/]+\/[^/]+$/.test(path ?? "")) return value ?? "/"

  return "/"
}

function windowLastActiveUrlKey(windowID: string) {
  return `opencode.desktop.window.${windowID}.last-active-url`
}
