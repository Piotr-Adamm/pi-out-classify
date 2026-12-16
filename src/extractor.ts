// Extracts PDFs with Docling (extractor.py) into Markdown plus figures, page by page, through the
// SQLite cache. Docling itself is installed by setup.ts.

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ImageContent } from '@earendil-works/pi-ai'
import { cacheKey, cleanUpCache, loadPages, storePages } from './cache.ts'
import type { CachedPages, CacheItem } from './cache.ts'
import { expandHome } from './config.ts'
import { run } from './runHelper.ts'
import { extractionSlotsDir, getDoclingVersion, getSetup } from './setup.ts'
import type { Setup, SetupOptions } from './setup.ts'
import { withExtractionSlot } from './slots.ts'

const scriptPath = fileURLToPath(new URL('./extractor.py', import.meta.url))
const PAGE_BREAK = '\n\n<!-- page break -->\n\n'

// Part of every document cache key: raise it when extractor.py's output (Markdown, figures, formula
// links, text layers) changes, so cached extractions are redone.
const DOCUMENT_CACHE_VERSION = 3

// Enable additional Docling formats when their extraction paths are implemented.
const documentExtensions = new Set(['.pdf'])

export interface Figure {
  id: string // Matches the ![Image](id) or ![Formula](id) reference in the Markdown.
  // "formula": a cropped formula (formula-<page>-<n>), transcribed to Typst math if configured.
  kind: 'figure' | 'formula'
  caption: string
  page: number | null
  image: ImageContent
  // Formulas only: the PDF's text layer, flattened (s2 for s^2). Sent to the classifier with the
  // formula's section, never to the agent.
  textLayer?: string
}

export interface ExtractedDocument {
  markdown: string
  figures: Figure[]
  pageCount: number
  startPage: number
  endPage: number
  // The document's cache item, for its formula transcriptions; none if it is not cached.
  cacheItem?: CacheItem
}

export interface ExtractorOptions extends SetupOptions {
  // Extractions are cached here (see cache.ts); without it, every read extracts again.
  cacheDir?: string
  // Cached documents unused for this many days are deleted; 0 keeps them forever.
  cacheMaxAgeDays?: number
  // 1-indexed first page to read (read's offset); default 1.
  offset?: number
  // Maximum number of pages to read (read's limit).
  limit?: number
  // Hard cap on pages per read (config.maxPdfPages); 0 or undefined means no limit.
  maxPages?: number
  // Docling runs at once across all pi processes (config.maxConcurrentExtractions); 0 or undefined
  // means no limit.
  maxConcurrentExtractions?: number
  // Esc: stops Docling (and the waiting for its setup or a slot); the extraction then throws
  // "Cancelled.".
  signal?: AbortSignal
}

// The file a read means, resolved like pi's read does: a leading @ is dropped, ~ is the home
// directory, relative paths start at the session's working directory.
export function resolveReadPath(path: string, cwd: string): string {
  return resolve(cwd, expandHome(path.startsWith('@') ? path.slice(1) : path))
}

export function supportsDocumentExtraction(path: string): boolean {
  return documentExtensions.has(extname(path).toLowerCase())
}

// The cache key of a PDF's extraction: its content, so moved or renamed files hit and edited ones
// miss, and what the extraction was made with. Also used by grepd to find cached extractions.
export async function documentCacheKey(
  path: string,
  pythonPath: string | undefined
): Promise<string> {
  return cacheKey(await readFile(resolve(path)), [
    `document-cache-${DOCUMENT_CACHE_VERSION}`,
    `docling-${await getDoclingVersion(pythonPath)}`,
  ])
}

function resolveRequestRange(
  offset: number | undefined,
  limit: number | undefined,
  maxPages: number | undefined
): { startPage: number; requestedEnd: number | undefined } {
  const startPage = offset ?? 1
  if (!Number.isSafeInteger(startPage) || startPage < 1) {
    throw new Error('Page offset must be a positive integer.')
  }
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new Error('Page limit must be a positive integer.')
  }
  const cap = maxPages !== undefined && maxPages > 0 ? maxPages : undefined
  const effectiveLimit =
    limit !== undefined && cap !== undefined ? Math.min(limit, cap) : (limit ?? cap)
  return {
    startPage,
    requestedEnd: effectiveLimit !== undefined ? startPage + effectiveLimit - 1 : undefined,
  }
}

