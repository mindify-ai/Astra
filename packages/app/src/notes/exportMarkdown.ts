// A note as Markdown (GitHub flavoured): headings, lists, to-dos, tables, fenced code, quotes, pictures, and the two
// blocks Markdown has no word for: a toggle is a <details> element, a callout is a GitHub alert.

import { type CalloutTone, embedLink, embedSource, type PmNode, plainText, safeHref, safeImage } from './doc'

const ALERT: Record<CalloutTone, string> = {
  note: 'NOTE',
  success: 'TIP',
  warning: 'WARNING',
  danger: 'CAUTION',
}

/** Text with the characters Markdown reads as markup escaped. */
const escapeText = (text: string): string =>
  text.replace(/[\\`*_[\]<>#|~]/g, '\\$&').replace(/^(\s*)(\d+)([.)])/gm, '$1$2\\$3')

// The line start of a block that would turn it into something else: "- ", "+ ", "1." are covered by escapeText
// for digits; bullets need their own.
const escapeLineStart = (line: string): string => line.replace(/^(\s*)([-+])(\s)/, '$1\\$2$3')

function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((r) => r.length))
  const fence = '`'.repeat(longest + 1)
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${text}${pad}${fence}`
}

const OPEN: Record<string, string> = {
  bold: '**',
  italic: '_',
  strike: '~~',
  underline: '<u>',
  highlight: '<mark>',
}
const CLOSE: Record<string, string> = { ...OPEN, underline: '</u>', highlight: '</mark>' }
// Outermost first, so the same marks always nest the same way.
const ORDER = ['link', 'bold', 'italic', 'strike', 'underline', 'highlight']

/** A run of inline nodes: marks open and close around the text they cover, never around its outer spaces. */
export function inlineMarkdown(nodes: readonly PmNode[] | undefined): string {
  let out = ''
  const stack: { type: string; href?: string }[] = []
  const close = (keep: number) => {
    const space = out.match(/\s*$/)?.[0] ?? ''
    out = out.slice(0, out.length - space.length)
    while (stack.length > keep) {
      const m = stack.pop() as { type: string; href?: string }
      out +=
        m.type === 'link' ? `](${(m.href as string).replace(/[()\s]/g, encodeURIComponent)})` : CLOSE[m.type]
    }
    out += space
  }
  for (const node of nodes ?? []) {
    if (node.type === 'hardBreak') {
      close(0)
      out += '\\\n'
      continue
    }
    if (node.type !== 'text' || !node.text) continue
    const marks = node.marks ?? []
    const code = marks.some((m) => m.type === 'code')
    const want = ORDER.flatMap((type): { type: string; href?: string }[] => {
      const m = marks.find((x) => x.type === type)
      if (!m) return []
      if (type !== 'link') return [{ type }]
      const href = safeHref(m.attrs?.href)
      return href ? [{ type, href }] : []
    })
    // Keep the marks that go on, in order; close the rest.
    let same = 0
    while (
      same < stack.length &&
      same < want.length &&
      stack[same]?.type === want[same]?.type &&
      stack[same]?.href === want[same]?.href
    )
      same++
    close(same)
    const lead = node.text.match(/^\s*/)?.[0] ?? ''
    const rest = node.text.slice(lead.length)
    out += lead
    if (!rest) continue
    for (const m of want.slice(same)) {
      out += m.type === 'link' ? '[' : OPEN[m.type]
      stack.push(m)
    }
    out += code ? codeSpan(rest) : escapeText(rest)
  }
  close(0)
  return out
}

const indent = (text: string, by: string): string =>
  text
    .split('\n')
    .map((line, i) => (i === 0 || line === '' ? line : by + line))
    .join('\n')

function list(node: PmNode, marker: (i: number, item: PmNode) => string): string {
  return (node.content ?? [])
    .map((item, i) => {
      const lead = marker(i, item)
      return lead + indent(blocksMarkdown(item.content ?? [], true), ' '.repeat(lead.length))
    })
    .join('\n')
}

function table(node: PmNode): string {
  const rows = (node.content ?? []).map((row) =>
    (row.content ?? []).map((c) =>
      (c.content ?? [])
        .map((b) => (b.type === 'paragraph' ? inlineMarkdown(b.content) : escapeText(plainText(b))))
        .join('<br>')
        .replace(/\\\n|\n/g, '<br>'),
    ),
  )
  const width = Math.max(1, ...rows.map((r) => r.length))
  const line = (cells: string[]) =>
    `| ${Array.from({ length: width }, (_, i) => cells[i] ?? '').join(' | ')} |`
  const [head = [], ...body] = rows
  return [line(head), line(Array.from({ length: width }, () => '---')), ...body.map(line)].join('\n')
}

function blockMarkdown(node: PmNode): string {
  switch (node.type) {
    case 'paragraph':
      return inlineMarkdown(node.content).split('\n').map(escapeLineStart).join('\n')
    case 'heading':
      return `${'#'.repeat(Number(node.attrs?.level) || 1)} ${inlineMarkdown(node.content).replace(/\\\n/g, ' ')}`
    case 'bulletList':
      return list(node, () => '- ')
    case 'orderedList': {
      const start = Number(node.attrs?.start ?? 1)
      return list(node, (i) => `${start + i}. `)
    }
    case 'taskList':
      return list(node, (_, item) => (item.attrs?.checked ? '- [x] ' : '- [ ] '))
    case 'blockquote':
      return blocksMarkdown(node.content ?? [])
        .split('\n')
        .map((l) => (l ? `> ${l}` : '>'))
        .join('\n')
    case 'callout': {
      const tone = (node.attrs?.tone as CalloutTone) ?? 'note'
      const inner = blocksMarkdown(node.content ?? [])
        .split('\n')
        .map((l) => (l ? `> ${l}` : '>'))
        .join('\n')
      return `> [!${ALERT[tone] ?? 'NOTE'}]\n${inner}`
    }
    case 'codeBlock': {
      const code = plainText(node)
      const longest = Math.max(2, ...(code.match(/`+/g) ?? []).map((r) => r.length))
      const fence = '`'.repeat(longest + 1)
      return `${fence}${node.attrs?.language ?? ''}\n${code}\n${fence}`
    }
    case 'horizontalRule':
      return '---'
    case 'image': {
      const src = safeImage(node.attrs?.src)
      if (!src) return ''
      const alt = String(node.attrs?.alt ?? '').replace(/[[\]\\]/g, '\\$&')
      return `![${alt}](${src})`
    }
    case 'embed': {
      const { kind, src, title } = node.attrs ?? {}
      if (!embedSource(kind, src)) return ''
      const link = embedLink(kind, src)
      const name = escapeText(String(title || (kind === 'youtube' ? 'YouTube video' : (link ?? 'PDF'))))
      // A PDF lives inside the note; Markdown has nowhere to keep it, so it is named.
      return link ? `[${name}](${link})` : `_PDF: ${name} (kept in the note; export HTML to take it along)_`
    }
    case 'table':
      return table(node)
    case 'details': {
      const summary = node.content?.find((c) => c.type === 'detailsSummary')
      const content = node.content?.find((c) => c.type === 'detailsContent')
      return `<details>\n<summary>${inlineMarkdown(summary?.content)}</summary>\n\n${blocksMarkdown(content?.content ?? [])}\n\n</details>`
    }
    default:
      return blocksMarkdown(node.content ?? [])
  }
}

function blocksMarkdown(blocks: readonly PmNode[], tight = false): string {
  const parts = blocks.map(blockMarkdown).filter((p, i) => p !== '' || blocks[i]?.type === 'paragraph')
  // Inside a list item, a nested list sits right under its paragraph.
  return parts
    .map((p, i) => {
      if (i === 0) return p
      const kind = blocks[i]?.type ?? ''
      return (tight && /List$/.test(kind) ? '\n' : '\n\n') + p
    })
    .join('')
}

/** The whole note as a Markdown file: its title as the one top heading, then its blocks. */
export function noteMarkdown(title: string, blocks: readonly PmNode[]): string {
  const body = blocksMarkdown(blocks)
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return `# ${escapeText(title)}\n${body ? `\n${body}\n` : ''}`
}
