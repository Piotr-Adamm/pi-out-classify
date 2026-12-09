// grepd: grep across PDFs, page by page. A PDF that read has extracted with Docling is searched in
// that extraction (from the cache); grepd.py reads the text layer of the others (fast, without
// Docling's models). The matching happens here.

import { stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { truncateHead, truncateLine } from '@earendil-works/pi-coding-agent'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { Static } from 'typebox'
import { loadDocumentText } from './cache.ts'
import { expandHome, loadConfig } from './config.ts'
import type { OutClassifyConfig } from './config.ts'
import { documentCacheKey } from './extractor.ts'
import { cachedTranscriptions } from './formulas.ts'
import { run } from './runHelper.ts'
import { getPython } from './setup.ts'
import type { SetupOptions } from './setup.ts'

const scriptPath = fileURLToPath(new URL('./grepd.py', import.meta.url))
const DEFAULT_LIMIT = 100
const MAX_LINE_CHARS = 500
const FIGURE_LINK = /!\[(Image|Formula)\]\(((?:fig|formula)-\d+-\d+)\)/g
const GLOB_CHARS = /[*?[\]{}]/

const parameters = Type.Object({
  pattern: Type.String({ description: 'Regex, or plain text with literal: true.' }),
  path: Type.Optional(
    Type.String({
      description: 'A PDF, a directory (recursive), or a glob (default: working directory).',
    })
  ),
  literal: Type.Optional(Type.Boolean({ description: 'Treat pattern as plain text.' })),
  ignoreCase: Type.Optional(
    Type.Boolean({ description: 'Default: smart-case (ignored if the pattern is all lowercase).' })
  ),
  words: Type.Optional(
    Type.Boolean({
      description: 'Pages containing all words of the pattern, in any order (plain text).',
    })
  ),
  context: Type.Optional(
    Type.Integer({ minimum: 0, description: 'Lines before and after each match, within its page.' })
  ),
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      description: `Maximum matching lines (default: ${DEFAULT_LIMIT}).`,
    })
  ),
})

type GrepdParams = Static<typeof parameters>

// --- Cleanup: text and pattern are compared cleaned up ---

