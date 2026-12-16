// Installs Docling for extraction (extractor.ts) and grepd, in three steps:
//   1. venv:     create the venv            (uv venv)
//   2. packages: install Docling into it    (uv pip install)
//   3. models:   download Docling's models  (setup.py models)
// Each step writes a marker when it is done, so an interrupted or outdated step is repeated. With
// pythonPath, that Python is used as it is: steps 1 and 2 are skipped.
//
// Whether to install at all is decided by docling.ts (the `docling` config key and the question).

import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { run, untilAborted } from './runHelper.ts'

const scriptPath = fileURLToPath(new URL('./setup.py', import.meta.url))

// The Docling version out-classify installs and is tested with. Changing it reinstalls the venv and
// downloads the models again; measure MODELS_BYTES again then.
const DOCLING_VERSION = '2.144.0'
const DOCLING_REQUIREMENT = `docling==${DOCLING_VERSION}`
// Size of the downloaded models (all files of the models directory) for DOCLING_VERSION, for the
// progress bar of the download.
export const MODELS_BYTES = 701_229_879
// Written last by each step and holding what it was set up for.
const INSTALLED_MARKER = '.installed'
// A lock older than this is left over from a crashed setup and is removed.
const STALE_LOCK_MS = 60 * 60 * 1000

export interface SetupOptions {
  // A Python with Docling to use instead of the venv out-classify installs.
  pythonPath?: string
  // Called once per setup, e.g. when pythonPath has another Docling version than DOCLING_VERSION.
  onWarning?: (message: string) => void
  // Called before Docling is set up, if it is not installed and no setup is running. Throws to refuse
  // (e.g. the user chose not to install it); the error becomes the read's error.
  beforeSetup?: () => Promise<void>
  // Called when a setup started by this call begins to install something (not if everything is
  // installed already); gets its progress and its end.
  setupReporter?: () => SetupReporter
}

// What the setup is doing: waiting for another pi session's setup, or step 1–3 of its own.
export type SetupProgress =
  | { step: 'waiting' }
  | { step: 'venv' | 'packages' }
  // The models are downloaded into partialDir; its size against MODELS_BYTES is the progress.
  | { step: 'models'; partialDir: string }

export interface SetupReporter {
  progress(progress: SetupProgress): void
  // error is undefined when the setup succeeded.
  done(error?: unknown): void
}

export interface Setup {
  // The Python to run extractor.py (and grepd's script) with.
  python: string
  modelsDir: string
}

// Everything out-classify installs lives here: venv (Docling) and models (its weights). Outside the
// package, so package updates keep them.
function dataDir(): string {
  return join(getAgentDir(), 'out-classify')
}

function venvDir(): string {
  return join(dataDir(), 'venv')
}

function modelsDir(): string {
  return join(dataDir(), 'models')
}

// The slot files limiting concurrent extractions across pi processes (see slots.ts).
export function extractionSlotsDir(): string {
  return join(dataDir(), 'extraction-slots')
}

function venvPython(): string {
  return process.platform === 'win32'
    ? join(venvDir(), 'Scripts', 'python.exe')
    : join(venvDir(), 'bin', 'python')
}

async function readMarker(directory: string): Promise<string | undefined> {
  return readFile(join(directory, INSTALLED_MARKER), 'utf8').then(
    (text) => text.trim(),
    () => undefined
  )
}

// Holds a directory lock while `task` runs, so two pi sessions never install at the same time.
// onWait is called once if the lock is held by another session.
async function withLock<T>(
  lockDir: string,
  task: () => Promise<T>,
  onWait?: () => void
): Promise<T> {
  let waiting = false
  for (;;) {
    try {
      await mkdir(lockDir)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error
      }
      if (!waiting) {
        waiting = true
        onWait?.()
      }
      const age = await stat(lockDir).then(
        (info) => Date.now() - info.mtimeMs,
        () => 0
      )
      if (age > STALE_LOCK_MS) {
        await rm(lockDir, { recursive: true, force: true })
      } else {
        await sleep(2000)
      }
    }
  }
  try {
    return await task()
  } finally {
    await rm(lockDir, { recursive: true, force: true })
  }
}

// The Docling version of a pythonPath, looked up once per process. A failed lookup is tried again
// next time.
let doclingVersionLookup: { pythonPath: string | undefined; promise: Promise<string> } | undefined

// The Docling version extraction runs with: the pinned one for the managed venv (known without setting
// it up, so a cache hit needs no setup), otherwise the version installed in pythonPath.
export function getDoclingVersion(pythonPath: string | undefined): Promise<string> {
  if (pythonPath === undefined) {
    return Promise.resolve(DOCLING_VERSION)
  }
  if (doclingVersionLookup?.pythonPath !== pythonPath) {
    const promise = run(pythonPath, [scriptPath, 'version']).then(
      (output) => output.trim(),
      (error) => {
        if (doclingVersionLookup?.promise === promise) {
          doclingVersionLookup = undefined
        }
        throw error
      }
    )
    doclingVersionLookup = { pythonPath, promise }
  }
  return doclingVersionLookup.promise
}

// Steps 1 and 2 are done: the venv has the pinned Docling (or pythonPath is used instead).
async function venvInstalled(pythonPath: string | undefined): Promise<boolean> {
  return pythonPath !== undefined || (await readMarker(venvDir())) === DOCLING_REQUIREMENT
}

