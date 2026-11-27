// Extracts PDFs with Docling (extractor.py) into Markdown plus figures, through the cache. Docling
// itself is installed by setup.ts.

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ImageContent } from '@earendil-works/pi-ai'
import { cacheKey, cleanUpCache, loadDocument, storeDocument } from './cache.ts'
import type { CacheItem } from './cache.ts'
import { expandHome } from './config.ts'
import { run } from './runHelper.ts'
import { getDoclingVersion, getSetup } from './setup.ts'
import type { SetupOptions } from './setup.ts'

const scriptPath = fileURLToPath(new URL('./extractor.py', import.meta.url))

// Part of every document cache key: raise it when extractor.py's output (Markdown, figures, formula
// links, text layers) changes, so cached extractions are redone.
const DOCUMENT_CACHE_VERSION = 2

// Enable additional Docling formats when their extraction paths are implemented.
const documentExtensions = new Set(['.pdf'])

export interface Figure {
  id: string // Matches the ![Image](id) or ![Formula](id) reference in the Markdown.
  // "formula": a cropped formula (formula-<n>), transcribed to Typst math if a formula model is configured.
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
  // The document's cache item, for its formula transcriptions; none if it is not cached.
  cacheItem?: CacheItem
}

export interface ExtractorOptions extends SetupOptions {
  // Extractions are cached here (see cache.ts); without it, every read extracts again.
  cacheDir?: string
  // Cache items not modified for this many days are deleted; 0 keeps them forever.
  cacheMaxAgeDays?: number
  // Esc: stops Docling (and the waiting for its setup); the extraction then throws "Cancelled.".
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

// The document from the cache if it has it, otherwise extracted with Docling and stored in the cache.
// Without cacheDir, or if the cache fails, it is just extracted.
export async function extractDocument(
  path: string,
  options: ExtractorOptions = {}
): Promise<ExtractedDocument> {
  const { cacheDir } = options
  if (cacheDir === undefined) {
    return extractWithDocling(path, options)
  }

  // Unreadable file or failing pythonPath: extraction reports the error.
  let key: string | undefined
  try {
    key = await documentCacheKey(path, options.pythonPath)
  } catch {}

  try {
    const cached = key === undefined ? undefined : await loadDocument(cacheDir, key)
    if (cached) {
      return { ...cached.document, cacheItem: cached.item }
    }
    const document = await extractWithDocling(path, options)
    const cacheItem = key === undefined ? undefined : await storeDocument(cacheDir, key, document)
    return cacheItem ? { ...document, cacheItem } : document
  } finally {
    // In the background: the read does not wait for it.
    void cleanUpCache(cacheDir, options.cacheMaxAgeDays ?? 0).catch(() => {})
  }
}

async function extractWithDocling(
  path: string,
  options: ExtractorOptions
): Promise<ExtractedDocument> {
  const { python, modelsDir } = await getSetup(options, options.signal)

  const imageDir = await mkdtemp(join(tmpdir(), 'out-classify-'))
  try {
    const output = await run(python, [scriptPath, resolve(path), imageDir, modelsDir], {
      signal: options.signal,
    })
    const { markdown, figures } = JSON.parse(output) as {
      markdown: string
      figures: {
        id: string
        kind: Figure['kind']
        path: string
        caption: string
        page: number | null
        textLayer?: string
      }[]
    }

    // Load the images into memory so the directory can be removed right away.
    return {
      markdown,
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
