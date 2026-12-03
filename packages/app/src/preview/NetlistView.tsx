import { ChevronLeftIcon, cx, Data, KVList, Spec } from '@astra/ui'
import { useMemo, useState } from 'react'
import { cellUsage, type Design, layoutDesign, MAX_DRAWN_INSTANCES, type PlacedNode } from './design'
import { parseEdif } from './edif'
import { PreviewError, PreviewFrame, usePanZoom } from './frame'
import { emptyBounds, pathOf } from './geom2d'
import { kicadNetlist, parseXml, summariseXml } from './xml'

const MAX_NETS_LISTED = 200

function attempt<T>(parse: () => T): { ok: true; value: T } | { ok: false; error: string } {
  try {
    return { ok: true, value: parse() }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function EdifView({ text }: { text: string }) {
  const parsed = useMemo(() => attempt(() => parseEdif(text)), [text])
  if (!parsed.ok) return <PreviewError title="This netlist can't be drawn.">{parsed.error}</PreviewError>
  return <NetlistView design={parsed.value} label="EDA · EDIF NETLIST" />
}

/** XML: a KiCad netlist export draws as a block diagram; anything else shows its structure. */
export function XmlView({ text }: { text: string }) {
  const parsed = useMemo(
    () =>
      attempt(() => {
        const doc = parseXml(text)
        return { doc, design: kicadNetlist(doc) }
      }),
    [text],
  )
  if (!parsed.ok) return <PreviewError title="This XML can't be read.">{parsed.error}</PreviewError>
  const { doc, design } = parsed.value
  return design ? <NetlistView design={design} label="EDA · KICAD NETLIST XML" /> : <XmlStructure doc={doc} />
}

// ── Block diagram ──────────────────────────────────────────────────────────

function Node({ node }: { node: PlacedNode }) {
  if (node.kind === 'port') {
    // A flag pointing the way the signal travels.
    const { x, y, w, h } = node
    const tip = 8
    const outline =
      node.direction === 'output'
        ? `M${x} ${y + h / 2}L${x + tip} ${y}H${x + w}V${y + h}H${x + tip}Z`
        : `M${x} ${y}H${x + w - tip}L${x + w} ${y + h / 2}L${x + w - tip} ${y + h}H${x}Z`
    return (
      <g>
        <path d={outline} strokeWidth={1} className="fill-surface-raised stroke-line-strong" />
        <text
          x={node.direction === 'output' ? x + tip + 4 : x + 6}
          y={y + h / 2}
          fontSize={11}
          dominantBaseline="central"
          className="fill-ink font-mono"
        >
          {node.name}
        </text>
      </g>
    )
  }
  return (
    <g>
      <rect
        x={node.x}
        y={node.y}
        width={node.w}
        height={node.h}
        strokeWidth={1}
        className="fill-surface-raised stroke-line-strong"
      />
      <text
        x={node.x + node.w / 2}
        y={node.y + 13}
        fontSize={11}
        textAnchor="middle"
        className="fill-ink font-mono"
      >
        {node.name}
      </text>
      <text
        x={node.x + node.w / 2}
        y={node.y + 26}
        fontSize={9}
        textAnchor="middle"
        className="fill-ink-muted font-mono"
      >
        {node.value ? `${node.cell} · ${node.value}` : node.cell}
      </text>
      {node.pins.map((pin) => (
        <text
          key={pin.name}
          x={pin.side === 'left' ? pin.at.x + 5 : pin.at.x - 5}
          y={pin.at.y}
          fontSize={9}
          textAnchor={pin.side === 'left' ? 'start' : 'end'}
          dominantBaseline="central"
          className="fill-ink-muted font-mono"
        >
          {pin.name}
        </text>
      ))}
    </g>
  )
}

export function NetlistView({ design, label }: { design: Design; label: string }) {
  const tooLarge = design.instances.length > MAX_DRAWN_INSTANCES
  const layout = useMemo(() => (tooLarge ? null : layoutDesign(design)), [design, tooLarge])
  const [selected, setSelected] = useState<string | null>(null)
  const { canvas, controls } = usePanZoom(layout?.bounds ?? emptyBounds(), 'Netlist diagram', 0.05, 1)
  const usage = useMemo(() => cellUsage(design), [design])
  const connected = design.nets.filter((n) => n.pins.length > 1).length

  return (
    <PreviewFrame
      label={label}
      toolbar={layout ? controls : null}
      aside={
        <>
          <div>
            <Spec as="h4" className="m-0 mb-2">
              DESIGN
            </Spec>
            <KVList
              dense
              items={[
                { k: 'Name', v: <Data>{design.name}</Data> },
                ...(design.ports.length > 0 ? [{ k: 'Ports', v: <Data>{design.ports.length}</Data> }] : []),
                { k: 'Instances', v: <Data>{design.instances.length.toLocaleString('en-US')}</Data> },
                { k: 'Nets', v: <Data>{design.nets.length.toLocaleString('en-US')}</Data> },
                { k: 'Cells', v: <Data>{design.cells}</Data> },
                ...(design.libraries.length > 0
                  ? [
                      {
                        k: 'Libraries',
                        v: <span className="text-body-sm">{design.libraries.join(', ')}</span>,
                      },
                    ]
                  : []),
              ]}
            />
          </div>
          {usage.length > 0 ? (
            <div>
              <Spec as="h4" className="m-0 mb-2">
                CELL USE
              </Spec>
              <KVList
                dense
                items={usage
                  .slice(0, 30)
                  .map((u) => ({ k: <Data>{u.cell}</Data>, v: <Data>{u.count}</Data> }))}
              />
            </div>
          ) : null}
          {design.nets.length > 0 ? (
            <fieldset className="m-0 border-0 p-0">
              <legend className="mb-2 p-0">
                <Spec>
                  NETS · {design.nets.length.toLocaleString('en-US')}
                  {layout ? ' · SELECT TO TRACE' : ''}
                </Spec>
              </legend>
              <div className="flex flex-col border-b border-line">
                {design.nets.slice(0, MAX_NETS_LISTED).map((net) => {
                  const on = selected === net.name
                  return (
                    <button
                      key={net.name}
                      type="button"
                      aria-pressed={on}
                      disabled={!layout}
                      onClick={() => setSelected(on ? null : net.name)}
                      className={cx(
                        'flex items-center gap-3 border-0 border-t border-line bg-transparent px-0 py-2.5 text-left',
                        on ? 'text-ink' : 'text-ink-muted',
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className={cx('inline-block h-0.5 w-3 shrink-0', on ? 'bg-ink' : 'bg-signal')}
                      />
                      <Data className="min-w-0 grow truncate">{net.name}</Data>
                      <Data className="text-ink-muted">{net.pins.length}</Data>
                    </button>
                  )
                })}
              </div>
              {design.nets.length > MAX_NETS_LISTED ? (
                <p className="m-0 mt-2 text-body-sm text-ink-muted">
                  {(design.nets.length - MAX_NETS_LISTED).toLocaleString('en-US')} more nets are not listed.
                </p>
              ) : null}
            </fieldset>
          ) : null}
        </>
      }
    >
      {layout ? (
        canvas(
          <>
            {layout.nets.map((net) => {
              const on = selected === net.name
              return (
                <g key={net.name} opacity={selected && !on ? 0.3 : 1}>
                  <title>
                    {net.name} · {net.pins} pins
                  </title>
                  {net.wires.map((wire, i) => (
                    <path
                      // biome-ignore lint/suspicious/noArrayIndexKey: a net's wires have no other identity
                      key={i}
                      d={pathOf(wire)}
                      strokeWidth={on ? 2.25 : 1.25}
                      strokeLinejoin="round"
                      className={cx('fill-none', on ? 'stroke-ink' : 'stroke-signal')}
                    />
                  ))}
                </g>
              )
            })}
            {layout.nodes.map((node) => (
              <Node key={node.id} node={node} />
            ))}
          </>,
        )
      ) : (
        <div className="flex grow flex-col justify-center gap-2 p-6">
          <p className="m-0 text-ink-muted">
            This netlist has {design.instances.length.toLocaleString('en-US')} instances and{' '}
            {connected.toLocaleString('en-US')} connected nets: too many to draw legibly. Its cells and nets
            are listed beside.
          </p>
          <Spec>DIAGRAMS DRAW UP TO {MAX_DRAWN_INSTANCES} INSTANCES</Spec>
        </div>
      )}
    </PreviewFrame>
  )
}

// ── XML structure ──────────────────────────────────────────────────────────

const MAX_CHILDREN = 200
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

function XmlNode({ el, depth }: { el: Element; depth: number }) {
  const [open, setOpen] = useState(depth < 2)
  const children = Array.from(el.children)
  const attrs = Array.from(el.attributes)
  const own = children.length === 0 ? (el.textContent ?? '').trim() : ''
  const row = (
    <>
      <Data className="text-ink">{el.tagName}</Data>
      {attrs.slice(0, 4).map((a) => (
        <Data key={a.name} className="min-w-0 truncate text-ink-muted">
          {a.name}=<span className="text-signal">"{clip(a.value, 32)}"</span>
        </Data>
      ))}
      {attrs.length > 4 ? <Data className="text-ink-muted">+{attrs.length - 4}</Data> : null}
      {own ? <span className="min-w-0 truncate text-body-sm text-ink-muted">{clip(own, 96)}</span> : null}
      {children.length > 0 ? <Spec className="ml-auto shrink-0 pl-3">{children.length}</Spec> : null}
    </>
  )
  const indent = { paddingLeft: `${16 + depth * 16}px` }
  return (
    <li className="m-0 list-none p-0">
      {children.length > 0 ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          style={indent}
          className="flex h-7 w-full items-center gap-2 border-0 bg-transparent pr-4 text-left hover:bg-surface-raised"
        >
          <ChevronLeftIcon
            size={12}
            className={cx('shrink-0 text-ink-muted', open ? '-rotate-90' : 'rotate-180')}
          />
          {row}
        </button>
      ) : (
        <div style={indent} className="flex h-7 items-center gap-2 pr-4">
          <span className="w-3 shrink-0" />
          {row}
        </div>
      )}
      {open && children.length > 0 ? (
        <ul className="m-0 p-0">
          {children.slice(0, MAX_CHILDREN).map((child, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: document order is the identity
            <XmlNode key={i} el={child} depth={depth + 1} />
          ))}
          {children.length > MAX_CHILDREN ? (
            <li
              style={{ paddingLeft: `${44 + depth * 16}px` }}
              className="list-none py-1 text-body-sm text-ink-muted"
            >
              {(children.length - MAX_CHILDREN).toLocaleString('en-US')} more elements
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  )
}

function XmlStructure({ doc }: { doc: Document }) {
  const summary = useMemo(() => summariseXml(doc), [doc])
  return (
    <PreviewFrame
      label="XML · STRUCTURE"
      aside={
        <>
          <div>
            <Spec as="h4" className="m-0 mb-2">
              DOCUMENT
            </Spec>
            <KVList
              dense
              items={[
                { k: 'Root', v: <Data>{summary.root}</Data> },
                { k: 'Elements', v: <Data>{summary.elements.toLocaleString('en-US')}</Data> },
                { k: 'Attributes', v: <Data>{summary.attributes.toLocaleString('en-US')}</Data> },
                { k: 'Depth', v: <Data>{summary.depth}</Data> },
              ]}
            />
          </div>
          <div>
            <Spec as="h4" className="m-0 mb-2">
              ELEMENTS
            </Spec>
            <KVList
              dense
              items={summary.tags.map((t) => ({
                k: <Data>{t.name}</Data>,
                v: <Data>{t.count.toLocaleString('en-US')}</Data>,
              }))}
            />
          </div>
        </>
      }
    >
      <ul aria-label="Document structure" className="m-0 min-h-0 grow overflow-auto p-0 py-2">
        <XmlNode el={doc.documentElement} depth={0} />
      </ul>
    </PreviewFrame>
  )
}
