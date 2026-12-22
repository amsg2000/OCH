export * as BackgroundResult from "./background-result.js"

export function render(attributes: string, body: string) {
  return `<background-result ${attributes}>\n${body}\n</background-result>`
}

/** The body of a rendered result. */
export const body = (text: string) => text.split("\n").slice(1, -1).join("\n")
