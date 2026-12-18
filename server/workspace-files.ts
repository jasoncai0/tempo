import {lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile} from 'node:fs/promises'
import {dirname, extname, relative, resolve, sep} from 'node:path'
import {homedir} from 'node:os'
import {DOCUMENT_MAX_BYTES, extractDocumentText} from './document-text.ts'

export const WORKSPACE_DRAFT_DIR = '时伴草稿'

export type WorkspaceFileInfo = {
  path: string
  name: string
  size: number
  modifiedAt: string
  kind: 'document'
}
export type WorkspaceFileList = {root: string; items: WorkspaceFileInfo[]; truncated: boolean}
export type WorkspaceFileContent = {
  file: WorkspaceFileInfo
  text: string
  truncated: boolean
  message?: string
}

const MAX_FILES = 1000
const MAX_PREVIEW_CHARS = 120_000
const IGNORED_DIRECTORIES = new Set(['node_modules', 'data', 'dist', 'coverage', '.worktrees'])
const DOCUMENT_EXTENSIONS = new Set(['.md', '.txt', '.docx', '.pdf'])

export function defaultWorkspaceDirectory() {
  return resolve(homedir(), 'Documents', '时伴工作区')
}

export function resolveWorkspaceDirectory(value = process.env.TEMPO_WORKSPACE_DIR) {
  if (!value) return defaultWorkspaceDirectory()
  const expanded = value === '~' ? homedir() : value.startsWith('~/') ? resolve(homedir(), value.slice(2)) : value
  return resolve(expanded)
}

function isInside(base: string, full: string) {
  return full === base || full.startsWith(base + sep)
}
function isDocument(name: string) {
  return DOCUMENT_EXTENSIONS.has(extname(name).toLowerCase())
}
function ignoredName(name: string) {
  return name.startsWith('.') || !isDocument(name)
}
function displayPath(base: string, full: string) {
  return relative(base, full).split(sep).join('/')
}
function validateRelative(relativePath: string) {
  if (!relativePath || relativePath.includes('\0')) {
    throw Object.assign(new Error('缺少文件路径'), {status: 400})
  }
  const parts = relativePath.split(/[\\/]+/).filter(Boolean)
  if (!parts.length || parts.some(part => part === '..' || part.startsWith('.')) || !isDocument(parts[parts.length - 1])) {
    throw Object.assign(new Error('文件路径无效'), {status: 400})
  }
  return parts
}
function safeFailure(error: any, message: string) {
  if (error?.status) return error
  return Object.assign(new Error(message + (error?.message ? '：' + error.message : '')), {status: 503})
}

export function createWorkspaceFiles(directory: string) {
  const root = resolve(directory)

  async function ensure() {
    try {
      await mkdir(root, {recursive: true, mode: 0o700})
      const info = await stat(root)
      if (!info.isDirectory()) throw Object.assign(new Error('工作区路径不是目录'), {status: 503})
    } catch (error) {
      throw safeFailure(error, '用户工作区不可读写')
    }
  }

  async function fullPath(relativePath: string) {
    const parts = validateRelative(relativePath)
    const full = resolve(root, ...parts)
    if (!isInside(root, full)) throw Object.assign(new Error('文件路径无效'), {status: 400})
    return {full, parts}
  }

  async function list(): Promise<WorkspaceFileList> {
    await ensure()
    const items: WorkspaceFileInfo[] = []
    let truncated = false
    async function walk(current: string) {
      if (truncated) return
      let entries
      try { entries = await readdir(current, {withFileTypes: true}) } catch { return }
      entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
      for (const entry of entries) {
        if (truncated) break
        if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue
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
          kind: 'document'
        })
        if (items.length >= MAX_FILES) { truncated = true; break }
      }
    }
    await walk(root)
    items.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || a.path.localeCompare(b.path, 'zh-CN'))
    return {root, items, truncated}
  }

  async function read(relativePath: string): Promise<WorkspaceFileContent> {
    const {full} = await fullPath(relativePath)
    let info
    try { info = await lstat(full) } catch { throw Object.assign(new Error('工作区文件不存在'), {status: 404}) }
    if (!info.isFile() || info.isSymbolicLink()) throw Object.assign(new Error('只能预览工作区内的普通文档'), {status: 400})
    const realRoot = await realpath(root).catch(() => root)
    const realFile = await realpath(full).catch(() => '')
    if (!realFile || !isInside(realRoot, realFile)) throw Object.assign(new Error('文件路径无效'), {status: 400})
    const file: WorkspaceFileInfo = {
      path: displayPath(root, full),
      name: full.slice(full.lastIndexOf(sep) + 1),
      size: info.size,
      modifiedAt: info.mtime.toISOString(),
      kind: 'document'
    }
    if (!info.size) return {file, text: '', truncated: false}
    if (info.size > DOCUMENT_MAX_BYTES) throw Object.assign(new Error('文件超过 10 MB，无法预览'), {status: 400})
    const data = await readFile(full)
    const {text} = await extractDocumentText({name: file.name, data})
    const truncated = text.length > MAX_PREVIEW_CHARS
    return {file, text: truncated ? text.slice(0, MAX_PREVIEW_CHARS) : text, truncated}
  }

  async function writeText(relativePath: string, text: string) {
    const {full} = await fullPath(relativePath)
    await ensure()
    await mkdir(dirname(full), {recursive: true, mode: 0o700})
    const temporary = full + '.writing'
    await writeFile(temporary, text, 'utf8')
    await rename(temporary, full)
  }

  async function remove(relativePath: string) {
    const {full} = await fullPath(relativePath)
    try { await unlink(full) } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error
    }
  }

  async function exists(relativePath: string) {
    try {
      const {full} = await fullPath(relativePath)
      const info = await lstat(full)
      return info.isFile() && !info.isSymbolicLink()
    } catch { return false }
  }

  return {root, ensure, list, read, writeText, remove, exists}
}

export type WorkspaceFiles = ReturnType<typeof createWorkspaceFiles>
