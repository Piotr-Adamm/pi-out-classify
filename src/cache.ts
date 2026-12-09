/**
 * @module
 * The document cache: one SQLite database (`cache.sqlite`) in `cacheDir`, keyed by a hash of the
 * PDF's content and extraction version, holding extracted pages, their figures, and formula
 * transcriptions per model.
 *
 * WAL mode and a busy timeout let parallel pi sessions read and write concurrently; each page
 * extraction and each transcription update runs in a single transaction.
 */

import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Figure } from './extractor.ts'

const DB_FILE = 'cache.sqlite'
const SCHEMA_VERSION = 1
const BUSY_TIMEOUT_MS = 5000
const DAY_MS = 24 * 60 * 60 * 1000
// Legacy folder-cache names, removed once when cache.sqlite is created.
const LEGACY_ITEM_NAME = /^[0-9a-f]{64}$/
const LEGACY_TEMP_NAME = /^[0-9a-f]{64}\.tmp-[0-9a-f]+$/
const FIGURE_ID = /^(fig|formula)-\d+-\d+$/

// A figure without its image blob, for grepd.
export type StoredFigure = Omit<Figure, 'image'>

export interface StoredTranscription {
  thinkingLevel: string
  typst: string
}

export interface CacheItem {
  // Stored transcriptions for this document, model and formula cache version.
  readTranscriptions: (model: string, version: number) => Map<string, StoredTranscription>
  // Upserts transcriptions in one transaction; keeps an existing entry of the same version when
  // shouldReplace(current, next) is false (e.g. stored at a higher thinking level).
  writeTranscriptions: (
    model: string,
    version: number,
    entries: Map<string, StoredTranscription>,
    shouldReplace: (current: StoredTranscription, next: StoredTranscription) => boolean
  ) => void
}

export interface CachedPages {
  pageCount: number
  pages: Map<number, string>
  figures: Figure[]
  item: CacheItem
}

export interface CachedDocumentText {
  pageCount: number
  pages: Map<number, string>
  figures: StoredFigure[]
  item: CacheItem
}

// SHA-256 of the parts (versions the content was made with) and the content.
export function cacheKey(content: Uint8Array, parts: string[]): string {
  const hash = createHash('sha256')
  for (const part of parts) {
    hash.update(`${part}\0`)
  }
  return hash.update(content).digest('hex')
}

function databasePath(cacheDir: string): string {
  return join(cacheDir, DB_FILE)
}

function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
  return typeof row?.user_version === 'number' ? row.user_version : 0
}

function runTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    throw error
  }
}

// Deletes legacy folder-cache directories (<64-hex> and <64-hex>.tmp-*) without touching other files.
function removeLegacyFolders(cacheDir: string): void {
  let names: string[]
  try {
    names = readdirSync(cacheDir)
  } catch {
    return
  }
  for (const name of names) {
    if (!LEGACY_ITEM_NAME.test(name) && !LEGACY_TEMP_NAME.test(name)) {
      continue
    }
    const path = join(cacheDir, name)
    try {
      if (statSync(path).isDirectory()) {
        rmSync(path, { recursive: true, force: true })
      }
    } catch {}
  }
}

