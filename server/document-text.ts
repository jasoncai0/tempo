import {unzipSync} from 'fflate'

export const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024
const supported = new Map([
  ['.md', 'text/markdown'],
  ['.txt', 'text/plain'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.pdf', 'application/pdf']
] as const)

export type DocumentFormat = 'md' | 'txt' | 'docx' | 'pdf'

export function documentFormat(name: string, mimeType?: string) {
  const ext = name.toLowerCase().match(/\.[a-z0-9]+$/)?.[0]
  if (!ext || !supported.has(ext as any)) {
    throw Object.assign(new Error('目前只支持 .md、.txt、.docx、.pdf 文档'), {status: 400})
  }
  return ext.slice(1) as DocumentFormat
}

export function documentMime(name: string) {
  const format = documentFormat(name)
  return supported.get('.' + format)!
}

function decodeXml(value: string) {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&')
}

export function docxText(data: Uint8Array) {
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(data, {filter: file => file.name === 'word/document.xml'})
  } catch {
    throw Object.assign(new Error('这个 .docx 文件无法解压，可能已经损坏'), {status: 400})
  }
  const xml = entries['word/document.xml']
  if (!xml) throw Object.assign(new Error('这个 .docx 文件缺少正文'), {status: 400})
  const decoded = new TextDecoder().decode(xml)
  const text = decoded
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '')
  return decodeXml(text).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

export async function pdfText(data: Uint8Array) {
  let pdf: any
  try {
    const module = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const task = module.getDocument({data: new Uint8Array(data), useSystemFonts: true, disableFontFace: true, verbosity: 0})
    pdf = await task.promise
    const pages: string[] = []
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number)
      const content = await page.getTextContent()
      const line = (content.items as any[])
        .map(item => typeof item.str === 'string' ? item.str + (item.hasEOL ? '\n' : '') : '')
        .join('')
      pages.push(line.trim())
    }
    return pages.join('\n\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  } catch (error: any) {
    if (error?.status) throw error
    throw Object.assign(new Error('这个 PDF 无法读取文字层'), {status: 400})
  } finally {
    await pdf?.destroy?.()
  }
}

export async function extractDocumentText({name, data}: {name: string; data: Uint8Array}) {
  if (data.byteLength > DOCUMENT_MAX_BYTES) throw Object.assign(new Error('文档不能超过 10 MB'), {status: 400})
  if (!data.byteLength) throw Object.assign(new Error('文档内容为空'), {status: 400})
  const format = documentFormat(name)
  let text: string
  if (format === 'md' || format === 'txt') {
    text = new TextDecoder().decode(data).replace(/^\uFEFF/, '')
  } else if (format === 'docx') {
    text = docxText(data)
  } else {
    text = await pdfText(data)
  }
  text = text.replace(/\r\n?/g, '\n').replace(/\u0000/g, '').trim()
  if (!text) throw Object.assign(new Error('文档里没有可提取的文字'), {status: 400})
  if (text.length > 2_000_000) throw Object.assign(new Error('文档文字超过 200 万字上限'), {status: 400})
  return {format, text}
}

export function chunkText(input: string, maxChars = 700, overlap = 80) {
  const text = input.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
  if (!text) return []
  const chunks: string[] = []
  let start = 0
  while (start < text.length) {
    let end = Math.min(text.length, start + maxChars)
    if (end < text.length) {
      const window = text.slice(start, end)
      const cuts = ['\n\n', '\n', '。', '！', '？', '. ', '; ', '；', '，', ',', ' '].map(mark => window.lastIndexOf(mark))
      const cut = Math.max(...cuts)
      if (cut > Math.floor(maxChars * 0.45)) end = start + cut + 1
    }
    const piece = text.slice(start, end).trim()
    if (piece) chunks.push(piece)
    if (end >= text.length) break
    start = Math.max(start + 1, end - overlap)
    if (chunks.length >= 800) throw Object.assign(new Error('文档分块过多，请拆分后上传'), {status: 400})
  }
  return chunks
}