// Accents older LaTeX PDFs put next to their letter instead of on it (L¨osung, fur ¨ x).
const LOOSE_ACCENTS = /[¨´`ˆ˜¸˘˙˚˝ˇ¯]/g
// pdfium's hyphenation point (Zu\uFFFEsammenfassung) and the soft hyphen.
const HYPHENATION_MARKS = /[\uFFFE\u00AD]/g
// Apostrophes and quotes, removed: d'Alembert finds D’Alembert, PDGLs finds PDGL’s.
const QUOTES = /['’‘‛ʼ"“”„‟«»‹›‚]/g
// Hyphens, dashes and the minus sign, folded to -: a typed x-1 finds x − 1 and x – 1.
const DASHES = /[‐‑‒–—―−]/g

// Loose accents and quotes removed, ligatures expanded (ﬁ → fi), accents folded (für → fur), dashes
// folded, whitespace collapsed.
function cleanUp(text: string): string {
  return text
    .replace(LOOSE_ACCENTS, '')
    .replace(HYPHENATION_MARKS, '')
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(QUOTES, '')
    .replace(DASHES, '-')
    .replace(/\s+/g, ' ')
    .trim()
}

interface Line {
  original: string
  // Cleaned up. A word hyphenated at the end ("Saiten-") is joined with the next line ("gleichung"),
  // which then starts at nextLineStart; matches from there on belong to the next line.
  text: string
  nextLineStart?: number
}

function pageLines(page: string): Line[] {
  const originals = page.split('\n')
  const cleaned = originals.map(cleanUp)
  return originals.map((original, i) => {
    const own = cleaned[i]
    const next = cleaned[i + 1] ?? ''
    if (/\p{L}-$/u.test(own) && /^\p{Ll}/u.test(next)) {
      return { original, text: own.slice(0, -1) + next, nextLineStart: own.length - 1 }
    }
    return { original, text: own }
  })
}

// --- Matching ---

function matchesLine(regex: RegExp, line: Line): boolean {
  const match = regex.exec(line.text)
  return match !== null && match.index < (line.nextLineStart ?? Infinity)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// For each line of a page, whether it is a hit.
type PageMatcher = (lines: Line[]) => boolean[]

function createMatcher({ pattern, literal, ignoreCase, words }: GrepdParams): PageMatcher {
  const cleanPattern = cleanUp(pattern)
  const flags = (ignoreCase ?? !/\p{Lu}/u.test(pattern)) ? 'iu' : 'u'

  if (words) {
    const wordRegexes = cleanPattern
      .split(' ')
      .filter(Boolean)
      .map((word) => new RegExp(escapeRegExp(word), flags))
    return (lines) => {
      const onPage = wordRegexes.every((word) => lines.some((line) => matchesLine(word, line)))
      return lines.map((line) => onPage && wordRegexes.some((word) => matchesLine(word, line)))
    }
  }

  let regex: RegExp
  try {
    regex = new RegExp(literal ? escapeRegExp(cleanPattern) : cleanPattern, flags)
  } catch (error) {
    throw new Error(`Invalid pattern: ${(error as Error).message}`)
  }
  return (lines) => lines.map((line) => matchesLine(regex, line))
}

// --- Finding and reading the PDFs ---

// The PDF itself, the PDFs in a directory (recursive, respecting .gitignore), or those matching a glob.
async function findPdfs(path: string, cwd: string): Promise<string[]> {
  const fullPath = expandHome(path.replace(/^@/, ''))
  const target = resolve(cwd, fullPath)
  const info = await stat(target).catch(() => undefined)
  if (info?.isFile()) {
    if (!target.toLowerCase().endsWith('.pdf')) {
      throw new Error(`${path} is not a PDF; use grep for other files.`)
    }
    return [target]
  }
  if (info) {
    return listPdfs(target, [])
  }

  // A glob. rg matches it relative to the folder it runs in, so it runs in the glob's fixed part:
  // ~/Notatki/**/Lecture*.pdf is **/Lecture*.pdf in ~/Notatki.
  const parts = fullPath.split('/')
  const firstGlobPart = parts.findIndex((part) => GLOB_CHARS.test(part))
  const fixedPart =
    parts.slice(0, firstGlobPart).join('/') || (fullPath.startsWith('/') ? '/' : '.')
  const folder = resolve(cwd, fixedPart)
  const folderInfo = await stat(folder).catch(() => undefined)
  if (firstGlobPart === -1 || !folderInfo?.isDirectory()) {
    throw new Error(`${path} does not exist.`)
  }
  return listPdfs(folder, ['--glob', parts.slice(firstGlobPart).join('/')])
}

async function listPdfs(folder: string, args: string[]): Promise<string[]> {
  // rg exits with 1 when it finds no files.
  const output = await run('rg', ['--files', ...args], { cwd: folder, successCodes: [0, 1] })
  return output
    .split('\n')
    .filter((file) => file.toLowerCase().endsWith('.pdf'))
    .map((file) => resolve(folder, file))
    .sort()
}

// One PDF's text, page by page, or why it could not be read.
interface PdfText {
  file: string
  pages?: string[]
  error?: string
}

// The PDFs' text: the Docling extraction for every cached page, the text layer (grepd.py) for the
// rest. Starts no Python (and waits for no setup) if every PDF has all of its pages cached.
async function readPdfs(
  files: string[],
  config: OutClassifyConfig | undefined,
  setupOptions: SetupOptions,
  signal: AbortSignal | undefined
): Promise<PdfText[]> {
  const texts = new Map<string, PdfText>()
  const partialCache = new Map<string, Map<number, string>>()
  // One after the other: each PDF is read whole to hash it.
  for (const file of files) {
    const cached = config && (await cachedPdfPages(file, config))
    if (!cached) {
      continue
    }
    if (cached.pageCount > 0 && cached.pages.size === cached.pageCount) {
      texts.set(file, {
        file,
        pages: Array.from({ length: cached.pageCount }, (_, i) => cached.pages.get(i + 1) ?? ''),
      })
    } else if (cached.pages.size > 0) {
      partialCache.set(file, cached.pages)
    }
  }

  const uncached = files.filter((file) => !texts.has(file))
  if (uncached.length > 0) {
    const python = await getPython(setupOptions, signal)
    const output = await run(python, [scriptPath, ...uncached], { signal })
    for (const line of output.split('\n').filter(Boolean)) {
      const text = JSON.parse(line) as PdfText
      const cachedPages = partialCache.get(text.file)
      if (cachedPages && text.pages) {
        for (const [pageNo, pageText] of cachedPages) {
          if (pageNo >= 1 && pageNo <= text.pages.length) {
            text.pages[pageNo - 1] = pageText
          }
        }
      }
      texts.set(text.file, text)
    }
  }
  return files.map((file) => texts.get(file) ?? { file, error: 'not read' })
}

// Cached Docling pages of a PDF as searchable text, or undefined if none are cached. Figures are
// dropped (a page with only figures has no text); a formula becomes its cached Typst transcription
// on one line, or else its text layer, so formulas can be found.
async function cachedPdfPages(
  file: string,
  config: OutClassifyConfig
): Promise<{ pageCount: number; pages: Map<number, string> } | undefined> {
  let cached: ReturnType<typeof loadDocumentText>
  try {
    cached = loadDocumentText(config.cacheDir, await documentCacheKey(file, config.pythonPath))
  } catch {
    return undefined
  }
  if (!cached) {
    return undefined
  }

  const formulas = cached.figures.filter((figure) => figure.kind === 'formula')
  const typst =
    config.formulaModel && formulas.length > 0
      ? await cachedTranscriptions(
          formulas,
          config.formulaModel,
          config.formulaThinkingLevel,
          cached.item
        )
      : new Map<string, string>()
  const textLayers = new Map(formulas.map((formula) => [formula.id, formula.textLayer ?? '']))
  const pages = new Map<number, string>()
  for (const [pageNo, markdown] of cached.pages) {
    const text = markdown
      .replace(FIGURE_LINK, (_link, kind: string, id: string) => {
        if (kind === 'Image') {
          return ''
        }
        const transcription = typst.get(id)
        return transcription
          ? `$ ${transcription.replace(/\s*\n\s*/g, ' ')} $`
          : (textLayers.get(id) ?? '')
      })
      .replace(/^\n+|\n+$/g, '')
    pages.set(pageNo, text)
  }
  return { pageCount: cached.pageCount, pages }
}

// --- Output, like rg's: the file once, then "page:line: hit", "page:line- context", "--" between
// groups, a blank line between files ---

function displayName(file: string, cwd: string): string {
  const name = relative(cwd, file)
  return name.startsWith('..') || isAbsolute(name) ? file : name
}

function formatPage(
  pageNumber: number,
  lines: Line[],
  hits: boolean[],
  context: number,
  limit: number
): { output: string[]; hitCount: number } {
  const hitIndices = hits.flatMap((hit, i) => (hit ? [i] : [])).slice(0, limit)
  const output: string[] = []
  let lastShown = -1
  for (const hit of hitIndices) {
    const from = Math.max(hit - context, lastShown + 1)
    const to = Math.min(hit + context, lines.length - 1)
    if (lastShown >= 0 && from > lastShown + 1) {
      output.push('--')
    }
    for (let i = from; i <= to; i++) {
      const text = truncateLine(lines[i].original.replace(HYPHENATION_MARKS, ''), MAX_LINE_CHARS)
      output.push(`${pageNumber}:${i + 1}${hits[i] ? ':' : '-'} ${text.text}`.trimEnd())
    }
    lastShown = to
  }
  return { output, hitCount: hitIndices.length }
}

// --- The tool ---

// doclingOptions: grepd uses the Python of the Docling setup; throws if that is off (see docling.ts).
export function registerGrepd(pi: ExtensionAPI, doclingOptions: () => SetupOptions): void {
  // For the cache (cacheDir, formulaModel); without it, every PDF's text layer is searched.
  let config: OutClassifyConfig | undefined
  pi.on('session_start', async () => {
    config = await loadConfig().catch(() => undefined)
  })

  pi.registerTool({
    name: 'grepd',
    label: 'grepd',
    description:
      'Search the text of PDFs like grep, page by page, without extracting them (PDFs read before are ' +
      'searched in their extraction). Output: each PDF ' +
      'once, then page:line: text (line within the page). Text and pattern are compared cleaned up: ' +
      'accents folded (für finds fur), apostrophes and quotes removed, dashes folded to -, ligatures ' +
      'expanded, whitespace collapsed, hyphenated words joined. ' +
      'Unreadable and mostly scanned PDFs are listed at the end.',
    promptSnippet: 'Search the text of PDFs, page by page',
    promptGuidelines: [
      'Use grepd to find which PDFs and pages mention something, then read the PDF for its content; grep only sees raw PDF syntax.',
    ],
    parameters,

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const setupOptions = doclingOptions()
      const matcher = createMatcher(params)
      const path = params.path ?? '.'
      const files = await findPdfs(path, ctx.cwd)
      if (files.length === 0) {
        return {
          content: [{ type: 'text', text: `No PDFs found in ${path}.` }],
          details: undefined,
        }
      }
      const pdfs = await readPdfs(files, config, setupOptions, signal)

      const limit = params.limit ?? DEFAULT_LIMIT
      // Per PDF with hits: its name, then its hit lines.
      const hitBlocks: string[] = []
      const unreadable: string[] = []
      const scanned: string[] = []
      let hitCount = 0
      for (const pdf of pdfs) {
        const name = displayName(pdf.file, ctx.cwd)
        const pages = pdf.pages ?? []
        const withoutText = pages.filter((page) => !cleanUp(page)).length
        if (!pdf.pages) {
          unreadable.push(`  ${name}: ${pdf.error}`)
        } else if (withoutText > pages.length / 2) {
          scanned.push(`  ${name}: ${withoutText} of ${pages.length} pages`)
        }
        const hits: string[] = []
        for (const [index, page] of pages.entries()) {
          if (hitCount >= limit) {
            break
          }
          const lines = pageLines(page)
          const result = formatPage(
            index + 1,
            lines,
            matcher(lines),
            params.context ?? 0,
            limit - hitCount
          )
          if (result.hitCount > 0) {
            hits.push(...(hits.length > 0 ? ['--'] : []), ...result.output)
            hitCount += result.hitCount
          }
        }
        if (hits.length > 0) {
          hitBlocks.push(`${name}\n${hits.join('\n')}`)
        }
      }

      const plural = files.length === 1 ? '1 PDF' : `${files.length} PDFs`
      const sections = [hitCount > 0 ? hitBlocks.join('\n\n') : `No matches in ${plural}.`]
      if (hitCount >= limit) {
        sections.push(
          `[Limit of ${limit} matching lines reached; use limit, or narrow the search.]`
        )
      }
      if (unreadable.length > 0) {
        sections.push(`Could not read:\n${unreadable.join('\n')}`)
      }
      if (scanned.length > 0) {
        sections.push(`Mostly without text (scanned; use read):\n${scanned.join('\n')}`)
      }
      const truncation = truncateHead(sections.join('\n\n'))
      const text = truncation.truncated
        ? `${truncation.content}\n\n[Output truncated; use limit, or narrow the search.]`
        : truncation.content
      return { content: [{ type: 'text', text }], details: undefined }
    },
  })
}