// Step 3 is done: the models match the Docling version in use.
async function modelsInstalled(pythonPath: string | undefined): Promise<boolean> {
  return (await readMarker(modelsDir())) === (await getDoclingVersion(pythonPath))
}

// Whether all three steps are done, so extraction needs no setup. Without pythonPath, it only reads
// two marker files and starts no Python.
export async function doclingInstalled(pythonPath: string | undefined): Promise<boolean> {
  try {
    return (await venvInstalled(pythonPath)) && (await modelsInstalled(pythonPath))
  } catch {
    return false
  }
}

type Report = (progress: SetupProgress) => void

// Runs a step under the lock shared by all pi sessions; reports if another session holds it.
async function withSetupLock(report: Report, step: () => Promise<void>): Promise<void> {
  await mkdir(dataDir(), { recursive: true })
  await withLock(join(dataDir(), 'setup.lock'), step, () => report({ step: 'waiting' }))
}

// Steps 1 and 2, if not done yet. Returns the Python with Docling.
async function installVenv(pythonPath: string | undefined, report: Report): Promise<string> {
  if (pythonPath !== undefined) {
    return pythonPath
  }
  const python = venvPython()
  if (await venvInstalled(undefined)) {
    return python
  }

  await withSetupLock(report, async () => {
    // Another session may have installed it while this one waited for the lock.
    if (await venvInstalled(undefined)) {
      return
    }
    report({ step: 'venv' })
    await rm(venvDir(), { recursive: true, force: true })
    await run('uv', ['venv', '--quiet', '--python', '>=3.10', venvDir()])

    report({ step: 'packages' })
    await run('uv', ['pip', 'install', '--quiet', '--python', python, DOCLING_REQUIREMENT])
    await writeFile(join(venvDir(), INSTALLED_MARKER), DOCLING_REQUIREMENT)
  })
  return python
}

// Step 3, if not done yet. setup.py downloads into models.partial, renames it to models when complete
// and writes the marker.
async function installModels(
  python: string,
  pythonPath: string | undefined,
  report: Report
): Promise<void> {
  if (await modelsInstalled(pythonPath)) {
    return
  }

  await withSetupLock(report, async () => {
    // Another session may have downloaded them while this one waited for the lock.
    if (await modelsInstalled(pythonPath)) {
      return
    }
    report({ step: 'models', partialDir: `${modelsDir()}.partial` })
    await run(python, [scriptPath, 'models', modelsDir()])
  })
}

async function warnIfOtherDoclingVersion({ pythonPath, onWarning }: SetupOptions) {
  const version = await getDoclingVersion(pythonPath)
  if (version !== DOCLING_VERSION) {
    onWarning?.(
      `pythonPath has Docling ${version}; out-classify is tested with ${DOCLING_VERSION}.`
    )
  }
}

interface SetupRun {
  pythonPath: string | undefined
  // Resolves after steps 1 and 2. Enough for grepd, which needs only pypdfium2 (comes with Docling).
  python: Promise<string>
  // Resolves after step 3. Needed for extraction.
  ready: Promise<Setup>
}

// The setup of this process, shared by parallel reads and grepd calls. Cleared if it fails, so the
// next call tries again.
let currentSetup: SetupRun | undefined

function setupFor(pythonPath: string | undefined): SetupRun | undefined {
  return currentSetup?.pythonPath === pythonPath ? currentSetup : undefined
}

// Returns the running (or finished) setup, or starts one. If Docling is not installed, beforeSetup
// is asked first and may refuse by throwing.
export async function startSetup(options: SetupOptions): Promise<SetupRun> {
  const running = setupFor(options.pythonPath)
  if (running) {
    return running
  }
  if (!(await doclingInstalled(options.pythonPath))) {
    await options.beforeSetup?.()
  }
  // Another call may have started a setup while this one waited (e.g. for the user's answer).
  return setupFor(options.pythonPath) ?? beginSetup(options)
}

function beginSetup(options: SetupOptions): SetupRun {
  const { pythonPath } = options
  let reporter: SetupReporter | undefined
  const report: Report = (progress) => {
    reporter ??= options.setupReporter?.()
    reporter?.progress(progress)
  }

  const python = warnIfOtherDoclingVersion(options).then(() => installVenv(pythonPath, report))
  const ready = python.then(async (python) => {
    await installModels(python, pythonPath, report)
    return { python, modelsDir: modelsDir() }
  })
  const setup: SetupRun = { pythonPath, python, ready }
  currentSetup = setup

  // Reports the end. This also handles a failure no caller waits for (grepd waits only for
  // `python`), which would otherwise crash pi as an unhandled rejection.
  ready.then(
    () => reporter?.done(),
    (error) => {
      if (currentSetup === setup) {
        currentSetup = undefined
      }
      reporter?.done(error)
    }
  )
  return setup
}

// Docling and its models, set up if needed. For extraction. Esc (signal) stops the waiting, not the
// setup, which other reads share.
export async function getSetup(options: SetupOptions, signal?: AbortSignal): Promise<Setup> {
  return untilAborted(
    startSetup(options).then((setup) => setup.ready),
    signal
  )
}

// The Python with Docling, set up if needed. For grepd, which does not need the models.
export async function getPython(options: SetupOptions, signal?: AbortSignal): Promise<string> {
  return untilAborted(
    startSetup(options).then((setup) => setup.python),
    signal
  )
}
