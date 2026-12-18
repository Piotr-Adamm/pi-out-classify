import type { Api, ImageContent, Model } from '@earendil-works/pi-ai'
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolResultEvent,
} from '@earendil-works/pi-coding-agent'
import type { TypeSafeClient } from '@typesafe-ai/sdk'
import { createClient } from 'pi-jevisual/api'
import { addFigureContext, batchSections, splitTextBuffer } from './batcher.ts'
import type { FigureWithContext, OutputBatch, TextBuffer } from './batcher.ts'
import { classifyImages, classifyTextBatches, withFormulaTextLayers } from './classifier.ts'
import type { ClassificationTaskContext, ClassifierResults, ImageToClassify } from './classifier.ts'
import { CODEMODE_TOOL_NAME, parseCodemodeGoal } from './codemode.ts'
import { loadConfig } from './config.ts'
import type { OutClassifyConfig } from './config.ts'
import { estimateBaseTokens, estimateSectionTokens } from './estimator.ts'
import { extractDocument, resolveReadPath, supportsDocumentExtraction } from './extractor.ts'
import type { ExtractedDocument, Figure } from './extractor.ts'
import { cachedTranscriptions, transcribeFormulas } from './formulas.ts'
import type { DocumentOutput } from './read.ts'
import { inlineFormulas, keptFormulas, reconstruct } from './reconstructor.ts'
import type { SetupOptions } from './setup.ts'
import { isSkillRead } from './skills.ts'

export type OutputType = 'text' | 'images' | 'document' | 'mixed' | 'empty'

// Jev's context window if the catalog has no entry; a share of it is the token budget per request.
const FALLBACK_CONTEXT_WINDOW = 64000
const BATCH_TOKEN_MARGIN = 0.8
// Without a goal argument, the output is judged against this many of the latest user messages.
const GOAL_MESSAGE_COUNT = 2
const MARKDOWN_PATH = /\.(md|markdown)$/i
// pi's read appends this when it truncates a file, e.g. "[Showing lines 1-2000 of 5000. Use offset=2001 to
// continue.]", and PDF reads append "[Pages 1–20 of 279 … Use offset=21 to continue, …]". Never classified,
// so the agent always learns where to continue. Checked for every tool, not only read: a codemode script
// that returns a read's text ends with the same footer.
const READ_FOOTER = /\n\n\[[^\]\n]*Use offset=\d+ to continue[^\]\n]*\]\s*$/

// Everything resolved once per session_start; undefined means out-classify is off.
interface SessionState {
  config: OutClassifyConfig
  client: TypeSafeClient
  maxBatchTokens: number
  // The configured formulaModel, if it exists and takes images; without it, formulas stay images.
  formulaModel?: Model<Api>
}

// One image block of the tool output, kept unchanged for the rebuild. Counterpart of TextItem.
interface ImageItem {
  id: string // image_<contentIndex>; key in ClassifierResults.
  contentIndex: number
  block: ImageContent
}

// Non-document images, in output order. Counterpart of TextBuffer.
type ImageBuffer = ImageItem[]

export function identifyOutputType(event: ToolResultEvent): OutputType {
  const path = event.toolName === 'read' ? event.input.path : undefined
  if (typeof path === 'string' && supportsDocumentExtraction(path)) {
    return 'document'
  }

  const hasText = event.content.some((part) => part.type === 'text')
  const hasImages = event.content.some((part) => part.type === 'image')

  if (hasText && hasImages) {
    return 'mixed'
  }
  if (hasImages) {
    return 'images'
  }
  if (hasText) {
    return 'text'
  }
  return 'empty'
}

// The last `count` non-empty user messages, oldest first; fewer if the session has fewer.
function lastUserMessages(ctx: ExtensionContext, count: number): string[] {
  const branch = ctx.sessionManager.getBranch()
  const messages: string[] = []

  for (let i = branch.length - 1; i >= 0 && messages.length < count; i--) {
    const entry = branch[i]
    if (entry.type !== 'message' || entry.message.role !== 'user') {
      continue
    }

    const { content } = entry.message
    const text =
      typeof content === 'string'
        ? content
        : content
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n')
    if (text.trim()) {
      messages.unshift(text.trim())
    }
  }

  return messages
}