// Opens an existing cache database for reads (never creates one); undefined if missing or wrong schema.
function openExistingDatabase(cacheDir: string): DatabaseSync | undefined {
  const path = databasePath(cacheDir)
  if (!existsSync(path)) {
    return undefined
  }
  const db = new DatabaseSync(path)
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA foreign_keys = ON;`)
    if (readUserVersion(db) !== SCHEMA_VERSION) {
      db.close()
      return undefined
    }
    return db
  } catch {
    db.close()
    return undefined
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function isBusyError(error: unknown): boolean {
  const err = error as { errcode?: number; message?: string } | undefined
  return err?.errcode === 5 || (err?.message?.includes('database is locked') ?? false)
}

// Switching a brand-new database to WAL takes an exclusive lock and can return SQLITE_BUSY
// immediately if two sessions create cache.sqlite at the exact same moment.
function enableWal(db: DatabaseSync): void {
  const deadline = Date.now() + BUSY_TIMEOUT_MS
  for (;;) {
    try {
      const row = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined
      if (row?.journal_mode?.toLowerCase() === 'wal') {
        return
      }
      db.exec('PRAGMA journal_mode = WAL;')
      return
    } catch (error) {
      if (!isBusyError(error) || Date.now() >= deadline) {
        throw error
      }
      sleepSync(25)
    }
  }
}

// Opens the cache database for writes, creating it and its schema if needed.
function openWritableDatabase(cacheDir: string): DatabaseSync {
  const path = databasePath(cacheDir)
  const creating = !existsSync(path)
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path)
  try {
    if (creating) {
      try {
        chmodSync(path, 0o600)
      } catch {}
    }
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA foreign_keys = ON;`)
    if (readUserVersion(db) !== SCHEMA_VERSION) {
      enableWal(db)
      runTransaction(db, () => {
        // Re-check inside the write lock in case another session initialized it first.
        if (readUserVersion(db) === SCHEMA_VERSION) {
          return
        }
        db.exec(`
          DROP TABLE IF EXISTS transcriptions;
          DROP TABLE IF EXISTS figures;
          DROP TABLE IF EXISTS pages;
          DROP TABLE IF EXISTS documents;

          CREATE TABLE documents (
            key TEXT PRIMARY KEY,
            page_count INTEGER NOT NULL,
            last_used INTEGER NOT NULL
          );

          CREATE TABLE pages (
            document_key TEXT NOT NULL REFERENCES documents(key) ON DELETE CASCADE,
            page INTEGER NOT NULL,
            markdown TEXT NOT NULL,
            PRIMARY KEY (document_key, page)
          );

          CREATE TABLE figures (
            document_key TEXT NOT NULL REFERENCES documents(key) ON DELETE CASCADE,
            id TEXT NOT NULL,
            page INTEGER,
            position INTEGER NOT NULL,
            kind TEXT NOT NULL,
            caption TEXT NOT NULL,
            text_layer TEXT,
            image BLOB NOT NULL,
            PRIMARY KEY (document_key, id)
          );

          CREATE INDEX figures_by_page ON figures (document_key, page, position);

          CREATE TABLE transcriptions (
            document_key TEXT NOT NULL REFERENCES documents(key) ON DELETE CASCADE,
            formula_id TEXT NOT NULL,
            model TEXT NOT NULL,
            version INTEGER NOT NULL,
            thinking_level TEXT NOT NULL,
            typst TEXT NOT NULL,
            PRIMARY KEY (document_key, formula_id, model)
          );

          PRAGMA user_version = ${SCHEMA_VERSION};
        `)
      })
    }
    if (creating) {
      removeLegacyFolders(cacheDir)
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

interface DocumentRow {
  page_count: number
}

interface PageRow {
  page: number
  markdown: string
}

interface StoredFigureRow {
  id: string
  page: number | null
  kind: string
  caption: string
  text_layer: string | null
}

interface FigureRow extends StoredFigureRow {
  image: Uint8Array
}

interface TranscriptionRow {
  formula_id: string
  thinking_level: string
  typst: string
}

function toStoredFigure(row: StoredFigureRow): StoredFigure | undefined {
  if (!FIGURE_ID.test(row.id) || (row.kind !== 'figure' && row.kind !== 'formula')) {
    return undefined
  }
  return {
    id: row.id,
    kind: row.kind,
    caption: row.caption,
    page: row.page,
    ...(row.text_layer === null ? {} : { textLayer: row.text_layer }),
  }
}

// Loads any cached pages in [startPage, endPage] (inclusive) and their figures, plus the document's
// page count. Undefined if the document is not in the cache yet.
export function loadPages(
  cacheDir: string,
  key: string,
  startPage: number,
  endPage?: number
): CachedPages | undefined {
  let db: DatabaseSync | undefined
  try {
    db = openExistingDatabase(cacheDir)
    if (!db) {
      return undefined
    }
    const doc = db.prepare('SELECT page_count FROM documents WHERE key = ?').get(key) as
      | DocumentRow
      | undefined
    if (!doc) {
      return undefined
    }
    const lastPage = endPage === undefined ? doc.page_count : Math.min(endPage, doc.page_count)
    const pages = new Map<number, string>()
    const figures: Figure[] = []

    if (startPage <= lastPage) {
      const pageRows = db
        .prepare(
          'SELECT page, markdown FROM pages WHERE document_key = ? AND page BETWEEN ? AND ? ORDER BY page'
        )
        .all(key, startPage, lastPage) as unknown as PageRow[]
      for (const row of pageRows) {
        pages.set(row.page, row.markdown)
      }

      const figureRows = db
        .prepare(
          'SELECT id, page, kind, caption, text_layer, image FROM figures ' +
            'WHERE document_key = ? AND page BETWEEN ? AND ? ORDER BY page, position'
        )
        .all(key, startPage, lastPage) as unknown as FigureRow[]
      for (const row of figureRows) {
        const stored = toStoredFigure(row)
        if (!stored) {
          continue
        }
        figures.push({
          ...stored,
          image: {
            type: 'image',
            data: Buffer.from(row.image).toString('base64'),
            mimeType: 'image/png',
          },
        })
      }
    }

    if (pages.size > 0) {
      try {
        db.prepare('UPDATE documents SET last_used = ? WHERE key = ?').run(Date.now(), key)
      } catch {}
    }

    return { pageCount: doc.page_count, pages, figures, item: createCacheItem(cacheDir, key) }
  } catch {
    return undefined
  } finally {
    db?.close()
  }
}

// Loads all cached pages and figure metadata (without images) for grepd; never writes to disk.
export function loadDocumentText(cacheDir: string, key: string): CachedDocumentText | undefined {
  let db: DatabaseSync | undefined
  try {
    db = openExistingDatabase(cacheDir)
    if (!db) {
      return undefined
    }
    const doc = db.prepare('SELECT page_count FROM documents WHERE key = ?').get(key) as
      | DocumentRow
      | undefined
    if (!doc) {
      return undefined
    }
    const pageRows = db
      .prepare('SELECT page, markdown FROM pages WHERE document_key = ? ORDER BY page')
      .all(key) as unknown as PageRow[]
    if (pageRows.length === 0) {
      return undefined
    }
    const pages = new Map<number, string>()
    for (const row of pageRows) {
      pages.set(row.page, row.markdown)
    }

    const figureRows = db
      .prepare(
        'SELECT id, page, kind, caption, text_layer FROM figures WHERE document_key = ? ORDER BY page, position'
      )
      .all(key) as unknown as StoredFigureRow[]
    const figures: StoredFigure[] = []
    for (const row of figureRows) {
      const stored = toStoredFigure(row)
      if (stored) {
        figures.push(stored)
      }
    }
    return { pageCount: doc.page_count, pages, figures, item: createCacheItem(cacheDir, key) }
  } catch {
    return undefined
  } finally {
    db?.close()
  }
}

// Stores extracted pages and their figures in one transaction. Returns the document's cache item, or
// undefined if the cache could not be written (a failing cache only costs speed).
export function storePages(
  cacheDir: string,
  key: string,
  pageCount: number,
  pages: Map<number, string>,
  figures: Figure[]
): CacheItem | undefined {
  let db: DatabaseSync | undefined
  try {
    db = openWritableDatabase(cacheDir)
    const now = Date.now()
    const upsertDoc = db.prepare(
      'INSERT INTO documents (key, page_count, last_used) VALUES (?, ?, ?) ' +
        'ON CONFLICT(key) DO UPDATE SET page_count = excluded.page_count, last_used = excluded.last_used'
    )
    const upsertPage = db.prepare(
      'INSERT INTO pages (document_key, page, markdown) VALUES (?, ?, ?) ' +
        'ON CONFLICT(document_key, page) DO UPDATE SET markdown = excluded.markdown'
    )
    const deletePageFigures = db.prepare('DELETE FROM figures WHERE document_key = ? AND page = ?')
    const upsertFigure = db.prepare(
      'INSERT INTO figures (document_key, id, page, position, kind, caption, text_layer, image) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(document_key, id) DO UPDATE SET ' +
        'page = excluded.page, position = excluded.position, kind = excluded.kind, ' +
        'caption = excluded.caption, text_layer = excluded.text_layer, image = excluded.image'
    )

    runTransaction(db, () => {
      upsertDoc.run(key, pageCount, now)
      for (const [page, markdown] of pages) {
        upsertPage.run(key, page, markdown)
        deletePageFigures.run(key, page)
      }
      const positionByPage = new Map<number | null, number>()
      for (const figure of figures) {
        if (!FIGURE_ID.test(figure.id)) {
          continue
        }
        const position = positionByPage.get(figure.page) ?? 0
        positionByPage.set(figure.page, position + 1)
        upsertFigure.run(
          key,
          figure.id,
          figure.page,
          position,
          figure.kind,
          figure.caption,
          figure.textLayer ?? null,
          Buffer.from(figure.image.data, 'base64')
        )
      }
    })
    return createCacheItem(cacheDir, key)
  } catch {
    return undefined
  } finally {
    db?.close()
  }
}

const cleanedUpDirs = new Set<string>()

// Once per process and cacheDir: deletes documents unused for maxAgeDays (0 keeps them forever).
// ON DELETE CASCADE removes their pages, figures and transcriptions.
export function cleanUpCache(cacheDir: string, maxAgeDays: number): void {
  if (cleanedUpDirs.has(cacheDir)) {
    return
  }
  cleanedUpDirs.add(cacheDir)
  if (maxAgeDays <= 0) {
    return
  }
  let db: DatabaseSync | undefined
  try {
    db = openExistingDatabase(cacheDir)
    if (!db) {
      return
    }
    db.prepare('DELETE FROM documents WHERE last_used < ?').run(Date.now() - maxAgeDays * DAY_MS)
  } catch {
    // Cleanup is best-effort.
  } finally {
    db?.close()
  }
}

function createCacheItem(cacheDir: string, key: string): CacheItem {
  return {
    readTranscriptions: (model, version) => {
      const result = new Map<string, StoredTranscription>()
      let db: DatabaseSync | undefined
      try {
        db = openExistingDatabase(cacheDir)
        if (!db) {
          return result
        }
        const rows = db
          .prepare(
            'SELECT formula_id, thinking_level, typst FROM transcriptions ' +
              'WHERE document_key = ? AND model = ? AND version = ?'
          )
          .all(key, model, version) as unknown as TranscriptionRow[]
        for (const row of rows) {
          result.set(row.formula_id, { thinkingLevel: row.thinking_level, typst: row.typst })
        }
      } catch {
        // Unreadable cache → miss.
      } finally {
        db?.close()
      }
      return result
    },

    writeTranscriptions: (model, version, entries, shouldReplace) => {
      if (entries.size === 0) {
        return
      }
      let db: DatabaseSync | undefined
      try {
        db = openWritableDatabase(cacheDir)
        const docExists = db.prepare('SELECT 1 FROM documents WHERE key = ?')
        const selectExisting = db.prepare(
          'SELECT version, thinking_level, typst FROM transcriptions ' +
            'WHERE document_key = ? AND formula_id = ? AND model = ?'
        )
        const upsert = db.prepare(
          'INSERT INTO transcriptions (document_key, formula_id, model, version, thinking_level, typst) ' +
            'VALUES (?, ?, ?, ?, ?, ?) ' +
            'ON CONFLICT(document_key, formula_id, model) DO UPDATE SET ' +
            'version = excluded.version, thinking_level = excluded.thinking_level, typst = excluded.typst'
        )
        const touchDoc = db.prepare('UPDATE documents SET last_used = ? WHERE key = ?')

        runTransaction(db, () => {
          if (!docExists.get(key)) {
            return
          }
          for (const [formulaId, next] of entries) {
            const existing = selectExisting.get(key, formulaId, model) as
              | { version: number; thinking_level: string; typst: string }
              | undefined
            if (
              !existing ||
              existing.version !== version ||
              shouldReplace({ thinkingLevel: existing.thinking_level, typst: existing.typst }, next)
            ) {
              upsert.run(key, formulaId, model, version, next.thinkingLevel, next.typst)
            }
          }
          touchDoc.run(Date.now(), key)
        })
      } finally {
        db?.close()
      }
    },
  }
}
