/** Hands the browser a file to save. False where it can't (no object URLs: an old webview, a test). */
export function downloadFile(name: string, data: string | Uint8Array, type: string): boolean {
  if (typeof URL.createObjectURL !== 'function') return false
  const part = typeof data === 'string' ? data : (data.slice().buffer as ArrayBuffer)
  const url = URL.createObjectURL(new Blob([part], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.style.display = 'none'
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
  return true
}
