// Whether out-classify may install Docling (PDFs and grepd need it), the question that decides it, and
// the installation's progress above the input field.
//
// The `docling` config key holds the decision:
//   true   install when missing (at startup, in the background)
//   false  never install; PDF reads return a short message instead
//   unset  ask: at startup, and again on the first PDF read after "Not now"

import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { loadConfig, saveConfigKey } from './config.ts'
import type { OutClassifyConfig } from './config.ts'
import { doclingInstalled, MODELS_BYTES, startSetup } from './setup.ts'
import type { SetupOptions, SetupProgress, SetupReporter } from './setup.ts'

const QUESTION = 'out-classify: Install Docling to read PDFs? (~1.9 GB, a few minutes)'
const INSTALL = 'Install'
const NOT_NOW = 'Not now'
const NEVER = 'Never'
type Answer = typeof INSTALL | typeof NOT_NOW | typeof NEVER

// The reasons a PDF read gets instead of its content (after "Could not extract this PDF: ").
const OFF_MESSAGE = 'PDF extraction is off (`docling: false` in out-classify.json).'
const NOT_NOW_MESSAGE = 'Docling is not installed; the user chose not to install it now.'

const WIDGET_KEY = 'out-classify'
const BAR_CELLS = 10

// What this session may do when Docling is missing:
//   install   install it (docling: true, or no UI to ask)
//   ask       ask first (docling unset)
//   not-now   the user answered "Not now" to a PDF read: no more questions until the next start
//   off       nothing (docling: false)
type Permission = 'install' | 'ask' | 'not-now' | 'off'

// Creates each session's DoclingSetup. Returns doclingOptions for PDF reads (hook.ts) and grepd: the
// options for getSetup and getPython, or an error if PDF extraction is off.
export function registerDoclingSetup(pi: ExtensionAPI): () => SetupOptions {
  let current: DoclingSetup | undefined

  pi.on('session_start', async (event, ctx) => {
    current = undefined
    let config: OutClassifyConfig
    try {
      config = await loadConfig()
    } catch {
      return
    }
    current = new DoclingSetup(config, ctx)
    if (current.off) {
      // grepd needs Docling's Python too, so the agent does not get it.
      pi.setActiveTools(pi.getActiveTools().filter((name) => name !== 'grepd'))
    }
    // In the background, so pi starts without waiting for the question or the installation.
    void current.start(event.reason === 'startup')
  })

  // The widget belongs to the session; a running installation goes on.
  pi.on('session_shutdown', () => {
    current?.close()
  })

  return () => {
    if (!current) {
      throw new Error('out-classify has not started for this session yet.')
    }
    if (current.off) {
      throw new Error(OFF_MESSAGE)
    }
    return current.options()
  }
}

export class DoclingSetup {
  private readonly config: OutClassifyConfig
  private readonly ctx: ExtensionContext
  private permission: Permission
  // The question on screen, if any. Startup and PDF reads share it, so it is never asked twice at once.
  private question: Promise<Answer> | undefined
  private widget: ProgressWidget | undefined

  constructor(config: OutClassifyConfig, ctx: ExtensionContext) {
    this.config = config
    this.ctx = ctx
    this.permission =
      config.docling === false ? 'off' : config.docling === true || !ctx.hasUI ? 'install' : 'ask'
  }

  // PDF extraction is off: PDF reads return OFF_MESSAGE, even if Docling is installed.
  get off(): boolean {
    return this.permission === 'off'
  }

  // At session start. Asks only at pi's startup (not on /new, /resume, /reload); other session starts
  // ask on the first PDF read instead.
  async start(isStartup: boolean): Promise<void> {
    if (this.permission === 'off') {
      return
    }
    const installed = await doclingInstalled(this.config.pythonPath)

    if (this.config.docling === undefined && installed) {
      // Installed before the `docling` key existed: that is a yes.
      await this.save(true)
      return
    }
    if (this.permission === 'ask' && isStartup && (await this.ask()) === INSTALL) {
      this.install()
      return
    }
    if (this.config.docling === true && !installed) {
      this.install()
    }
  }

  // For extractDocument and grepd: asks before Docling is installed, shows the progress.
  options(): SetupOptions {
    return {
      pythonPath: this.config.pythonPath,
      onWarning: (message) => this.ctx.ui.notify(`out-classify: ${message}`, 'warning'),
      beforeSetup: () => this.beforeSetup(),
      setupReporter: () => this.createWidget(),
    }
  }

  // At session shutdown: the widget belongs to this session. A running setup goes on.
  close(): void {
    this.widget?.close()
  }

  // Installs in the background; pi starts as usual. A failure is reported by the widget.
  private install(): void {
    void startSetup(this.options()).catch(() => {})
  }

