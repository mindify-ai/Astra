import { Component, lazy, type ReactNode, Suspense } from 'react'
import { CircuitView } from './CircuitView'
import { DrawingView } from './DrawingView'
import { previewKind } from './formats'
import { PreviewError } from './frame'
import { EdifView, XmlView } from './NetlistView'
import { BoardView, GerberView, SchematicView } from './Views2D'

// three.js and the physics engine load only when a model is opened.
const MeshViewer = lazy(() => import('./MeshViewer'))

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
        {this.state.error} Switch to CODE to keep working on the file. If you are offline, the 3D viewer loads
        the first time you open a model while connected.
      </PreviewError>
    )
  }
}

/** Draws a CAD or EDA file from its text. The caller checks `previewKind(path)` first. */
export function Preview({ path, text }: { path: string; text: string }) {
  return <PreviewBoundary>{view(path, text)}</PreviewBoundary>
}

function view(path: string, text: string): ReactNode {
  switch (previewKind(path)) {
    case 'mesh':
      return (
        <Suspense
          fallback={<p className="m-0 grow bg-surface-sunken p-6 text-ink-muted">Loading the 3D viewer…</p>}
        >
          <MeshViewer path={path} text={text} />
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
      return <DrawingView text={text} />
    case 'edif':
      return <EdifView text={text} />
    case 'xml':
      return <XmlView text={text} />
    default:
      return null
  }
}
