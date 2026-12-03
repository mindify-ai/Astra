/**
 * XML previews. A KiCad netlist export (`<export>` with components and nets, what eeschema writes for BOM and
 * netlist tools) becomes a `Design` and draws as a block diagram. Any other XML previews as its structure.
 */
import type { Design, DesignInstance, DesignNet, Direction } from './design'

/** Parses XML text. Throws with the parser's message when it is not well formed. */
export function parseXml(source: string): Document {
  const doc = new DOMParser().parseFromString(source, 'application/xml')
  const error = doc.getElementsByTagName('parsererror')[0]
  if (error) {
    const message = (error.textContent ?? '').trim().split('\n')[0] ?? ''
    throw new Error(message || 'The XML is not well formed')
  }
  if (!doc.documentElement) throw new Error('The XML has no root element')
  return doc
}

const kids = (el: Element | null | undefined, tag: string): Element[] =>
  el ? Array.from(el.children).filter((c) => c.tagName === tag) : []
const kid = (el: Element | null | undefined, tag: string): Element | null => kids(el, tag)[0] ?? null

/** KiCad's electrical pin types, as signal directions. */
function pinDirection(type: string | null): Direction {
  if (type === 'input' || type === 'power_in') return 'input'
  if (type === 'output' || type === 'power_out') return 'output'
  return 'inout'
}

/** The design in a KiCad netlist export, or null when the document is some other XML. */
export function kicadNetlist(doc: Document): Design | null {
  const root = doc.documentElement
  const netsEl = kid(root, 'nets')
  if (root.tagName !== 'export' || !netsEl) return null

  const instances: DesignInstance[] = []
  const byRef = new Map<string, DesignInstance>()
  for (const comp of kids(kid(root, 'components'), 'comp')) {
    const ref = comp.getAttribute('ref') ?? ''
    const source = kid(comp, 'libsource')
    const part = source?.getAttribute('part') ?? ''
    const entry: DesignInstance = {
      name: ref,
      // The part alone names the block; its library is listed with the design.
      cell: part || '?',
      pins: [],
      value: kid(comp, 'value')?.textContent?.trim() || null,
    }
    instances.push(entry)
    byRef.set(ref, entry)
  }

  const nets: DesignNet[] = []
  for (const net of kids(netsEl, 'net')) {
    const pins: DesignNet['pins'] = []
    for (const node of kids(net, 'node')) {
      const inst = byRef.get(node.getAttribute('ref') ?? '')
      const pin = node.getAttribute('pin') ?? ''
      if (!inst || !pin) continue
      if (!inst.pins.some((p) => p.name === pin)) {
        inst.pins.push({ name: pin, direction: pinDirection(node.getAttribute('pintype')) })
      }
      pins.push({ instance: inst.name, pin })
    }
    nets.push({ name: net.getAttribute('name') ?? net.getAttribute('code') ?? '', pins })
  }
  // Pins read best in numeric order, whatever order the nets named them in.
  for (const inst of instances) {
    inst.pins.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
  }

  const source = kid(kid(root, 'design'), 'source')?.textContent?.trim() ?? ''
  const libparts = kids(kid(root, 'libparts'), 'libpart')
  return {
    name: (source.split(/[\\/]/).pop() ?? '').replace(/\.kicad_sch$|\.sch$/, '') || 'Netlist',
    format: 'KICAD NETLIST XML',
    ports: [],
    instances,
    nets,
    cells: libparts.length || new Set(instances.map((i) => i.cell)).size,
    libraries: kids(kid(root, 'libraries'), 'library').map((l) => l.getAttribute('logical') ?? ''),
  }
}

export interface XmlSummary {
  root: string
  elements: number
  attributes: number
  depth: number
  /** The most frequent element names. */
  tags: { name: string; count: number }[]
}

export function summariseXml(doc: Document): XmlSummary {
  const counts = new Map<string, number>()
  let elements = 0
  let attributes = 0
  let depth = 0
  const stack: [Element, number][] = [[doc.documentElement, 1]]
  while (stack.length > 0) {
    const [el, level] = stack.pop() as [Element, number]
    elements++
    attributes += el.attributes.length
    depth = Math.max(depth, level)
    counts.set(el.tagName, (counts.get(el.tagName) ?? 0) + 1)
    for (const child of Array.from(el.children)) stack.push([child, level + 1])
  }
  const tags = [...counts]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, 12)
  return { root: doc.documentElement.tagName, elements, attributes, depth, tags }
}
