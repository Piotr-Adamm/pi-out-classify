// Starts commands for setup.ts (uv, setup.py), extractor.ts (extractor.py) and grepd.ts (rg).

import { spawn } from 'node:child_process'
import { once } from 'node:events'

// Lines of a failed command's stderr (e.g. a Python traceback) included in the error.
const STDERR_TAIL_LINES = 5

export interface RunOptions {
  // Working directory of the command; default: pi's.
  cwd?: string
  // Exit codes that mean success; default: only 0. E.g. rg exits with 1 when it finds nothing.
  successCodes?: number[]
  // Kills the command when aborted (Esc); run then throws "Cancelled.".
  signal?: AbortSignal
}

// The promise's result, or "Cancelled." as soon as signal is aborted (Esc). Only the waiting stops:
// for work shared with other calls, like the Docling setup, which goes on.
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) {
    return promise
  }
  if (signal.aborted) {
    return Promise.reject(new Error('Cancelled.'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('Cancelled.'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

// Runs a command and returns its stdout. On another exit code, the error ends with stderr's last lines.
export async function run(
  command: string,
  args: string[],
  { cwd, successCodes = [0], signal }: RunOptions = {}
): Promise<string> {
  const child = spawn(command, args, { cwd, signal, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  let errors = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    output += chunk
  })
  child.stderr.on('data', (chunk: string) => {
    errors += chunk
  })

  let code: number | null
  try {
    ;[code] = await once(child, 'close')
  } catch (error) {
    if (signal?.aborted) {
      throw new Error('Cancelled.')
    }
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        command === 'uv'
          ? 'uv is not installed; it is needed to install Docling (https://docs.astral.sh/uv/).'
          : `${command} was not found.`
      )
    }
    throw error
  }
  if (code === null || !successCodes.includes(code)) {
    const tail = errors.trim().split('\n').slice(-STDERR_TAIL_LINES).join('\n')
    throw new Error(`${command} exited with code ${code}${tail ? `:\n${tail}` : ''}`)
  }
  return output
}