// read's structuredContent (its output for scripts) for a PDF instead of the raw PDF text: the
// extracted Markdown of the requested pages, never filtered, with every figure and formula.
function documentStructuredOutput(
  document: ExtractedDocument,
  formulaText: Map<string, string>
): DocumentOutput {
  return {
    type: 'document',
    text: inlineFormulas(document.markdown, formulaText),
    pageCount: document.pageCount,
    startPage: document.startPage,
    endPage: document.endPage,
    figures: document.figures.map(({ textLayer: _textLayer, ...figure }) => {
      const typst = formulaText.get(figure.id)
      return typst === undefined ? figure : { ...figure, typst }
    }),
  }
}

// Footer appended when a PDF read stopped before the last page, like pi's read footer for text.
function pdfFooter(
  document: ExtractedDocument,
  config: OutClassifyConfig,
  requestedLimit: number | undefined
): string {
  if (document.endPage >= document.pageCount) {
    return ''
  }
  const range =
    document.startPage === document.endPage
      ? `Page ${document.startPage}`
      : `Pages ${document.startPage}–${document.endPage}`
  const hitCap =
    config.maxPdfPages > 0 && (requestedLimit === undefined || requestedLimit > config.maxPdfPages)
  const limitNote = hitCap ? ` (${config.maxPdfPages}-page limit)` : ''
  return `[${range} of ${document.pageCount}${limitNote}. Use offset=${document.endPage + 1} to continue, or grepd to find the pages you need.]`
}

// The extracted document as tool output, used whenever it is not (or cannot be) classified:
// everything kept, figures after their linking section.
function documentOutput(
  document: ExtractedDocument,
  maxSectionChars: number,
  formulaText: Map<string, string>,
  footer: string,
  clearDetails: boolean
) {
  const sections = splitTextBuffer([{ text: document.markdown, markdown: true }], maxSectionChars)
  return {
    content: [
      ...reconstruct({ sections, results: new Map(), images: [], document, formulaText }),
      ...(footer ? [{ type: 'text' as const, text: footer }] : []),
    ],
    structuredContent: documentStructuredOutput(document, formulaText),
    // pi keeps an upstream tool's details when omitted or undefined; replace them if present so raw
    // PDF truncation details from another read implementation cannot leak through.
    ...(clearDetails ? { details: {} } : {}),
    isError: false,
  }
}

function extractionError(error: unknown, clearDetails: boolean) {
  const text = `Could not extract this PDF: ${(error as Error).message}`
  return {
    content: [{ type: 'text' as const, text }],
    structuredContent: text,
    ...(clearDetails ? { details: {} } : {}),
    isError: true,
  }
}

// All formulas of the document, in document order.
function getFormulasFromDocument(document: ExtractedDocument): Figure[] {
  return document.figures.filter((figure) => figure.kind === 'formula')
}

// Formula ID → text layer, for the classifier's copy of the sections.
function getFormulaTextLayers(document: ExtractedDocument): Map<string, string> {
  return new Map(
    getFormulasFromDocument(document)
      .filter((formula) => formula.textLayer)
      .map((formula) => [formula.id, formula.textLayer!])
  )
}

// The goal the tool call states itself: read's goal parameter (added by out-classify's read override)
// or the `// goal:` line of a codemode script. Empty if there is none.
function toolCallGoal(event: ToolResultEvent): string {
  if (event.toolName === 'read' && typeof event.input.goal === 'string') {
    return event.input.goal.trim()
  }
  if (event.toolName.toLowerCase() === CODEMODE_TOOL_NAME) {
    return parseCodemodeGoal(event.input.code)
  }
  return ''
}

// The configured formula model, or undefined (with a warning) if it is unknown or cannot take images.
function resolveFormulaModel(
  config: OutClassifyConfig,
  ctx: ExtensionContext
): Model<Api> | undefined {
  if (!config.formulaModel) {
    return undefined
  }
  const { provider, id } = config.formulaModel
  const model = ctx.modelRegistry.find(provider, id)
  const problem = !model
    ? 'is not a known model'
    : !model.input.includes('image')
      ? 'does not take images'
      : !ctx.modelRegistry.hasConfiguredAuth(model)
        ? 'has no login or key'
        : undefined
  if (problem) {
    ctx.ui.notify(
      `out-classify: formulaModel ${provider}/${id} ${problem}; formulas are returned as images.`,
      'warning'
    )
    return undefined
  }
  return model
}

