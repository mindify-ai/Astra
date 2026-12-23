// A note as a PDF: the HTML export, handed to the system's print dialog, whose "Save as PDF" writes the file.
// The page is laid out by the browser's own print engine, so text stays selectable and pictures stay sharp.

/**
 * Opens the print dialog on `html` (a whole document). False where the window cannot print (a phone's webview).
 * The frame is sandboxed: the document's markup cannot run scripts, and it is removed once printing is over.
 */
export function printHtml(html: string): boolean {
  if (typeof window === 'undefined' || typeof window.print !== 'function') return false
  const frame = document.createElement('iframe')
  frame.setAttribute('aria-hidden', 'true')
  frame.setAttribute('sandbox', 'allow-same-origin allow-modals')
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden'
  frame.srcdoc = html
  let done = false
  const remove = () => {
    if (done) return
    done = true
    setTimeout(() => frame.remove(), 500)
  }
  frame.addEventListener('load', () => {
    const w = frame.contentWindow
    if (!w) return remove()
    w.addEventListener('afterprint', remove)
    // Pictures are in the page already (data: URLs), so it is ready as soon as it has loaded.
    w.focus()
    w.print()
    // Some webviews never say they are done.
    setTimeout(remove, 60_000)
  })
  document.body.append(frame)
  return true
}

/** A file name for a note: its title, without the characters file systems refuse. */
export function noteFileName(title: string, ext: string): string {
  const base = title
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is being removed
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  return `${base || 'Untitled'}.${ext}`
}
