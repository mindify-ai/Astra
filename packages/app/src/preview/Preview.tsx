import { Component, lazy, type ReactNode, Suspense } from 'react'
import { CircuitView } from './CircuitView'
import { DrawingView } from './DrawingView'
import { previewKind } from './formats'
import { PreviewError } from './frame'
import { EdifView, XmlView } from './NetlistView'
import { VariantView } from './VariantView'
import { BoardView, GerberView, SchematicView } from './Views2D'

// three.js and the physics engine load only when a model is opened.
const MeshViewer = lazy(() => import('./MeshViewer'))
// The grid and its formula engine load only when a table is opened.
const TableView = lazy(() => import('./docs/TableView'))

/**
 * Keeps a preview's failure inside its pane: a drawing that throws, or the 3D viewer's code failing to load
 * while offline, leaves the editor (and the CODE view of the same file) working.
 */
class PreviewBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  override state: { error: string | null } = { error: null }

  static getDerivedStateFromError(err: unknown) {
    return { error: err instanceof Error ? err.message : String(err) }
  }

  override render() {
    if (this.state.error === null) return this.props.children
    return (
      <PreviewError title="This preview couldn't be shown.">
        {this.state.error} Switch to CODE to keep working on the file. If you are offline, the 3D viewer and
        the table view load the first time you open one while connected.
      </PreviewError>
    )
  }
}

/**
 * Draws a CAD, EDA or genomics file, or a table of delimited text, from its text, or from its `bytes` when it
 * is a binary file (a binary STL, a `.vcf.gz`). The caller checks `previewKind(path)` first. A preview that
 * edits the file (the table, VCF, MAF) reports the new text through `onChange`; without it, it is read only.
 * A part (STL, OBJ, DXF) offers to open on the Thermal design screen through `onThermal`.
 */
export function Preview({
  path,
  text,
  bytes,
  onChange,
  onThermal,
}: {
  path: string
  text: string
  bytes?: Uint8Array | null
  onChange?: (text: string) => void
  /** Open the part on the Thermal design screen (CAD files only). */
  onThermal?: () => void
}) {
  return <PreviewBoundary>{view(path, text, bytes ?? null, onChange, onThermal)}</PreviewBoundary>
}

function view(
  path: string,
  text: string,
  bytes: Uint8Array | null,
  onChange?: (text: string) => void,
  onThermal?: () => void,
): ReactNode {
  switch (previewKind(path)) {
    case 'mesh':
      return (
        <Suspense
          fallback={<p className="m-0 grow bg-surface-sunken p-6 text-ink-muted">Loading the 3D viewer…</p>}
        >
          <MeshViewer path={path} text={text} bytes={bytes} onThermal={onThermal} />
        </Suspense>
      )
    case 'pcb':
      return <BoardView text={text} />
    case 'schematic':
      return <SchematicView text={text} />
    case 'gerber':
      return <GerberView path={path} text={text} />
    case 'spice':
      return <CircuitView text={text} />
    case 'drawing':
      return <DrawingView text={text} onThermal={onThermal} />
    case 'edif':
      return <EdifView text={text} />
    case 'xml':
      return <XmlView text={text} />
    case 'variants':
      return <VariantView path={path} text={text} bytes={bytes} onChange={onChange} />
    case 'table':
      return (
        <Suspense
          fallback={<p className="m-0 grow bg-surface-sunken p-6 text-ink-muted">Loading the table…</p>}
        >
          <TableView path={path} text={text} onChange={onChange} />
        </Suspense>
      )
    default:
      return null
  }
}
