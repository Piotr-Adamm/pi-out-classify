/**
 * @module
 * Tests maxConcurrentExtractions (src/slots.ts through extractDocument) without Docling: a fake
 * Python (pythonPath) stands in for extractor.py, logs when each run starts and ends, and returns
 * one Markdown line per requested page. Everything lives in a temporary agent directory.
 *
 * Usage: npm run extraction-slots.test
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { extractDocument } from '../src/extractor.ts'
import type { ExtractorOptions } from '../src/extractor.ts'

const FAKE_VERSION = 'fake-docling'
const PAGE_COUNT = 3
// How long a fake extraction runs; long enough for the overlaps to be clear.
const RUN_MS = 600

// Answers setup.py's version query and plays extractor.py: <script> <pdf> <imageDir> <modelsDir>
// [--pages spec]. Appends "start|end <pdf> <ms>" lines to $FAKE_LOG.
const fakePython = `#!/usr/bin/env node
const { appendFileSync } = require('node:fs')
const [script, pdf, , , flag, spec] = process.argv.slice(2)
if (script.endsWith('setup.py')) {
  console.log('${FAKE_VERSION}')
  process.exit(0)
}
const log = (event) => appendFileSync(process.env.FAKE_LOG, event + ' ' + pdf + ' ' + Date.now() + '\\n')
log('start')
const pages = {}
for (const part of (flag === '--pages' ? spec : '1-').split(',')) {
  const [from, to] = part.split('-')
  const end = to === undefined ? Number(from) : to === '' ? ${PAGE_COUNT} : Number(to)
  for (let page = Number(from); page <= Math.min(end, ${PAGE_COUNT}); page++) {
    pages[page] = 'page ' + page + ' of ' + pdf
  }
}
setTimeout(() => {
  log('end')
  console.log(JSON.stringify({ pageCount: ${PAGE_COUNT}, pages, figures: [] }))
}, ${RUN_MS})
`

let root: string
let logPath: string
let slotsDir: string
let python: string

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'out-classify-slots-'))
  const agentDir = join(root, 'agent')
  process.env.PI_CODING_AGENT_DIR = agentDir
  const modelsDir = join(agentDir, 'out-classify', 'models')
  await mkdir(modelsDir, { recursive: true })
  await writeFile(join(modelsDir, '.installed'), FAKE_VERSION)
  slotsDir = join(agentDir, 'out-classify', 'extraction-slots')
  python = join(root, 'python')
  await writeFile(python, fakePython)
  await chmod(python, 0o755)
  logPath = join(root, 'runs.log')
  process.env.FAKE_LOG = logPath
})

after(async () => {
  await rm(root, { recursive: true, force: true })
})

interface Run {
  pdf: string
  start: number
  end: number
}

// The fake extractions since the last call, in order of their start; clears the log.
async function takeRuns(): Promise<Run[]> {
  const text = await readFile(logPath, 'utf8').catch(() => '')
  await rm(logPath, { force: true })
  const runs: Run[] = []
  for (const line of text.split('\n').filter(Boolean)) {
    const [event, pdf, time] = line.split(' ')
    if (event === 'start') {
      runs.push({ pdf, start: Number(time), end: Number.POSITIVE_INFINITY })
    } else {
      runs.find((run) => run.pdf === pdf && run.end === Number.POSITIVE_INFINITY)!.end =
        Number(time)
    }
  }
  return runs.sort((a, b) => a.start - b.start)
}

// A new PDF (any bytes: the fake reads nothing).
async function newPdf(name: string): Promise<string> {
  const path = join(root, `${name}.pdf`)
  await writeFile(path, `%PDF ${name} ${Math.random()}`)
  return path
}

async function options(max: number, signal?: AbortSignal): Promise<ExtractorOptions> {
  return {
    pythonPath: python,
    cacheDir: await mkdtemp(join(root, 'cache-')),
    maxConcurrentExtractions: max,
    ...(signal ? { signal } : {}),
  }
}

async function slotFiles(): Promise<string[]> {
  return readdir(slotsDir).catch(() => [])
}

test('cap 1: two reads of the same PDF run Docling once and share the cache', async () => {
  const pdf = await newPdf('same')
  const shared = await options(1)
  const [first, second] = await Promise.all([
    extractDocument(pdf, shared),
    extractDocument(pdf, shared),
  ])
  assert.equal((await takeRuns()).length, 1)
  assert.equal(second.markdown, first.markdown)
  assert.match(first.markdown, /page 3 of/)
  assert.deepEqual(await slotFiles(), [])
})

test('cap 1: two different PDFs run one after the other', async () => {
  const shared = await options(1)
  const pdfs = [await newPdf('a'), await newPdf('b')]
  await Promise.all(pdfs.map((pdf) => extractDocument(pdf, shared)))
  const [a, b] = await takeRuns()
  assert.ok(b.start >= a.end, `second run started ${a.end - b.start} ms before the first ended`)
})

test('cap 2: two different PDFs run in parallel', async () => {
  const shared = await options(2)
  const pdfs = [await newPdf('c'), await newPdf('d')]
  await Promise.all(pdfs.map((pdf) => extractDocument(pdf, shared)))
  const [c, d] = await takeRuns()
  assert.ok(d.start < c.end, 'second run waited for the first')
  assert.deepEqual(await slotFiles(), [])
})

test('a slot held by a dead process is reclaimed', async () => {
  const dead = spawnSync(process.execPath, ['-e', '']).pid
  assert.ok(dead)
  await mkdir(slotsDir, { recursive: true })
  await writeFile(join(slotsDir, 'slot-0'), JSON.stringify({ pid: dead, token: 'crashed' }))
  const started = Date.now()
  const document = await extractDocument(await newPdf('stale'), await options(1))
  assert.match(document.markdown, /page 1 of/)
  assert.ok(Date.now() - started < RUN_MS + 400, 'reclaim should not wait a full poll interval')
  assert.deepEqual(await slotFiles(), [])
  await takeRuns()
})

test('a slot with an invalid pid (<= 0) is reclaimed immediately', async () => {
  await mkdir(slotsDir, { recursive: true })
  await writeFile(join(slotsDir, 'slot-0'), JSON.stringify({ pid: 0, token: 'bogus' }))
  const started = Date.now()
  const document = await extractDocument(await newPdf('bad-pid'), await options(1))
  assert.match(document.markdown, /page 1 of/)
  assert.ok(Date.now() - started < RUN_MS + 400, 'invalid pid slot was not reclaimed right away')
  assert.deepEqual(await slotFiles(), [])
  await takeRuns()
})

test('a stale .reclaim.lock from a dead process does not block reclaiming a dead slot', async () => {
  const dead = spawnSync(process.execPath, ['-e', '']).pid
  assert.ok(dead)
  await mkdir(slotsDir, { recursive: true })
  await writeFile(join(slotsDir, 'slot-0'), JSON.stringify({ pid: dead, token: 'crashed-slot' }))
  await writeFile(
    join(slotsDir, '.reclaim.lock'),
    JSON.stringify({ pid: dead, token: 'crashed-reclaim' })
  )
  const started = Date.now()
  const document = await extractDocument(await newPdf('stale-reclaim'), await options(1))
  assert.match(document.markdown, /page 1 of/)
  assert.ok(Date.now() - started < RUN_MS + 400, 'stale reclaim lock delayed slot recovery')
  assert.deepEqual(await slotFiles(), [])
  await takeRuns()
})

test('leftover temp and stale files older than a minute are swept, recent ones stay', async () => {
  await mkdir(slotsDir, { recursive: true })
  const oldTmp = join(slotsDir, 'slot-0.tmp-deadbeef01')
  const oldStale = join(slotsDir, '.reclaim.lock.stale-deadbeef02')
  const freshTmp = join(slotsDir, 'slot-0.tmp-abcdef03')
  await Promise.all([
    writeFile(oldTmp, '{}'),
    writeFile(oldStale, '{}'),
    writeFile(freshTmp, '{}'),
  ])
  const twoMinutesAgo = new Date(Date.now() - 120_000)
  await Promise.all([
    utimes(oldTmp, twoMinutesAgo, twoMinutesAgo),
    utimes(oldStale, twoMinutesAgo, twoMinutesAgo),
  ])

  await extractDocument(await newPdf('temp-sweep'), await options(1))
  assert.deepEqual(await slotFiles(), ['slot-0.tmp-abcdef03'])
  await rm(freshTmp, { force: true })
  await takeRuns()
})

test('Esc while waiting for a slot cancels without starting Docling', async () => {
  const shared = await options(1)
  const holding = extractDocument(await newPdf('holder'), shared)
  // The holder has its slot once its fake extraction has started.
  while (!(await readFile(logPath, 'utf8').catch(() => '')).includes('start')) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  const controller = new AbortController()
  const waiting = extractDocument(await newPdf('waiting'), { ...shared, signal: controller.signal })
  setTimeout(() => controller.abort(), RUN_MS / 3)
  const aborted = Date.now()
  await assert.rejects(waiting, /Cancelled\./)
  assert.ok(Date.now() - aborted < RUN_MS, 'the cancel waited for the slot')
  await holding
  // Give a wrongly started run time to show up in the log.
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.deepEqual(
    (await takeRuns()).map((run) => run.pdf),
    [join(root, 'holder.pdf')]
  )
  assert.deepEqual(await slotFiles(), [])
})
