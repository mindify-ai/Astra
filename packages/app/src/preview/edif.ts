/**
 * An EDIF 2 0 0 netlist reader. EDIF is S-expressions: libraries of cells, each with views holding an
 * interface (ports) and contents (instances and nets). The preview draws the top cell, the one the file's
 * `design` names, or failing that the cell nothing else instantiates.
 */
import type { Design, DesignInstance, DesignNet, DesignPin, Direction } from './design'
import { isList, parseSExpr, type SExpr, type SList } from './sexpr'

// EDIF keywords are case-insensitive.
const is = (x: SExpr | undefined, keyword: string): x is SList =>
  isList(x) && typeof x[0] === 'string' && x[0].toLowerCase() === keyword
const kids = (list: SList | null | undefined, keyword: string): SList[] =>
  (list ?? []).filter((x): x is SList => is(x, keyword))
const kid = (list: SList | null | undefined, keyword: string): SList | null => kids(list, keyword)[0] ?? null

/** An EDIF name: a bare identifier, `(rename id "shown")`, `(array name n)` or `(member name i)`. */
function identifier(x: SExpr | undefined): string {
  if (typeof x === 'string') return x
  if (is(x, 'rename') || is(x, 'array')) return identifier(x[1])
  if (is(x, 'member')) return `${identifier(x[1])}[${x[2]}]`
  return ''
}
/** The name to show: a rename's string where there is one. */
function shown(x: SExpr | undefined): string {
  if (is(x, 'rename') && typeof x[2] === 'string') return x[2]
  if (is(x, 'array')) return shown(x[1])
  return identifier(x)
}

function direction(port: SList): Direction {
  const d = kid(port, 'direction')?.[1]
  const text = typeof d === 'string' ? d.toLowerCase() : ''
  return text === 'input' ? 'input' : text === 'output' ? 'output' : 'inout'
}

interface Cell {
  name: string
  library: string
  ports: DesignPin[]
  contents: SList | null
}

/** A cell's interface, with bus ports (`array`) expanded to one pin per bit. */
function interfaceOf(view: SList): DesignPin[] {
  const out: DesignPin[] = []
  for (const port of kids(kid(view, 'interface'), 'port')) {
    const name = port[1]
    const dir = direction(port)
    if (is(name, 'array')) {
      const width = Number.parseInt(String(name[2]), 10) || 0
      for (let i = 0; i < width; i++) out.push({ name: `${identifier(name)}[${i}]`, direction: dir })
    } else out.push({ name: identifier(name), direction: dir })
  }
  return out
}

/** Parses an EDIF netlist. Throws when the text isn't one. */
export function parseEdif(source: string): Design {
  const root = parseSExpr(source)
  if (!is(root, 'edif')) throw new Error('Not an EDIF file: it must start with (edif')

  const cells = new Map<string, Cell>()
  const libraries: string[] = []
  for (const lib of [...kids(root, 'library'), ...kids(root, 'external')]) {
    const library = identifier(lib[1])
    libraries.push(shown(lib[1]))
    for (const cell of kids(lib, 'cell')) {
      // A cell's netlist view is the one with contents; otherwise any view gives its interface.
      const views = kids(cell, 'view')
      const view = views.find((v) => kid(v, 'contents')) ?? views[0]
      const entry: Cell = {
        name: identifier(cell[1]),
        library,
        ports: view ? interfaceOf(view) : [],
        contents: view ? kid(view, 'contents') : null,
      }
      // Cell names are unique within a library; keep both a qualified and a bare key.
      cells.set(`${library}/${entry.name}`.toLowerCase(), entry)
      if (!cells.has(entry.name.toLowerCase())) cells.set(entry.name.toLowerCase(), entry)
    }
  }
  const lookup = (ref: SList | null): Cell | undefined => {
    if (!ref) return undefined
    const name = identifier(ref[1]).toLowerCase()
    const lib = kid(ref, 'libraryref')
    return (lib ? cells.get(`${identifier(lib[1])}/${name}`.toLowerCase()) : undefined) ?? cells.get(name)
  }
  const cellRefOf = (instance: SList): SList | null =>
    kid(kid(instance, 'viewref'), 'cellref') ?? kid(instance, 'cellref')

  const unique = [...new Set(cells.values())]
  const design = kid(root, 'design')
  let top = lookup(kid(design, 'cellref'))
  if (!top) {
    const used = new Set<Cell>()
    for (const c of unique)
      for (const i of kids(c.contents, 'instance')) {
        const target = lookup(cellRefOf(i))
        if (target) used.add(target)
      }
    top = unique
      .filter((c) => c.contents && !used.has(c))
      .sort((a, b) => kids(b.contents, 'instance').length - kids(a.contents, 'instance').length)[0]
  }
  if (!top) throw new Error('The EDIF file has no cell with contents to draw')

  const instances: DesignInstance[] = []
  const byId = new Map<string, DesignInstance>()
  for (const inst of kids(top.contents, 'instance')) {
    const ref = cellRefOf(inst)
    const cell = lookup(ref)
    const value = kids(inst, 'property').find((p) => /^(value|init|lut_init)$/i.test(identifier(p[1])))
    const literal = value ? (kid(value, 'string')?.[1] ?? kid(value, 'integer')?.[1]) : undefined
    const entry: DesignInstance = {
      name: shown(inst[1]),
      cell: cell?.name ?? (ref ? identifier(ref[1]) : '?'),
      pins: cell ? cell.ports.map((p) => ({ ...p })) : [],
      value: typeof literal === 'string' ? literal : null,
    }
    instances.push(entry)
    byId.set(identifier(inst[1]).toLowerCase(), entry)
  }

  const nets: DesignNet[] = []
  for (const net of kids(top.contents, 'net')) {
    const pins: DesignNet['pins'] = []
    for (const ref of kids(kid(net, 'joined'), 'portref')) {
      const pin = identifier(ref[1])
      const instanceRef = kid(ref, 'instanceref')
      if (!instanceRef) {
        pins.push({ instance: null, pin })
        continue
      }
      const inst = byId.get(identifier(instanceRef[1]).toLowerCase())
      if (!inst) continue
      // A pin on a cell the file doesn't define (a library primitive) is learnt from its use.
      const known = inst.pins.find((p) => p.name.toLowerCase() === pin.toLowerCase())
      if (!known) inst.pins.push({ name: pin, direction: 'inout' })
      pins.push({ instance: inst.name, pin: known?.name ?? pin })
    }
    nets.push({ name: shown(net[1]), pins })
  }

  return {
    name: design ? shown(design[1]) : top.name,
    format: 'EDIF',
    ports: top.ports,
    instances,
    nets,
    cells: unique.length,
    libraries,
  }
}