  // Called when a PDF needs Docling and it is not installed. Throws to refuse.
  private async beforeSetup(): Promise<void> {
    if (this.permission === 'ask' && (await this.ask()) === NOT_NOW) {
      this.permission = 'not-now'
    }
    if (this.permission === 'off') {
      throw new Error(OFF_MESSAGE)
    }
    if (this.permission === 'not-now') {
      throw new Error(NOT_NOW_MESSAGE)
    }
  }

  private ask(): Promise<Answer> {
    this.question ??= this.showQuestion().finally(() => {
      this.question = undefined
    })
    return this.question
  }

  // Install and Never are saved; Not now (and Esc) is not, so the question comes again next start.
  private async showQuestion(): Promise<Answer> {
    const answer = ((await this.ctx.ui.select(QUESTION, [INSTALL, NOT_NOW, NEVER])) ??
      NOT_NOW) as Answer
    if (answer === INSTALL) {
      this.permission = 'install'
      await this.save(true)
    } else if (answer === NEVER) {
      this.permission = 'off'
      await this.save(false)
    }
    return answer
  }

  private async save(docling: boolean): Promise<void> {
    try {
      await saveConfigKey('docling', docling)
    } catch (error) {
      this.ctx.ui.notify(
        `out-classify: could not save "docling": ${docling} in out-classify.json (${(error as Error).message}).`,
        'warning'
      )
    }
  }

  private createWidget(): SetupReporter {
    this.widget = new ProgressWidget(this.ctx)
    return this.widget
  }
}

// One line above the input field while Docling is installed, updated every second, e.g.
//   out-classify: installing Docling 2/3: packages (~1.2 GB)… 1:42
//   out-classify: installing Docling 3/3: models ▓▓▓▓▓▓░░░░ 61 % (410 / 669 MB)
// Then a notification that it is done or failed.
class ProgressWidget implements SetupReporter {
  private readonly ctx: ExtensionContext
  private step: SetupProgress | undefined
  private stepStart = Date.now()
  // The models' download only grows; this keeps the bar from dropping when models.partial is renamed.
  private modelBytes = 0
  private closed = false
  private readonly timer = setInterval(() => void this.render(), 1000)

  constructor(ctx: ExtensionContext) {
    this.ctx = ctx
  }

  progress(step: SetupProgress): void {
    this.step = step
    this.stepStart = Date.now()
    void this.render()
  }

  done(error?: unknown): void {
    if (this.closed) {
      return
    }
    this.close()
    if (error === undefined) {
      this.ctx.ui.notify('out-classify: Docling is installed; PDFs can be read now.', 'info')
    } else {
      this.ctx.ui.notify(
        `out-classify: installing Docling failed: ${(error as Error).message}\n` +
          'It is tried again on the next start or PDF read.',
        'error'
      )
    }
  }

  close(): void {
    this.closed = true
    clearInterval(this.timer)
    this.ctx.ui.setWidget(WIDGET_KEY, undefined)
  }

  private async render(): Promise<void> {
    if (!this.step) {
      return
    }
    const line = await this.describe(this.step)
    // The setup may have ended while the models directory was measured.
    if (!this.closed) {
      this.ctx.ui.setWidget(WIDGET_KEY, [line])
    }
  }

  private async describe(step: SetupProgress): Promise<string> {
    const elapsed = formatDuration(Date.now() - this.stepStart)
    switch (step.step) {
      case 'waiting':
        return `out-classify: waiting for another pi session to install Docling… ${elapsed}`
      case 'venv':
        return `out-classify: installing Docling 1/3: venv… ${elapsed}`
      case 'packages':
        return `out-classify: installing Docling 2/3: packages (~1.2 GB)… ${elapsed}`
      case 'models': {
        this.modelBytes = Math.max(this.modelBytes, await directorySize(step.partialDir))
        // Capped at 99 %: only the end of the setup says the download is complete.
        const share = Math.min(this.modelBytes / MODELS_BYTES, 0.99)
        const done = Math.floor(share * BAR_CELLS)
        const bar = '▓'.repeat(done) + '░'.repeat(BAR_CELLS - done)
        const sizes = `${megabytes(Math.min(this.modelBytes, MODELS_BYTES))} / ${megabytes(MODELS_BYTES)} MB`
        return `out-classify: installing Docling 3/3: models ${bar} ${Math.floor(share * 100)} % (${sizes})`
      }
    }
  }
}

// 102 seconds → "1:42".
function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function megabytes(bytes: number): number {
  return Math.round(bytes / 1024 ** 2)
}

// The size of all files in a directory and its subdirectories; 0 if it does not exist (yet).
async function directorySize(directory: string): Promise<number> {
  let entries
  try {
    entries = await readdir(directory, { recursive: true, withFileTypes: true })
  } catch {
    return 0
  }
  const sizes = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map((entry) =>
        stat(join(entry.parentPath, entry.name)).then(
          (info) => info.size,
          () => 0
        )
      )
  )
  return sizes.reduce((sum, size) => sum + size, 0)
}
