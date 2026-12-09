/**
 * @module
 * Transcribes cropped PDF formulas to Typst math with a vision model, cached in the document's SQLite
 * cache entry per model.
 */

import { spawn } from 'node:child_process'
import type { Api, ImageContent, Model, TextContent } from '@earendil-works/pi-ai'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { CacheItem, StoredTranscription } from './cache.ts'
import { FORMULA_THINKING_LEVELS } from './config.ts'
import type { FormulaThinkingLevel } from './config.ts'
import type { Figure } from './extractor.ts'

/**
 * Formulas of one page go into one request, at most this many; more are split into further requests.
 */
const maxFormulasPerRequest = 12
const maxParallelRequests = 8
const maxParallelTypstChecks = 4

/**
 * Stored with every transcription row: raise it when the prompt or output format changes, so rows
 * with another version are ignored and overwritten.
 */
const formulaCacheVersion = 5

const systemPrompt =
  'You transcribe images of mathematical formulas into valid Typst math syntax (the content between $ $). ' +
  'Each image is preceded by its label, "Formula <n>:". Transcribe exactly what is shown, including ' +
  'equation labels, answer labels such as (A) and words (as quoted text, e.g. "The solution is"), without ' +
  'solving, simplifying or correcting anything. Use Typst notation: frac(a, b) or (a)/(b) for fractions, ' +
  'x^2 and e^(pi t) for exponents, u_x for subscripts, sqrt(x), integral_a^b, sum_(n=1)^oo, hat(u), ' +
  'vec(a, b) for column vectors, mat(a, b; c, d) for matrices (semicolons separate rows), ' +
  '\\ followed by a space or newline for line breaks and & for alignment. For braces with several cases, use cases() with each row on ' +
  'its own line, ending with a comma, and the condition after &:\ncases(\n  f(x) = 1, & x > 0,\n  ' +
  'f(x) = 0, & x <= 0,\n)\nKeep letter styles faithfully from the image: cal(L) / cal(R) for calligraphic, ' +
  'bb(R) for blackboard bold, frak(g) for fraktur, bold(v) for bold. Pay special attention to bold vectors ' +
  'and unit/basis vectors (e.g. bold(r)(t) = r(t) bold(e)_r (t), bold(e)_phi, bold(e)_3) and calligraphic ' +
  'frame letters (e.g. [bold(r)]_(cal(R))) — do not drop bold or calligraphic styles just because the ' +
  'text layer shows plain letters. Follow Typst math rules strictly:\n' +
  '- Column vectors are vec(a, b), never row tuples (a, b).\n' +
  '- Separate multiplied single-letter variables with spaces: d t, d v, d x, d r, m a (never dt, dv, ma).\n' +
  '- Quote multi-letter subscripts, superscripts, and words: v_("CM"_1), r_("OP"), quad "with" quad, "and".\n' +
  '- Use Typst symbol and accent names, not LaTeX ones: dot.double(r) (not ddot(r)); phi for φ ' +
  '(LaTeX \\varphi) and phi.alt for ϕ (LaTeX \\phi); epsilon for ε (LaTeX \\varepsilon) and epsilon.alt ' +
  'for ϵ (LaTeX \\epsilon); omit decorative box frames rather than writing boxed(...).\n' +
  '- Never use LaTeX syntax: no backslash commands (\\omega, \\quad, \\times, \\Rightarrow, \\text{...}, ' +
  '\\frac, \\left, \\right), no \\\\ line breaks, and no curly-brace scripts (r_{OP}, x^{2}). Write Typst ' +
  'equivalents: omega, quad, times, =>, <=>, "and", frac(a, b), r_("OP"), x^2.\n' +
  'An image may be followed by the text layer of the PDF for that formula. It loses structure and letter ' +
  'styles (s2 can be s^2, fractions are flattened, bold vectors and calligraphic R become plain r and R), ' +
  'but its symbols are exact: take structure and letter styles from the image, and use the text layer to ' +
  'check which symbols, digits and letters are meant (pi, not 9). ' +
  'Answer with one block per formula, in order:\nFormula <n>:\n' +
  '<Typst math without $ delimiters or code fences>'