// Formats a sorted list of missing 1-indexed page numbers into compact ranges: [1, 2, 4] -> "1-2,4".
function formatPageRanges(pages: number[]): string {
  const ranges: string[] = []
  let start = pages[0]
  let end = pages[0]
  for (let i = 1; i < pages.length; i++) {
    const page = pages[i]
    if (page === end + 1) {
      end = page
    } else {
      ranges.push(start === end ? `${start}` : `${start}-${end}`)
      start = end = page
    }
  }
  ranges.push(start === end ? `${start}` : `${start}-${end}`)
  return ranges.join(',')
}

function pagesSpecForRange(
  startPage: number,
  requestedEnd: number | undefined
): string | undefined {
  if (requestedEnd !== undefined) {
    return `${startPage}-${requestedEnd}`
  }
  return startPage > 1 ? `${startPage}-` : undefined
}

function assembleDocument(
  pageCount: number,
  startPage: number,
  endPage: number,
  pages: Map<number, string>,
  figures: Figure[],
  cacheItem?: CacheItem
): ExtractedDocument {
  const markdown = Array.from(
    { length: Math.max(0, endPage - startPage + 1) },
    (_, i) => pages.get(startPage + i) ?? ''
  ).join(PAGE_BREAK)

  const byPage = new Map<number | null, Figure[]>()
  for (const figure of figures) {
    if (figure.page !== null && (figure.page < startPage || figure.page > endPage)) {
      continue
    }
    const list = byPage.get(figure.page)
    if (list) {
      list.push(figure)
    } else {
      byPage.set(figure.page, [figure])
    }
  }
  const orderedFigures: Figure[] = []
  for (let page = startPage; page <= endPage; page++) {
    const pageFigures = byPage.get(page)
    if (pageFigures) {
      orderedFigures.push(...pageFigures)
    }
  }
  const unpaged = byPage.get(null)
  if (unpaged) {
    orderedFigures.push(...unpaged)
  }

  return {
    markdown,
    figures: orderedFigures,
    pageCount,
    startPage,
    endPage,
    ...(cacheItem ? { cacheItem } : {}),
  }
}

function checkPageRange(startPage: number, pageCount: number): void {
  if (startPage > pageCount) {
    throw new Error(`Page offset ${startPage} is beyond the end of the PDF (${pageCount} pages).`)
  }
}

// Where the document's cache entry is: the cache directory and the key, if both are known.
interface CacheEntry {
  cacheDir: string
  key: string
}

// What the cache has of the requested range: all of it (document), some pages (cached, with the
// missing pages in pagesSpec), or nothing.
type CacheLookup =
  | { document: ExtractedDocument }
  | { cached: CachedPages; endPage: number; pagesSpec: string }
  | { cached?: undefined; pagesSpec: string | undefined }

function lookUpCache(
  entry: CacheEntry | undefined,
  startPage: number,
  requestedEnd: number | undefined
): CacheLookup {
  const cached = entry && loadPages(entry.cacheDir, entry.key, startPage, requestedEnd)
  if (!cached) {
    return { pagesSpec: pagesSpecForRange(startPage, requestedEnd) }
  }
  if (cached.pageCount === 0) {
    return {
      document: {
        markdown: '',
        figures: [],
        pageCount: 0,
        startPage: 1,
        endPage: 0,
        cacheItem: cached.item,
      },
    }
  }
  checkPageRange(startPage, cached.pageCount)
  const endPage =
    requestedEnd !== undefined ? Math.min(requestedEnd, cached.pageCount) : cached.pageCount
  const missing: number[] = []
  for (let page = startPage; page <= endPage; page++) {
    if (!cached.pages.has(page)) {
      missing.push(page)
    }
  }
  if (missing.length === 0) {
    return {
      document: assembleDocument(
        cached.pageCount,
        startPage,
        endPage,
        cached.pages,
        cached.figures,
        cached.item
      ),
    }
  }
  return { cached, endPage, pagesSpec: formatPageRanges(missing) }
}

