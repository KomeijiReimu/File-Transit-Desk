import { currentSessionBinding } from '@/authEpoch'

let staged: { files: File[]; dir: string; path: string; binding: string; resourceVersion?: string } | undefined

export function stageFiles(files: File[], dir: string, path: string, resourceVersion?: string): void {
  const binding = currentSessionBinding()
  staged = binding && dir && files.length ? { files: [...files], dir, path, binding, resourceVersion } : undefined
}

export function clearStagedFiles() {
  staged = undefined
}

export function takeStagedFiles(dir: string, path: string, resourceVersion?: string) {
  const source = staged
  staged = undefined
  if (!source || source.binding !== currentSessionBinding() || source.dir !== dir || source.path !== path) return []
  if (source.resourceVersion !== resourceVersion) return undefined
  return source.files
}