type ModelRegistry = ExtensionContext['modelRegistry']

export interface TranscribeOptions {
  registry: ModelRegistry
  model: Model<Api>
  /**
   * Reasoning effort of the formula model; "off" sends none.
   */
  thinkingLevel: FormulaThinkingLevel
  /**
   * The document's cache item; without it, nothing is cached.
   */
  cache: CacheItem | undefined
  signal: AbortSignal | undefined
  /**
   * Gets the error of a failed request; its formulas stay untranscribed (they are returned as images).
   */
  onError: (error: unknown) => void
}

/**
 * Formula ID → Typst math for the formulas that could be transcribed, from the cache or the model.
 * Only cancellation (Esc) throws.
 */
export const transcribeFormulas = async (
  formulas: Figure[],
  options: TranscribeOptions
): Promise<Map<string, string>> => {
  const model = `${options.model.provider}/${options.model.id}`
  const typst = await cachedTranscriptions(
    formulas,
    options.model,
    options.thinkingLevel,
    options.cache
  )
  const missing = formulas.filter((formula) => !typst.has(formula.id))

  const transcribed = new Map<string, string>()
  try {
    await mapWithLimit(requestGroups(missing), maxParallelRequests, async (group) => {
      let answer: Map<string, string>
      try {
        answer = await transcribeGroup(group, options)
      } catch (error) {
        if (options.signal?.aborted) {
          throw error
        }
        options.onError(error)
        return
      }
      for (const [id, text] of answer) {
        typst.set(id, text)
        transcribed.set(id, text)
      }
    })
  } finally {
    // Also when cancelled: groups that finished need no request next time. A failing cache only
    // costs speed.
    if (options.cache && transcribed.size > 0) {
      try {
        saveTranscriptions(options.cache, model, transcribed, options.thinkingLevel)
      } catch {}
    }
  }
  return typst
}

/**
 * Formula ID → Typst math for the formulas whose transcription is stored, at this thinking level or a
 * higher one. Calls no model; nothing without a cache item.
 */
export const cachedTranscriptions = async (
  formulas: Pick<Figure, 'id'>[],
  model: Pick<Model<Api>, 'provider' | 'id'>,
  thinkingLevel: FormulaThinkingLevel,
  cache: CacheItem | undefined
): Promise<Map<string, string>> => {
  const typst = new Map<string, string>()
  if (!cache) {
    return typst
  }
  const stored = cache.readTranscriptions(`${model.provider}/${model.id}`, formulaCacheVersion)
  for (const formula of formulas) {
    const entry = stored.get(formula.id)
    if (
      entry &&
      rank(entry.thinkingLevel) >= rank(thinkingLevel) &&
      !invalidTypstReason(entry.typst)
    ) {
      typst.set(formula.id, spaceScriptParens(entry.typst))
    }
  }
  return typst
}

const rank = (level: unknown): number => FORMULA_THINKING_LEVELS.indexOf(level as never)

/**
 * Upserts new transcriptions into the SQLite cache in one transaction, keeping any existing valid
 * entry of the same version made at a higher thinking level (and always replacing invalid cached rows).
 */
const saveTranscriptions = (
  cache: CacheItem,
  model: string,
  transcribed: Map<string, string>,
  thinkingLevel: FormulaThinkingLevel
): void => {
  const entries = new Map<string, StoredTranscription>()
  for (const [id, typst] of transcribed) {
    if (!invalidTypstReason(typst)) {
      entries.set(id, { thinkingLevel, typst })
    }
  }
  cache.writeTranscriptions(
    model,
    formulaCacheVersion,
    entries,
    (current, next) =>
      invalidTypstReason(current.typst) !== undefined ||
      rank(current.thinkingLevel) <= rank(next.thinkingLevel)
  )
}

