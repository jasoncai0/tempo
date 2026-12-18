import {open,readdir,readFile,realpath,stat,lstat} from 'node:fs/promises'
import {extname,relative,resolve,sep} from 'node:path'
import {DOCUMENT_MAX_BYTES,extractDocumentText} from './document-text.ts'

export type ProjectFileKind = 'document' | 'text' | 'binary'
export type ProjectFileInfo = {
  path: string
  name: string
  size: number
  modifiedAt: string
  kind: ProjectFileKind
}
export type ProjectFileList = {root: string; items: ProjectFileInfo[]; truncated: boolean}
export type ProjectFileContent = {file: ProjectFileInfo; text: string | null; truncated: boolean; binary?: boolean; message?: string}

const MAX_FILES = 1000
const MAX_PREVIEW_CHARS = 120_000
const MAX_TEXT_BYTES = 2 * 1024 * 1024
const IGNORED_DIRECTORIES = new Set(['.git','node_modules','data','dist','coverage','.worktrees'])
const IGNORED_FILES = new Set(['.DS_Store'])
const DOCUMENT_EXTENSIONS = new Set(['.md','.txt','.docx','.pdf'])
const TEXT_EXTENSIONS = new Set([
  '.c','.cc','.cfg','.cjs','.command','.conf','.cpp','.css','.csv','.example','.gitattributes','.gitignore',
  '.go','.h','.hpp','.htm','.html','.ini','.java','.js','.json','.jsonl','.jsx','.kt','.log','.map','.mjs',
  '.md','.php','.plist','.py','.rb','.rs','.sh','.sql','.svg','.swift','.toml','.ts','.tsx','.txt','.xml',
  '.yaml','.yml','.zsh'
])

function isInside(base: string, full: string) {
  return full === base || full.startsWith(base + sep)
}
function ignoredName(name: string) {
  return IGNORED_FILES.has(name)
    || name === '.env'
    || (name.startsWith('.env.') && name !== '.env.example')
    || name.endsWith('.sqlite') || name.endsWith('.sqlite-wal') || name.endsWith('.sqlite-shm')
}
function fileKind(name: string): ProjectFileKind {
  const extension = extname(name).toLowerCase()
  if (DOCUMENT_EXTENSIONS.has(extension)) return 'document'
  if (TEXT_EXTENSIONS.has(extension) || extension === '') return 'text'
  return 'binary'
}
function displayPath(base: string, full: string) {
  return relative(base, full).split(sep).join('/')
}

export function createProjectFiles(directory: string) {
  const root = resolve(directory)

  async function list(): Promise<ProjectFileList> {
    let info
    try { info = await lstat(root) } catch { throw Object.assign(new Error('工程目录不存在或不可读取'), {status: 404}) }
    if (!info.isDirectory()) throw Object.assign(new Error('工程目录不存在或不可读取'), {status: 404})
    const items: ProjectFileInfo[] = []
    let truncated = false
    async function walk(current: string) {
      if (truncated) return
      let entries
      try { entries = await readdir(current, {withFileTypes: true}) } catch { return }
      entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
      for (const entry of entries) {
        if (truncated) break
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          if (IGNORED_DIRECTORIES.has(entry.name)) continue
          await walk(resolve(current, entry.name))
          continue
        }
        if (!entry.isFile() || ignoredName(entry.name)) continue
        const full = resolve(current, entry.name)
        const info = await stat(full).catch(() => null)
        if (!info) continue
        items.push({
          path: displayPath(root, full),
          name: entry.name,
          size: info.size,
          modifiedAt: info.mtime.toISOString(),
          kind: fileKind(entry.name)
        })
        if (items.length >= MAX_FILES) { truncated = true; break }
      }
    }
    await walk(root)
    items.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || a.path.localeCompare(b.path, 'zh-CN'))
    return {root, items, truncated}
  }

  async function read(relativePath: string): Promise<ProjectFileContent> {
    if (!relativePath || relativePath.includes('\0')) throw Object.assign(new Error('缺少文件路径'), {status: 400})
    const full = resolve(root, relativePath)
    if (!isInside(root, full)) throw Object.assign(new Error('文件路径无效'), {status: 400})
    const parts = relativePath.split(/[\\/]+/).filter(Boolean)
    if (parts.some(part => IGNORED_DIRECTORIES.has(part) || ignoredName(part))) {
      throw Object.assign(new Error('文件路径无效'), {status: 400})
    }
    let info
    try { info = await lstat(full) } catch { throw Object.assign(new Error('工程文件不存在'), {status: 404}) }
    if (!info.isFile() || info.isSymbolicLink()) throw Object.assign(new Error('只能预览工程内的普通文件'), {status: 400})
    const realRoot = await realpath(root).catch(() => root)
    const realFile = await realpath(full).catch(() => '')
    if (!realFile || !isInside(realRoot, realFile)) throw Object.assign(new Error('文件路径无效'), {status: 400})
    const file: ProjectFileInfo = {
      path: displayPath(root, full),
      name: full.slice(full.lastIndexOf(sep) + 1),
      size: info.size,
      modifiedAt: info.mtime.toISOString(),
      kind: fileKind(full)
    }
    if (file.kind === 'binary') return {file, text: null, truncated: false, binary: true, message: '二进制文件暂不支持文本预览'}
    if (file.kind === 'document') {
      if (info.size > DOCUMENT_MAX_BYTES) throw Object.assign(new Error('文件超过 10 MB，无法预览'), {status: 400})
      const data = await readFile(full)
      const {text} = await extractDocumentText({name: file.name, data})
      const truncated = text.length > MAX_PREVIEW_CHARS
      return {file, text: truncated ? text.slice(0, MAX_PREVIEW_CHARS) : text, truncated}
    }
    if (info.size > MAX_TEXT_BYTES) {
      const handle = await open(full, 'r')
      try {
        const buffer = Buffer.alloc(MAX_TEXT_BYTES)
        const {bytesRead} = await handle.read(buffer, 0, MAX_TEXT_BYTES, 0)
        const text = new TextDecoder().decode(buffer.subarray(0, bytesRead)).replace(/^\uFEFF/, '')
        return {file, text, truncated: true}
      } finally { await handle.close() }
    }
    const data = await readFile(full)
    const text = new TextDecoder().decode(data).replace(/^\uFEFF/, '')
    const truncated = text.length > MAX_PREVIEW_CHARS
    return {file, text: truncated ? text.slice(0, MAX_PREVIEW_CHARS) : text, truncated}
  }

  return {root, list, read}
}

export type ProjectFiles = ReturnType<typeof createProjectFiles>