// doclingOptions: the Docling setup for PDFs; throws if extraction is off (see docling.ts).
export function registerOutputHook(
  pi: ExtensionAPI,
  doclingOptions: () => SetupOptions
): () => boolean {
  // Resolved once per session; /reload fires session_start again, so config and key changes apply then.
  let session: SessionState | undefined

  pi.on('session_start', async (_event, ctx) => {
    session = undefined

    let config: OutClassifyConfig
    try {
      config = await loadConfig()
    } catch (error) {
      ctx.ui.notify(`out-classify disabled: ${(error as Error).message}`, 'error')
      return
    }

    const apiKey = await ctx.modelRegistry.getApiKeyForProvider('typesafe')
    if (!apiKey) {
      ctx.ui.notify('out-classify disabled: no TypeSafe key found.', 'error')
      return
    }

    const contextWindow =
      ctx.modelRegistry.findOfType('classifier', 'typesafe', 'jev-latest')?.contextWindow ??
      FALLBACK_CONTEXT_WINDOW

    session = {
      config,
      client: createClient(apiKey),
      maxBatchTokens: Math.floor(contextWindow * BATCH_TOKEN_MARGIN),
      formulaModel: resolveFormulaModel(config, ctx),
    }
  })

  // Typst math for the kept formulas of the document, if a formula model is configured. Formulas it
  // cannot transcribe are returned as images.
  const transcribeKeptFormulas = async (
    document: ExtractedDocument,
    formulas: Figure[],
    ctx: ExtensionContext
  ): Promise<Map<string, string>> => {
    const model = session?.formulaModel
    if (!session || !model || formulas.length === 0) {
      return new Map()
    }

    let error: unknown
    let formulaText: Map<string, string>
    try {
      formulaText = await transcribeFormulas(formulas, {
        registry: ctx.modelRegistry,
        model,
        thinkingLevel: session.config.formulaThinkingLevel,
        cache: document.cacheItem,
        signal: ctx.signal,
        onError: (cause) => {
          error ??= cause
        },
      })
    } catch {
      // Cancelled (Esc): the formulas stay images.
      return new Map()
    }
    if (formulaText.size < formulas.length) {
      ctx.ui.notify(
        `out-classify: ${formulas.length - formulaText.size} of ${formulas.length} formulas could not be transcribed ` +
          `and are included as images${error ? ` (${(error as Error).message})` : ''}.`,
        'warning'
      )
    }
    return formulaText
  }

  // Transcriptions of the document's formulas that are already cached; calls no model.
  const cachedFormulaText = async (document: ExtractedDocument): Promise<Map<string, string>> => {
    const model = session?.formulaModel
    if (!session || !model) {
      return new Map()
    }
    return cachedTranscriptions(
      getFormulasFromDocument(document),
      model,
      session.config.formulaThinkingLevel,
      document.cacheItem
    ).catch(() => new Map<string, string>())
  }

  // The PDF of a read, extracted for its requested page range. Throws if it cannot be, e.g. with
  // `docling: false`.
  const extract = async (
    event: ToolResultEvent,
    config: OutClassifyConfig,
    ctx: ExtensionContext
  ): Promise<{ document: ExtractedDocument; footer: string }> => {
    const offset = typeof event.input.offset === 'number' ? event.input.offset : undefined
    const limit = typeof event.input.limit === 'number' ? event.input.limit : undefined
    const document = await extractDocument(resolveReadPath(event.input.path as string, ctx.cwd), {
      ...doclingOptions(),
      cacheDir: config.cacheDir,
      cacheMaxAgeDays: config.cacheMaxAgeDays,
      offset,
      limit,
      maxPages: config.maxPdfPages,
      maxConcurrentExtractions: config.maxConcurrentExtractions,
      signal: ctx.signal,
    })
    return { document, footer: pdfFooter(document, config, limit) }
  }

  pi.on('tool_result', async (event, ctx) => {
    if (!session) {
      return
    }
    const { config } = session

    // Error results are filtered too (e.g. a long failing build log); isError stays as it is.
    const outputType = identifyOutputType(event)
    if (outputType === 'empty') {
      return
    }
    const clearDetails = event.details !== undefined

    // Only what the agent gets is filtered. Calls made by another tool (e.g. tools.read inside a
    // codemode script) go to that tool, which needs the whole data; its own result is filtered. A PDF
    // is still extracted (within maxPdfPages), since native read returns raw PDF syntax. Its formulas
    // get only cached transcriptions: a script gets them as images anyway.
    if (event.parentToolCallId !== undefined) {
      if (outputType !== 'document') {
        return
      }
      let extracted: { document: ExtractedDocument; footer: string }
      try {
        extracted = await extract(event, config, ctx)
      } catch (error) {
        return extractionError(error, clearDetails)
      }
      return documentOutput(
        extracted.document,
        config.maxSectionChars,
        await cachedFormulaText(extracted.document),
        extracted.footer,
        clearDetails
      )
    }

    // Thresholds: a part below its threshold passes through unclassified; both below → nothing to do.
    // Documents are checked after extraction, because only the extracted text counts. Batching and
    // image classification check their threshold again on the buffers.
    if (outputType !== 'document') {
      const textChars = event.content.reduce(
        (sum, block) => (block.type === 'text' ? sum + block.text.length : sum),
        0
      )
      const imageCount = event.content.filter((block) => block.type === 'image').length
      if (textChars < config.thresholdChars && imageCount < config.thresholdImages) {
        return
      }

      // Loaded skill entry files (SKILL.md and standalone skill Markdown files) are never filtered,
      // so instructions a skill requires are never dropped by Jev.
      if (event.toolName === 'read' && isSkillRead(event.input.path, ctx.cwd, pi.getCommands())) {
        return
      }
    }

    // Without an explicit goal, judge the output against the user's latest messages.
    const inputGoal = toolCallGoal(event)
    const userMessages = inputGoal ? [] : lastUserMessages(ctx, GOAL_MESSAGE_COUNT)
    const goal = inputGoal || userMessages.join('\n\n')
    // Documents still need extraction without a goal; they return unclassified below.
    if (!goal && outputType !== 'document') {
      return
    }
    const goalSource = inputGoal ? 'tool_call' : 'user_message'
    // Passed on as goalMessageCount, so the classifier instructions name the actual number.
    const goalMessageCount = userMessages.length

    const textBuffer: TextBuffer = []
    const imageBuffer: ImageBuffer = []
    let readFooter = ''
    let document: ExtractedDocument | undefined

    if (outputType === 'document') {
      // Native read returns raw PDF syntax, so never fall back to it.
      try {
        const extracted = await extract(event, config, ctx)
        document = extracted.document
        readFooter = extracted.footer
      } catch (error) {
        return extractionError(error, clearDetails)
      }

      // Formulas are not classified as images (they follow their section), so only figures count.
      const figureCount = document.figures.filter((figure) => figure.kind === 'figure').length
      if (
        !goal ||
        (document.markdown.length < config.thresholdChars && figureCount < config.thresholdImages)
      ) {
        return documentOutput(
          document,
          config.maxSectionChars,
          await transcribeKeptFormulas(document, getFormulasFromDocument(document), ctx),
          readFooter,
          clearDetails
        )
      }

      // The extracted document replaces the whole raw output: one item, no contentIndex.
      textBuffer.push({ text: document.markdown, markdown: true })
    } else {
      // Pure and mixed outputs feed the same buffers without copying or reordering blocks.
      const path = event.toolName === 'read' ? event.input.path : undefined
      const markdown = typeof path === 'string' && MARKDOWN_PATH.test(path)
      for (const [contentIndex, block] of event.content.entries()) {
        if (block.type === 'text') {
          const footer = block.text.match(READ_FOOTER)?.[0] ?? ''
          readFooter ||= footer.trim()
          textBuffer.push({
            text: block.text.slice(0, block.text.length - footer.length),
            markdown,
            contentIndex,
          })
        } else if (block.type === 'image') {
          imageBuffer.push({ id: `image_${contentIndex}`, contentIndex, block })
        }
      }
    }

    const sections = splitTextBuffer(textBuffer, config.maxSectionChars)
    const figures: FigureWithContext[] = document
      ? addFigureContext(
          document.figures.filter((figure) => figure.kind === 'figure'),
          sections
        )
      : []

    if (sections.length === 0 && figures.length === 0 && imageBuffer.length === 0) {
      return
    }

    const context: ClassificationTaskContext = {
      goal,
      goalSource,
      ...(goalSource === 'user_message' ? { goalMessageCount } : {}),
      toolName: event.toolName,
      // Tool arguments arrive as parsed JSON.
      toolArguments: event.input as ClassificationTaskContext['toolArguments'],
      ...(document ? { formulaTextLayers: getFormulaTextLayers(document) } : {}),
    }

    // Sections are always split (figure context needs them), but only batched if text is classified.
    let batches: OutputBatch[] = []
    const textChars = textBuffer.reduce((sum, item) => sum + item.text.length, 0)
    if (textChars >= config.thresholdChars && sections.length > 0) {
      try {
        batches = batchSections(
          sections,
          session.maxBatchTokens,
          estimateBaseTokens(context),
          (section) => estimateSectionTokens(section, context)
        )
      } catch (error) {
        // Only when the base (goal, tool arguments) leaves no room: pass the output through.
        ctx.ui.notify(`out-classify skipped this output: ${(error as Error).message}`, 'warning')
        return document
          ? documentOutput(
              document,
              config.maxSectionChars,
              await transcribeKeptFormulas(document, getFormulasFromDocument(document), ctx),
              readFooter,
              clearDetails
            )
          : undefined
      }
    }

    // Figures (documents) or non-document images, never both. Figures carry their caption, or without
    // one the text of their linking section (with its formula text layers); other images are judged by
    // the goal only.
    const images: ImageToClassify[] = document
      ? figures.map((figure) => ({
          id: figure.id,
          image: figure.image,
          caption:
            figure.caption ||
            (figure.context && withFormulaTextLayers(figure.context, context.formulaTextLayers)),
        }))
      : imageBuffer.map((image) => ({ id: image.id, image: image.block }))

    // Text and images in parallel; a part below its threshold sends nothing. Failures come back as
    // "unclassified"; only cancellation (Esc) throws.
    let textError: unknown
    let imageError: unknown
    let textResults: ClassifierResults
    let imageResults: ClassifierResults
    try {
      ;[textResults, imageResults] = await Promise.all([
        classifyTextBatches(batches, context, session.client, ctx.signal, (error) => {
          textError ??= error
        }),
        classifyImages(
          images.length >= config.thresholdImages ? images : [],
          context,
          session.client,
          ctx.signal,
          (error) => {
            imageError ??= error
          }
        ),
      ])
    } catch {
      // Cancelled (Esc): no further model calls, formulas stay images.
      return document
        ? documentOutput(document, config.maxSectionChars, new Map(), readFooter, clearDetails)
        : undefined
    }

    const unclassifiedSections = [...textResults.values()].filter(
      (result) => result === 'unclassified'
    ).length
    if (unclassifiedSections > 0) {
      ctx.ui.notify(
        `out-classify: ${unclassifiedSections} of ${textResults.size} sections could not be classified ` +
          `(${(textError as Error)?.message ?? 'unknown error'}).`,
        'warning'
      )
    }
    const unclassifiedImages = [...imageResults.values()].filter(
      (result) => result === 'unclassified'
    ).length
    if (unclassifiedImages > 0) {
      ctx.ui.notify(
        `out-classify: ${unclassifiedImages} of ${imageResults.size} images could not be classified ` +
          `(${(imageError as Error)?.message ?? 'animated or multi-page'}).`,
        'warning'
      )
    }

    // One map for the reconstruction: results.get(section.id), results.get(image.id), results.get(figure.id).
    const results: ClassifierResults = new Map([...textResults, ...imageResults])

    // Nothing removed or unclassified: the original output passes through unchanged (documents still
    // need their extracted content).
    const changed = [...results.values()].some(
      (result) => result === 'discard' || result === 'unclassified'
    )
    // Batched sections carry the IDs in results (split pieces have their own); unbatched text is kept.
    const classifiedSections =
      batches.length > 0 ? batches.flatMap((batch) => batch.sections) : sections
    const formulaText = document
      ? await transcribeKeptFormulas(
          document,
          keptFormulas(document.figures, classifiedSections, results),
          ctx
        )
      : new Map<string, string>()
    if (!changed) {
      return document
        ? documentOutput(document, config.maxSectionChars, formulaText, readFooter, clearDetails)
        : undefined
    }
    const readOffset =
      event.toolName === 'read' && typeof event.input.offset === 'number' ? event.input.offset : 1
    // Only content (what the agent sees) is filtered. structuredContent goes to scripts and is passed
    // on unchanged (documents: the extracted Markdown, not the raw file); returning content without
    // it would drop it.
    return {
      structuredContent: document
        ? documentStructuredOutput(document, formulaText)
        : event.structuredContent,
      content: [
        ...reconstruct({
          sections: classifiedSections,
          results,
          document,
          images: imageBuffer,
          readOffset,
          formulaText,
        }),
        ...(readFooter ? [{ type: 'text' as const, text: readFooter }] : []),
      ],
      ...(document && clearDetails ? { details: {} } : {}),
      ...(document ? { isError: false } : {}),
    }
  })

  return () => session !== undefined
}