// Extracts the requested page range from the cache where present, running Docling only for missing
// pages and storing them in one transaction. Docling runs in one of maxConcurrentExtractions slots
// shared by all pi processes (see slots.ts).
export async function extractDocument(
  path: string,
  options: ExtractorOptions = {}
): Promise<ExtractedDocument> {
  const { startPage, requestedEnd } = resolveRequestRange(
    options.offset,
    options.limit,
    options.maxPages
  )
  const { cacheDir } = options

  // Unreadable file or failing pythonPath: extraction reports the error.
  let entry: CacheEntry | undefined
  if (cacheDir !== undefined) {
    try {
      entry = { cacheDir, key: await documentCacheKey(path, options.pythonPath) }
    } catch {}
  }

  try {
    const lookup = lookUpCache(entry, startPage, requestedEnd)
    if ('document' in lookup) {
      return lookup.document
    }
    const setup = await getSetup(options, options.signal)
    return await withExtractionSlot(
      extractionSlotsDir(),
      options.maxConcurrentExtractions ?? 0,
      options.signal,
      async () => {
        // Another pi process may have extracted these pages while this one waited for a slot.
        const current = lookUpCache(entry, startPage, requestedEnd)
        if ('document' in current) {
          return current.document
        }
        const extracted = await extractWithDocling(path, setup, current.pagesSpec, options.signal)
        return storeExtraction(entry, current, extracted, startPage, requestedEnd)
      }
    )
  } finally {
    if (cacheDir !== undefined) {
      cleanUpCache(cacheDir, options.cacheMaxAgeDays ?? 0)
    }
  }
}

// Stores Docling's pages in the cache (if there is one) and returns the requested range, merged with
// the pages the cache already had.
function storeExtraction(
  entry: CacheEntry | undefined,
  lookup: Exclude<CacheLookup, { document: ExtractedDocument }>,
  extracted: DoclingExtraction,
  startPage: number,
  requestedEnd: number | undefined
): ExtractedDocument {
  const store = () =>
    entry &&
    storePages(entry.cacheDir, entry.key, extracted.pageCount, extracted.pages, extracted.figures)

  if (lookup.cached) {
    const { cached, endPage } = lookup
    return assembleDocument(
      extracted.pageCount,
      startPage,
      endPage,
      new Map([...cached.pages, ...extracted.pages]),
      [...cached.figures, ...extracted.figures],
      store() ?? cached.item
    )
  }

  if (extracted.pageCount === 0) {
    return { markdown: '', figures: [], pageCount: 0, startPage: 1, endPage: 0 }
  }
  checkPageRange(startPage, extracted.pageCount)
  const endPage =
    requestedEnd !== undefined ? Math.min(requestedEnd, extracted.pageCount) : extracted.pageCount
  return assembleDocument(
    extracted.pageCount,
    startPage,
    endPage,
    extracted.pages,
    extracted.figures,
    store()
  )
}

interface DoclingExtraction {
  pageCount: number
  pages: Map<number, string>
  figures: Figure[]
}

async function extractWithDocling(
  path: string,
  { python, modelsDir }: Setup,
  pagesSpec: string | undefined,
  signal: AbortSignal | undefined
): Promise<DoclingExtraction> {
  const imageDir = await mkdtemp(join(tmpdir(), 'out-classify-'))
  try {
    const args = [scriptPath, resolve(path), imageDir, modelsDir]
    if (pagesSpec !== undefined) {
      args.push('--pages', pagesSpec)
    }
    const output = await run(python, args, { signal })
    const { pageCount, pages, figures } = JSON.parse(output) as {
      pageCount: number
      pages: Record<string, string>
      figures: {
        id: string
        kind: Figure['kind']
        path: string
        caption: string
        page: number | null
        textLayer?: string
      }[]
    }

    const pageMap = new Map<number, string>()
    for (const [pageNumber, markdown] of Object.entries(pages)) {
      pageMap.set(Number(pageNumber), markdown)
    }

    // Load the images into memory so the directory can be removed right away.
    return {
      pageCount,
      pages: pageMap,
      figures: await Promise.all(
        figures.map(async ({ path, ...figure }) => ({
          ...figure,
          image: {
            type: 'image' as const,
            data: (await readFile(path)).toString('base64'),
            mimeType: 'image/png',
          },
        }))
      ),
    }
  } finally {
    await rm(imageDir, { recursive: true, force: true })
  }
}