/**
 * Formulas grouped by page, in document order, each group at most maxFormulasPerRequest.
 */
const requestGroups = (formulas: Figure[]): Figure[][] => {
  const byPage = new Map<number | null, Figure[]>()
  for (const formula of formulas) {
    byPage.set(formula.page, [...(byPage.get(formula.page) ?? []), formula])
  }
  const groups: Figure[][] = []
  for (const page of byPage.values()) {
    for (let i = 0; i < page.length; i += maxFormulasPerRequest) {
      groups.push(page.slice(i, i + maxFormulasPerRequest))
    }
  }
  return groups
}

/**
 * One group of formulas, validated with Typst (or pattern checks if `typst` is not installed), with
 * one targeted retry for any formulas that fail. Formulas missing or still invalid after the retry
 * are left out (never cached; returned as images).
 */
const transcribeGroup = async (
  group: Figure[],
  options: TranscribeOptions
): Promise<Map<string, string>> => {
  const firstPass = await requestTranscription(
    group,
    `Transcribe these ${group.length} formulas.`,
    options
  )
  const firstErrors = await validateTypstFormulas(firstPass, options.signal)
  const valid = new Map<string, string>()
  const rejected: Figure[] = []
  const previousAttempts = new Map<string, { typst: string; reason: string }>()
  for (const formula of group) {
    const typst = firstPass.get(formula.id)
    if (!typst) {
      continue
    }
    const reason = firstErrors.get(formula.id)
    if (reason) {
      rejected.push(formula)
      previousAttempts.set(formula.id, { typst, reason })
    } else {
      valid.set(formula.id, typst)
    }
  }
  if (rejected.length === 0) {
    return valid
  }

  let retryPass: Map<string, string>
  try {
    retryPass = await requestTranscription(
      rejected,
      `Fix these ${rejected.length} formulas so each compiles cleanly as Typst math. ` +
        'Each formula below includes the previous attempt and its validation error. ' +
        'Separate multiplied single-letter variables with spaces (d t, m a), quote multi-letter subscripts ' +
        'and words (r_("OP"), v_("CM"_1), "with"), use Typst names (dot.double(r), phi for φ, epsilon for ε, no boxed), ' +
        'and never use LaTeX syntax (\\commands, \\\\, _{...}/^{...}).',
      options,
      previousAttempts
    )
  } catch (error) {
    if (options.signal?.aborted) {
      throw error
    }
    options.onError(error)
    return valid
  }

  const retryErrors = await validateTypstFormulas(retryPass, options.signal)
  let failureReason: string | undefined
  for (const formula of rejected) {
    const typst = retryPass.get(formula.id)
    const reason = typst ? retryErrors.get(formula.id) : previousAttempts.get(formula.id)?.reason
    if (typst && !reason) {
      valid.set(formula.id, typst)
    } else {
      failureReason ??= reason
    }
  }
  if (failureReason) {
    options.onError(new Error(`invalid Typst from formula model (${failureReason})`))
  }
  return valid
}

/**
 * One request for one group. Formulas missing from the answer are left out of the result.
 */
