import { splitBarePullRequestLink } from '@aries/core/github'

type MarkdownNode = {
  type: string
  value?: string
  url?: string
  children?: MarkdownNode[]
  [key: string]: unknown
}

function textOf(node: MarkdownNode): string {
  if (typeof node.value === 'string') return node.value
  return node.children?.map(textOf).join('') ?? ''
}

function normalizeChildren(parent: MarkdownNode): void {
  if (!parent.children) return
  const children: MarkdownNode[] = []
  for (const child of parent.children) {
    normalizeChildren(child)
    if (child.type === 'link' && typeof child.url === 'string' && child.children) {
      const recovered = splitBarePullRequestLink(textOf(child), child.url)
      if (recovered) {
        children.push({
          ...child,
          url: recovered.pr.url,
          children: [{ type: 'text', value: recovered.pr.url }],
        })
        if (recovered.trailing) children.push({ type: 'text', value: recovered.trailing })
        continue
      }
    }
    children.push(child)
  }
  parent.children = children
}

/** Normalizes malformed bare PR autolinks before Markdown components render them. */
export function remarkNormalizePullRequestAutolinks() {
  return (tree: MarkdownNode): void => normalizeChildren(tree)
}
