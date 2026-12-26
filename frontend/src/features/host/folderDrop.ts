// Keep the native File inside the trusted drop callback. The virtual entry's
// fullPath is a browser path and must never be used as the shared directory.
type FolderBridge = { postMessageWithAdditionalObjects: (message: string, objects: File[]) => void }
export type FolderDrop = { id: string; name: string }

export function handOffFolder(trusted: boolean, item: { getAsFile?: () => File | null }): FolderDrop | undefined {
  if (!trusted || window.top !== window || location.pathname !== '/control') return
  try {
    const host = (window as Window & { chrome?: { webview?: FolderBridge } }).chrome?.webview
    if (!host?.postMessageWithAdditionalObjects) return
    const folder = item.getAsFile?.()
    if (!folder?.name) return
    const id = crypto.randomUUID().replace(/-/g, '')
    host.postMessageWithAdditionalObjects(`ftd:folder-drop:${id}`, [folder])
    return { id, name: folder.name }
  } catch {
    // Older WebView2 versions may expose the method but reject this object.
    return
  }
}