const requestTranscription = async (
  group: Figure[],
  instruction: string,
  options: TranscribeOptions,
  previousAttempts?: Map<string, { typst: string; reason: string }>
): Promise<Map<string, string>> => {
  const content: (TextContent | ImageContent)[] = [{ type: 'text', text: instruction }]
  group.forEach((formula, index) => {
    content.push({ type: 'text', text: `Formula ${index + 1}:` })
    content.push(formula.image)
    // The image shows the structure, the text layer the exact symbols (π was misread as 9 without it).
    if (formula.textLayer) {
      content.push({ type: 'text', text: `Text layer: ${formula.textLayer}` })
    }
    const previous = previousAttempts?.get(formula.id)
    if (previous) {
      content.push({
        type: 'text',
        text: `Previous attempt (error: ${previous.reason}):\n${previous.typst}`,
      })
    }
  })

  const message = await options.registry
    .streamSimple(
      options.model,
      { systemPrompt, messages: [{ role: 'user', content, timestamp: Date.now() }] },
      {
        ...(options.thinkingLevel === 'off' ? {} : { reasoning: options.thinkingLevel }),
        signal: options.signal,
      }
    )
    .result()
  if (message.stopReason === 'error' || message.stopReason === 'aborted') {
    throw new Error(message.errorMessage ?? `formula transcription ${message.stopReason}`)
  }

  const answer = message.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
  const result = new Map<string, string>()
  // "Formula <n>:" starts each block; the Typst follows on the same or the next lines.
  const parts = answer.split(/^[ \t]*\**Formula (\d+):\**[ \t]*/m)
  for (let i = 1; i < parts.length; i += 2) {
    const formula = group[Number(parts[i]) - 1]
    const typst = cleanTypst(parts[i + 1] ?? '')
    if (formula && typst && !result.has(formula.id)) {
      result.set(formula.id, typst)
    }
  }
  return result
}

// Whether the `typst` CLI is available on PATH; cached per process after the first ENOENT.
let typstCliAvailable = true

/**
 * Validates a batch of candidate transcriptions (`formula ID -> Typst math`). Returns a map of
 * `formula ID -> error reason` for those that failed.
 *
 * Runs fast pattern checks first (catching LaTeX braces/line breaks that Typst would silently render
 * literally), then batch-compiles the remaining formulas in one `typst compile` call and isolates
 * individual failures only if the batch fails. Falls back to pattern checks if `typst` is missing.
 */
export const validateTypstFormulas = async (
  candidates: Map<string, string>,
  signal?: AbortSignal
): Promise<Map<string, string>> => {
  const errors = new Map<string, string>()
  const toCompile: [string, string][] = []
  for (const [id, typst] of candidates) {
    const reason = invalidTypstReason(typst)
    if (reason) {
      errors.set(id, reason)
    } else {
      toCompile.push([id, typst])
    }
  }
  if (toCompile.length === 0 || !typstCliAvailable) {
    return errors
  }

  const batchSource =
    '#set page(width: auto, height: auto)\n' +
    toCompile.map(([, typst]) => `$ ${typst} $`).join('\n\n')
  const batchResult = await compileWithTypst(batchSource, signal)
  if (batchResult === 'missing') {
    typstCliAvailable = false
    return errors
  }
  if (batchResult === undefined) {
    return errors
  }
  if (toCompile.length === 1) {
    errors.set(toCompile[0][0], batchResult)
    return errors
  }

  // Batch failed: compile each formula on its own to pinpoint the broken ones and their errors.
  await mapWithLimit(toCompile, maxParallelTypstChecks, async ([id, typst]) => {
    const result = await compileWithTypst(
      `#set page(width: auto, height: auto)\n$ ${typst} $\n`,
      signal
    )
    if (result && result !== 'missing') {
      errors.set(id, result)
    }
  })
  return errors
}

