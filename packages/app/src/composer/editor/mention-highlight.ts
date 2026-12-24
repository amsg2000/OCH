import { createEffect, onCleanup } from "solid-js"

const NAME = "composer-mention"

/** Finds the names in a message that say who it is for. */
export type ComposerMentions = (text: string) => readonly { readonly start: number; readonly end: number }[]

/**
 * Colors the names `mentions` finds in the editor. They stay plain text, typed by hand or picked from the menu, so
 * nothing about editing, history or sending changes. Every mounted editor shares one highlight.
 */
export function createMentionHighlight(input: {
  editor: () => HTMLElement | undefined
  mentions: () => ComposerMentions | undefined
}) {
  createEffect(() => {
    const editor = input.editor()
    const mentions = input.mentions()

    if (!editor || !mentions || typeof Highlight === "undefined" || !CSS.highlights) return

    const highlight = CSS.highlights.get(NAME) ?? new Highlight()
    CSS.highlights.set(NAME, highlight)

    const ranges = new Set<Range>()

    const clear = () => {
      ranges.forEach((range) => highlight.delete(range))
      ranges.clear()
    }

    const apply = () => {
      clear()

      const nodes = editorText(editor)
      const text = nodes.map((item) => item.text).join("")

      // Most messages name nobody, and this runs on every keystroke.
      if (!text.includes("@")) return

      mentions(text).forEach((mention) => {
        const from = nodes.find((item) => mention.start < item.start + item.text.length)
        const to = nodes.find((item) => mention.end <= item.start + item.text.length)

        if (!from?.node || !to?.node) return

        const range = document.createRange()
        range.setStart(from.node, mention.start - from.start)
        range.setEnd(to.node, mention.end - to.start)
        ranges.add(range)
        highlight.add(range)
      })
    }

    const observer = new MutationObserver(apply)
    observer.observe(editor, { childList: true, subtree: true, characterData: true })
    apply()

    onCleanup(() => {
      observer.disconnect()
      clear()
    })
  })
}

/** The editor's text in order, with where each piece starts. A pill is blanked: it already refers to something. */
function editorText(editor: HTMLElement) {
  const nodes: { node?: Text; text: string; start: number }[] = []
  let start = 0

  const push = (text: string, node?: Text) => {
    nodes.push({ node, text, start })
    start += text.length
  }

  const walk = (parent: Node) =>
    parent.childNodes.forEach((child) => {
      if (child instanceof Text) return push(child.data, child)

      if (!(child instanceof HTMLElement)) return

      if (child.dataset.mention) return push(" ".repeat(child.textContent?.length ?? 0))

      if (child.tagName === "BR") return push("\n")

      walk(child)
    })

  walk(editor)

  return nodes
}
