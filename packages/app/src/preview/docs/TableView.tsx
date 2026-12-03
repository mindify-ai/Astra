import { useMemo } from 'react'
import { previewLabel } from '../formats'
import { PreviewError } from '../frame'
import { openCsv, saveCsv } from './csv'
import { SheetView } from './SheetView'

/**
 * Comma- or tab-separated text as a grid. The file stays text: an edit in the grid rewrites just the lines
 * it touches, and CODE shows the same file.
 */
export default function TableView({
  path,
  text,
  onChange,
}: {
  path: string
  text: string
  onChange?: (text: string) => void
}) {
  const table = useMemo(() => {
    try {
      return { workbook: openCsv(text, path), error: null }
    } catch (err) {
      return { workbook: null, error: err instanceof Error ? err.message : String(err) }
    }
  }, [text, path])
  if (!table.workbook) {
    return (
      <PreviewError title="This table couldn't be read.">
        {table.error} Switch to CODE to see the text.
      </PreviewError>
    )
  }
  const workbook = onChange ? table.workbook : { ...table.workbook, readOnly: true }
  return (
    <SheetView
      path={path}
      label={previewLabel(path)}
      model={workbook}
      onChange={(next) => onChange?.(saveCsv(next))}
    />
  )
}