const compileWithTypst = (
  source: string,
  signal?: AbortSignal
): Promise<string | 'missing' | undefined> => {
  if (signal?.aborted) {
    return Promise.reject(new Error('Cancelled.'))
  }
  return new Promise((resolve, reject) => {
    const child = spawn('typst', ['compile', '--format', 'svg', '-', '-'], {
      signal,
      stdio: ['pipe', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    // Typst may exit before draining stdin if the input has an early parse error.
    child.stdin.on('error', () => {})
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (signal?.aborted) {
        reject(new Error('Cancelled.'))
        return
      }
      if (error.code === 'ENOENT') {
        resolve('missing')
        return
      }
      resolve('missing')
    })
    child.on('close', (code) => {
      if (signal?.aborted) {
        reject(new Error('Cancelled.'))
        return
      }
      if (code === 0) {
        resolve(undefined)
        return
      }
      resolve(extractTypstError(stderr, code))
    })
    child.stdin.end(source)
  })
}

const extractTypstError = (stderr: string, code: number | null): string => {
  const messages: string[] = []
  for (const match of stderr.matchAll(/^error:\s*(.+)$/gm)) {
    const message = match[1].trim()
    if (message && !messages.includes(message)) {
      messages.push(message)
    }
  }
  if (messages.length > 0) {
    return messages.join('; ')
  }
  const firstLine = stderr.trim().split('\n')[0]?.trim()
  return firstLine || `typst exited with code ${code}`
}

/**
 * Reason a transcription is invalid Typst math, or undefined if it passes checks:
 * - unclosed double-quoted string
 * - unescaped `$` outside quotes (would close the surrounding `$ … $` delimiter)
 * - LaTeX syntax outside quotes: backslash commands (`\omega`, `\quad`, `\text{...}`, except `\u{...}`),
 *   curly-brace scripts (`r_{OP}`, `x^{2}`), or double-backslash line breaks (`\\`)
 * - unclosed Typst call or script parentheses (`frac(…`, `r_(…`)
 */
export const invalidTypstReason = (typst: string): string | undefined => {
  const { text: unquoted, unclosedQuote } = stripQuotedStrings(typst)
  if (unclosedQuote) {
    return 'unclosed quote'
  }
  if (/(^|[^\\])\$/.test(unquoted)) {
    return 'unescaped $ delimiter'
  }
  if (
    /\\(?!u\{[0-9a-fA-F]+\})[A-Za-z]/.test(unquoted) ||
    /[_^]\{/.test(unquoted) ||
    /\\\\[ \t]*(?:\r?\n|$)/.test(unquoted)
  ) {
    return 'LaTeX syntax'
  }
  if (hasUnclosedCall(typst)) {
    return 'unclosed delimiter'
  }
  return undefined
}

const stripQuotedStrings = (typst: string): { text: string; unclosedQuote: boolean } => {
  let text = ''
  let quoted = false
  for (let i = 0; i < typst.length; i++) {
    const char = typst[i]
    if (quoted) {
      if (char === '\\' && i + 1 < typst.length) {
        i++
      } else if (char === '"') {
        quoted = false
      }
      continue
    }
    if (char === '"') {
      quoted = true
      text += ' '
      continue
    }
    text += char
  }
  return { text, unclosedQuote: quoted }
}

// Whether any Typst call (`frac(`, `cases(`, `bold(`, …) or script group (`_(`, `^(`) outside quotes
// is missing its closing `)`.
const hasUnclosedCall = (typst: string): boolean => {
  let quoted = false
  for (let i = 0; i < typst.length; i++) {
    const char = typst[i]
    if (quoted) {
      if (char === '\\' && i + 1 < typst.length) {
        i++
      } else if (char === '"') {
        quoted = false
      }
      continue
    }
    if (char === '"') {
      quoted = true
      continue
    }
    if (char === '(' && i > 0 && /[A-Za-z0-9_^]/.test(typst[i - 1])) {
      if (closingParentheses(typst, i + 1) >= typst.length) {
        return true
      }
    }
  }
  return false
}

/**
 * Removes what models add despite the instructions (code fences, $ delimiters), escapes commas
 * inside cases() rows, and separates alphabetic/Greek/quoted scripts from a following `(`.
 */
const cleanTypst = (text: string): string => {
  const typst = text
    .trim()
    .replace(/^```[a-z]*\n?|\n?```$/g, '')
    .trim()
  const unwrapped =
    typst.length > 2 && typst.startsWith('$') && typst.endsWith('$')
      ? typst.slice(1, -1).trim()
      : typst
  return spaceScriptParens(escapeCasesRows(unwrapped))
}

const GREEK_SCRIPT_PREFIX =
  /^(?:alpha|beta|gamma|delta|epsilon|zeta|eta|theta|iota|kappa|lambda|mu|nu|xi|omicron|pi|rho|sigma|tau|upsilon|phi|chi|psi|omega)(?:\.alt)?(?=\()/i
const SINGLE_LETTER_SCRIPT_PREFIX = /^[A-Za-z\p{Script=Greek}](?=\()/u
const QUOTED_SCRIPT_PREFIX = /^"(?:[^"\\]|\\.)*"(?=\()/

/**
 * In Typst math, an alphabetic, Greek, or quoted subscript/superscript immediately followed by `(`
 * pulls the parenthesized expression into the script (`e_r(t)` → `e_{r(t)}`, `v^t(t_+)` → `v^{t(t_+)}`,
 * `u_"ind"(t)` → `u_{ind(t)}`). Inserts a space before `(` for those cases while leaving Typst
 * function calls such as `_cal(R)`, `_bold(x)`, `_dot(r)` and numeric scripts (`x_1(t)`) untouched.
 */
export const spaceScriptParens = (typst: string): string => {
  let result = ''
  let i = 0
  while (i < typst.length) {
    const char = typst[i]
    if (char === '"') {
      // Preserve literal quoted text untouched.
      let end = i + 1
      while (end < typst.length) {
        if (typst[end] === '\\' && end + 1 < typst.length) {
          end += 2
          continue
        }
        if (typst[end] === '"') {
          end++
          break
        }
        end++
      }
      result += typst.slice(i, end)
      i = end
      continue
    }
    if (char === '_' || char === '^') {
      const rest = typst.slice(i + 1)
      const match =
        GREEK_SCRIPT_PREFIX.exec(rest) ??
        SINGLE_LETTER_SCRIPT_PREFIX.exec(rest) ??
        QUOTED_SCRIPT_PREFIX.exec(rest)
      if (match) {
        result += `${char}${match[0]} `
        i += 1 + match[0].length
        continue
      }
    }
    result += char
    i++
  }
  return result
}

/**
 * In cases(), commas separate the rows, but models rarely escape commas inside a row (f(0) = a\, ...).
 * So the prompt asks for one row per line, and in a multi-line cases() every comma directly inside it
 * becomes \, except the one ending a line. Commas in nested calls (frac(a, b)) and quoted text stay;
 * a single-line cases() is left as it is.
 */
const escapeCasesRows = (typst: string): string => {
  let result = ''
  let index = 0
  while (index < typst.length) {
    const start = typst.indexOf('cases(', index)
    if (start === -1) {
      return result + typst.slice(index)
    }
    const bodyStart = start + 'cases('.length
    const bodyEnd = closingParentheses(typst, bodyStart)
    const body = typst.slice(bodyStart, bodyEnd)
    result +=
      typst.slice(index, bodyStart) +
      (body.includes('\n') ? body.split('\n').map(escapeRowCommas).join('\n') : body)
    index = bodyEnd
  }
  return result
}

/**
 * Index of the ) that closes the call whose arguments start at `from`; the text length if unclosed.
 */
const closingParentheses = (typst: string, from: number): number => {
  let depth = 0
  let quoted = false
  for (let i = from; i < typst.length; i++) {
    const char = typst[i]
    if (char === '"' && typst[i - 1] !== '\\') {
      quoted = !quoted
    } else if (!quoted && '([{'.includes(char)) {
      depth++
    } else if (!quoted && ')]}'.includes(char)) {
      if (depth === 0) {
        return i
      }
      depth--
    }
  }
  return typst.length
}

/**
 * Escapes the unescaped commas of one row line outside nested calls and quotes, except a final one.
 */
const escapeRowCommas = (line: string): string => {
  const end = line.trimEnd().length
  let depth = 0
  let quoted = false
  let result = ''
  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (char === '"' && line[i - 1] !== '\\') {
      quoted = !quoted
    } else if (!quoted && '([{'.includes(char)) {
      depth++
    } else if (!quoted && ')]}'.includes(char)) {
      depth--
    }
    const inRow = char === ',' && !quoted && depth === 0 && line[i - 1] !== '\\'
    result += inRow && i < end - 1 ? '\\,' : char
  }
  return result
}

const mapWithLimit = async <T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> => {
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      await fn(items[next++])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}
