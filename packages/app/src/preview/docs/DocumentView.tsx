import { Component, lazy, type ReactNode, Suspense } from 'react'
import { documentLabel } from '../formats'
import { PreviewError, ToolButton } from '../frame'
import { BookView } from './BookView'
import type { DocModel } from './document'
import { ImageView } from './ImageView'
import { MailView } from './MailView'
import { SheetView } from './SheetView'
import { SlidesView } from './SlidesView'
import { TextDocView } from './TextDocView'

// pdf.js loads only when a PDF is opened.
const PdfView = lazy(() => import('./PdfView'))

/** Keeps a document view's failure inside its pane, so the rest of the editor keeps working. */
class DocumentBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  override state: { error: string | null } = { error: null }

  static getDerivedStateFromError(err: unknown) {
    return { error: err instanceof Error ? err.message : String(err) }
  }

  override render() {
    if (this.state.error === null) return this.props.children
    return (
      <PreviewError title="This document couldn't be shown.">
        {this.state.error} If you are offline, the PDF viewer loads the first time you open a PDF while
        connected.
      </PreviewError>
    )
  }
}

export interface History {
  canUndo: boolean
  canRedo: boolean
  undo: () => void
  redo: () => void
}

/**
 * Draws an opened document with the view for its kind. Views are controlled: they draw `model` and report
 * edits, so the editor owns the unsaved state and its history.
 */
export function DocumentView({
  path,
  model,
  onChange,
  history,
}: {
  path: string
  model: DocModel
  onChange: (next: DocModel, burst?: string) => void
  history?: History
}) {
  const label = documentLabel(path)
  const tools =
    history && !model.readOnly ? (
      <span className="flex items-center">
        <ToolButton disabled={!history.canUndo} onClick={history.undo}>
          UNDO
        </ToolButton>
        <ToolButton disabled={!history.canRedo} onClick={history.redo}>
          REDO
        </ToolButton>
      </span>
    ) : null
  const common = { path, label, tools }
  let view: ReactNode
  switch (model.kind) {
    case 'docx':
    case 'doc':
      view = <TextDocView {...common} model={model} onChange={onChange} />
      break
    case 'xlsx':
    case 'xls':
    case 'csv':
      view = <SheetView {...common} model={model} onChange={onChange} />
      break
    case 'pptx':
    case 'ppt':
      view = <SlidesView {...common} model={model} onChange={onChange} />
      break
    case 'epub':
      view = <BookView {...common} model={model} onChange={onChange} />
      break
    case 'msg':
    case 'eml':
      view = <MailView {...common} model={model} onChange={onChange} />
      break
    case 'image':
      view = <ImageView {...common} model={model} onChange={onChange} />
      break
    case 'pdf':
      view = (
        <Suspense
          fallback={<p className="m-0 grow bg-surface-sunken p-6 text-ink-muted">Loading the PDF viewer…</p>}
        >
          <PdfView {...common} model={model} onChange={onChange} />
        </Suspense>
      )
      break
  }
  return <DocumentBoundary>{view}</DocumentBoundary>
}
