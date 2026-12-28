import axeModule from 'axe-core'
import { Script } from 'node:vm'
import { JSDOM, VirtualConsole } from 'jsdom'
import type {
  ScannerAdapter,
  ScanContext,
  EquallIssue,
  Severity,
  PourPrinciple,
  WcagLevel,
  FileType,
} from '../types.js'
import { errorText } from '../utils/error-text.js'
import { SOURCE_OFFSET_MARKER } from '../utils/vue-template.js'
import { extractHtml, wrapFragment, FRAGMENT_PREFIX } from '../utils/html-extract.js'
import { withoutIdScopes } from '../utils/jsx-markup.js'
import { COMPONENT_MARKER, DYNAMIC_MARKER_PREFIX } from '../utils/markers.js'
import { ComponentSource, LineIndex, domSignatureCounts, elementSignature, locateHtmlElement, type SourceLocation } from '../utils/source-location.js'

// axe-core compiled once per process, then run in each document's own VM context.
let axeScript: Script | undefined

const axe = (axeModule as any).default ?? axeModule

// --- console.error filter ------------------------------------------------------------------
// jsdom reports browser APIs it does not implement (canvas, etc.) as errors; they say nothing
// about the scanned file, so they are dropped while a document is being analysed. The filter
// is process-wide state: it is installed when the first document starts and removed when the
// last one ends, so overlapping scans share one filter and the host gets its own function
// back. If the host replaced console.error meanwhile, its replacement is left in place.
let consoleFilterUsers = 0
let hostConsoleError: typeof console.error | undefined
let consoleFilter: typeof console.error | undefined

function acquireConsoleFilter(): void {
  if (consoleFilterUsers++ > 0) return
  const host = console.error
  hostConsoleError = host
  consoleFilter = (...args: unknown[]) => {
    const msg = String(args[0] ?? '')
    if (msg.includes('Not implemented') || msg.includes('HTMLCanvasElement')) return
    host.apply(console, args)
  }
  console.error = consoleFilter
}

function releaseConsoleFilter(): void {
  if (--consoleFilterUsers > 0) return
  if (console.error === consoleFilter && hostConsoleError) console.error = hostConsoleError
  consoleFilter = undefined
  hostConsoleError = undefined
}

// For tests: how many documents currently hold the filter.
export function activeConsoleFilterUsers(): number {
  return consoleFilterUsers
}

// --- Review-only findings on component source -------------------------------------------
// On jsx/tsx/vue/svelte/astro, axe runs on markup RECONSTRUCTED from source, not on a
// rendered DOM. Measured on a labelled corpus and on real repositories, most of its findings
// there are false positives: props spread into an element, children produced by .map(),
// dynamic attributes the extractor has to drop, components read as native tags. Removing
// those findings would also lose a few real defects that only axe sees, so instead they stay
// in the output with their fingerprint unchanged, flagged `review_only` (never counted).
// A finding stays COUNTED on component source only when both hold:
//   - its rule is an element-level naming rule that the static markup can decide, and
//   - the element carries nothing the static markup cannot see (see isUnverifiableElement).
// Plain .html is real markup, so its findings are counted, except for the rules below.
const COMPONENT_COUNTED_RULES = new Set([
  'image-alt', 'input-image-alt', 'area-alt', 'object-alt', 'svg-img-alt', 'role-img-alt',
  'button-name', 'input-button-name', 'link-name', 'label', 'select-name', 'frame-title',
  // Counted only when the <li> sits under a literal, non-component parent (checked below).
  'listitem',
])

// Rules whose verdict depends on what the page's own stylesheets hide, which are not loaded.
// Focusable content inside aria-hidden="true" is correct when a stylesheet hides it, as in a
// closed modal or menu, so the finding is review-only on every file type.
const STYLESHEET_DEPENDENT_RULES = new Set(['aria-hidden-focus'])

const REVIEW_REASON_STYLESHEET = 'This is a failure only if the content is visible: a stylesheet may hide it, and stylesheets are not loaded. Check the rendered page.'
const REVIEW_REASON_RULE = 'This rule needs the rendered page; on component source axe only sees a reconstruction of the markup.'
const REVIEW_REASON_ELEMENT = 'The element depends on props, runtime expressions or a component, which static analysis cannot see.'

// Bindings that cannot change an element's accessible name, role or label association:
// an element carrying only these is still fully decidable for the naming rules.
const NAME_NEUTRAL_BINDING = /^(on[a-z].*|class|classname|style|key|ref|src|href|value|checked|disabled|v-model.*|v-for|v-if|v-else-if|v-else|v-show|v-on:.*|@.*|:class|:style|:key|:src|:href|:value|v-bind:class|v-bind:style|v-bind:key)$/

// Does this element carry something the static markup cannot see? A component tag, a
// neutralized dynamic attribute that could affect the name, a spread, a Vue binding, or the
// residue of an expression the extractor could not neutralize.
function isUnverifiableElement(el: Element): boolean {
  for (const a of Array.from(el.attributes)) {
    const n = a.name
    if (n === COMPONENT_MARKER) return true
    if (n.startsWith(DYNAMIC_MARKER_PREFIX)) {
      if (!NAME_NEUTRAL_BINDING.test(n.slice(DYNAMIC_MARKER_PREFIX.length))) return true
      continue
    }
    if (n.startsWith('{')) return true // spread {...props}
    if (a.value.includes('{') || /[<>()'"`]/.test(n)) return true // unneutralized residue
    if (NAME_NEUTRAL_BINDING.test(n)) continue
    if (n.includes('{') || n.startsWith(':') || n.startsWith('v-bind')) return true
  }
  return false
}

// axe-core WCAG tag format: "wcag111" → "1.1.1", "wcag2a" → level A, etc.
// WCAG criterion numbers follow the pattern: Principle(1-4).Guideline(single digit).SC(1+ digits)
// So "wcag2411" = Principle 2, Guideline 4, SC 11 → "2.4.11"
// This is unambiguous because principles are always 1-4 and guidelines are single-digit.
function parseWcagTags(tags: string[]): {
  criteria: string[]
  level: WcagLevel | null
  pour: PourPrinciple | null
} {
  const criteria: string[] = []
  let level: WcagLevel | null = null
  let pour: PourPrinciple | null = null

  for (const tag of tags) {
    // Match criterion tags like "wcag111", "wcag143", "wcag2411"
    // Format: wcag + principle(1-4) + guideline(1 digit) + SC(1+ digits)
    const criterionMatch = tag.match(/^wcag([1-4])(\d)(\d+)$/)
    if (criterionMatch) {
      criteria.push(`${criterionMatch[1]}.${criterionMatch[2]}.${criterionMatch[3]}`)
      continue
    }

    // Match level tags
    if (tag === 'wcag2a' || tag === 'wcag21a' || tag === 'wcag22a') level = 'A'
    else if (tag === 'wcag2aa' || tag === 'wcag21aa' || tag === 'wcag22aa') level = 'AA'
    else if (tag === 'wcag2aaa' || tag === 'wcag21aaa' || tag === 'wcag22aaa') level = 'AAA'

    // POUR categories from axe tags
    if (tag === 'cat.text-alternatives' || tag === 'cat.color' || tag === 'cat.sensory-and-visual-cues' || tag === 'cat.time-and-media' || tag === 'cat.tables' || tag === 'cat.forms') {
      pour = pour ?? 'perceivable'
    }
    if (tag === 'cat.keyboard' || tag === 'cat.navigation' || tag === 'cat.time-and-media') {
      pour = pour ?? 'operable'
    }
    if (tag === 'cat.language' || tag === 'cat.parsing' || tag === 'cat.forms') {
      pour = pour ?? 'understandable'
    }
    if (tag === 'cat.name-role-value' || tag === 'cat.structure' || tag === 'cat.aria') {
      pour = pour ?? 'robust'
    }
  }

  return { criteria, level, pour }
}

// Map axe impact to Equall severity
function mapSeverity(impact: string | undefined): Severity {
  switch (impact) {
    case 'critical': return 'critical'
    case 'serious': return 'serious'
    case 'moderate': return 'moderate'
    case 'minor': return 'minor'
    default: return 'moderate'
  }
}

// Derive POUR from WCAG criterion number
function pourFromCriterion(criterion: string): PourPrinciple | null {
  const principle = criterion.charAt(0)
  switch (principle) {
    case '1': return 'perceivable'
    case '2': return 'operable'
    case '3': return 'understandable'
    case '4': return 'robust'
    default: return null
  }
}

// The extraction's markers, where the parser read them as text.
const TEXT_MARKERS = / data-eq-[\w:.-]+="\d*"/g

export class AxeScanner implements ScannerAdapter {
  name = 'axe-core'
  version = ''
  fileTypes: FileType[] = ['html', 'jsx', 'tsx', 'vue', 'astro', 'svelte']
  // Criteria whose rules run but cannot conclude without a rendered layout, so they are
  // never reported as automatically tested (verdict: needs the rendered/assisted check):
  // - 1.4.3: contrast rules are disabled below (they need real rendering)
  // - 1.4.1: link-in-text-block is always "inapplicable" under jsdom (no computed styles)
  // - 2.5.8: target-size "passes" any size under jsdom (no layout: a 10×10px button passes)
  // Same for 3.3.2: its only rule, form-field-multiple-labels, looks for a field with several
  // labels, not for a field without one. It never concludes either (always "incomplete"), so no
  // axe rule can fail 3.3.2 today.
  partialCriteria = ['1.4.3', '1.4.1', '2.5.8', '3.3.2']
  // Only criteria with at least one rule that actually runs under this configuration.
  // Not listed although axe tags them: 1.2.1 (audio-caption is deprecated and never runs),
  // 1.3.4 (css-orientation-lock) and 2.5.3 (label-content-name-mismatch) are experimental
  // rules outside the run tags — claiming them would report untested criteria as tested.
  coveredCriteria = [
    '1.1.1', '1.2.2', '1.3.1', '1.3.5',
    '1.4.1', '1.4.2', '1.4.3', '1.4.4', '1.4.12',
    '2.1.1', '2.1.3', '2.2.1', '2.2.2', '2.4.1', '2.4.2', '2.4.4',
    '2.5.8',
    '3.1.1', '3.1.2', '3.3.2',
    '4.1.2',
  ]

  async isAvailable(): Promise<boolean> {
    return true
  }

  async scan(context: ScanContext): Promise<EquallIssue[]> {
    this.version = axe.version ?? 'unknown'

    // Read exactly the file types declared in `fileTypes` (the single source that coverage
    // also relies on), never a separate hardcoded list.
    const htmlFiles = context.files.filter((f) => this.fileTypes.includes(f.type))

    // Only scan files that actually contain renderable HTML.
    const scannableFiles = htmlFiles.filter((f) => {
      if (f.type === 'html') return true
      if (f.type === 'vue') return f.content.includes('<template')
      // Other component files: as soon as there is a tag. extractHtml keeps the markup only.
      return f.content.includes('<')
    })

    const allIssues: EquallIssue[] = []

    // Determine axe run tags based on target level
    const runTags = buildRunTags(context.options.wcag_level)


    for (const file of scannableFiles) {
      try {
        const componentSource = file.type !== 'html'
        const html = extractHtml(file.content, file.type, { markUnverifiable: componentSource })
        if (!html.trim()) continue

        const issues = await this.scanHtml(html, file.path, runTags, componentSource, file.content, file.type)
        allIssues.push(...issues)
        context.analysed?.push({ scanner: this.name, file_path: file.path })
      } catch (error) {
        // Skip files that fail — never crash the whole scan, never pass silently: the file
        // was not checked by axe, and the result says so.
        context.unchecked?.push({ scanner: this.name, file_path: file.path, reason: 'analysis_error' })
        context.diagnostics?.push(`[axe-core] ${file.path} could not be analysed and was not checked by axe: ${errorText(error)}`)
      }
    }

    return allIssues
  }

  private async scanHtml(
    html: string,
    filePath: string,
    runTags: string[],
    componentSource = false,
    source = html,
    fileType: string = 'html',
  ): Promise<EquallIssue[]> {
    // Wrap fragment in a basic HTML document if needed
    const fullHtml = wrapFragment(html)

    acquireConsoleFilter()
    // Built inside the try, so the filter is released even when jsdom cannot build the page.
    let opened: JSDOM | undefined
    try {
      const dom = opened = new JSDOM(fullHtml, {
        runScripts: 'outside-only',
        pretendToBeVisual: true,
        virtualConsole: new VirtualConsole(),
        // Plain .html is parsed as written: keep the parser's node locations so findings can
        // point at their source line (see locateFinding).
        includeNodeLocations: !componentSource,
      })
      const document = dom.window.document

      // Component source: note the elements the static markup cannot fully see, then remove
      // every marker so the DOM axe inspects (and so every snippet and fingerprint) is exactly
      // the unmarked extraction.
      const unverifiable = new Set<Element>()
      // Vue: each element's exact offset in the source, read from the parser's marker.
      const sourceOffsets = new WeakMap<Element, number>()
      if (componentSource) {
        for (const el of Array.from(document.querySelectorAll('*'))) {
          // <slot>: the content (and so the accessible name) is supplied by the caller.
          if (isUnverifiableElement(el) || el.querySelector('slot')) unverifiable.add(el)
          for (const a of Array.from(el.attributes)) {
            if (a.name === SOURCE_OFFSET_MARKER) {
              const offset = Number(a.value)
              if (Number.isInteger(offset) && offset >= 0) sourceOffsets.set(el, offset)
              el.removeAttribute(a.name)
            } else if (a.name === COMPONENT_MARKER || a.name.startsWith(DYNAMIC_MARKER_PREFIX)) el.removeAttribute(a.name)
          }
          // Markup inside <textarea>, <script>… is text to the parser, markers included: an
          // offset left there would make a fingerprint depend on the position of the element.
          for (const child of Array.from(el.childNodes)) {
            if (child.nodeType === 3 && child.nodeValue?.includes('data-eq-')) child.nodeValue = child.nodeValue.replace(TEXT_MARKERS, '')
          }
        }
      }

      const results = await runAxe(dom, runTags)

      const issues: EquallIssue[] = []

      // Where each reported element sits in the source file (null when not certain). The
      // per-file and per-document indexes are built on the first finding, once.
      const prefixLength = fullHtml === html ? 0 : FRAGMENT_PREFIX.length
      let lineIndex: LineIndex | undefined
      let componentIndex: ComponentSource | undefined
      let domCounts: Map<string, number> | undefined
      const locate = (node: { target?: unknown[]; element?: unknown }): SourceLocation | null => {
        try {
          // Shadow DOM / iframe targets are arrays: not resolvable to a source tag.
          if (typeof node.target?.[0] !== 'string') return null
          const el = node.element as Element | undefined
          if (!el || el.ownerDocument !== document) return null
          if (!componentSource) {
            lineIndex ??= new LineIndex(source)
            return locateHtmlElement(dom.nodeLocation(el)?.startOffset, el.localName, source, prefixLength, lineIndex)
          }
          const offset = sourceOffsets.get(el)
          if (offset !== undefined) {
            lineIndex ??= new LineIndex(source)
            return lineIndex.locate(offset)
          }
          componentIndex ??= new ComponentSource(source, fileType)
          domCounts ??= domSignatureCounts(document)
          const signature = elementSignature(el)
          return componentIndex.locate(el.localName, signature, domCounts.get(`${el.localName}\u0000${signature}`) ?? 0)
        } catch {
          return null // a location is a convenience: never fail a finding over it
        }
      }

      for (const violation of results.violations) {
        const { criteria, level, pour } = parseWcagTags(violation.tags)
        const derivedPour = pour ?? (criteria[0] ? pourFromCriterion(criteria[0]) : null)

        for (const node of violation.nodes) {
          const reviewReason = STYLESHEET_DEPENDENT_RULES.has(violation.id)
            ? REVIEW_REASON_STYLESHEET
            : componentSource
              ? componentReviewReason(violation.id, node, document, unverifiable)
              : null
          const location = locate(node)
          issues.push({
            scanner: 'axe-core',
            scanner_rule_id: violation.id,
            wcag_criteria: criteria,
            wcag_level: level,
            pour: derivedPour,
            file_path: filePath,
            // axe reports DOM nodes, not source positions: the line is derived from the
            // source when it can be determined with certainty, null otherwise. Display
            // metadata only: the fingerprint and the dedup key never read it.
            line: location?.line ?? null,
            column: location?.column ?? null,
            html_snippet: node.html ? withoutIdScopes(node.html).slice(0, 200) : null,
            severity: mapSeverity(violation.impact),
            message: `${violation.help} (${violation.id})`,
            help_url: violation.helpUrl ?? null,
            suggestion: node.failureSummary ? withoutIdScopes(node.failureSummary) : null,
            ...(reviewReason ? { review_only: true, review_reason: reviewReason } : {}),
          })
        }
      }

      return issues
    } finally {
      opened?.window.close()
      releaseConsoleFilter()
    }
  }
}

// Run axe on a document that nothing edits any more. Exported for tests, not part of the API.
//
// A fresh axe-core is injected into THIS document's window (the injection pattern axe is
// designed for) rather than using the module instance. axe keeps global state and resets it
// after every run; eslint-plugin-jsx-a11y drives the same module instance internally
// (autocomplete-valid), so sharing it made axe throw on any JSX with autoComplete= and left
// jsx-a11y reading a torn-down window. Whether the two shared one instance depended on how the
// engine was loaded (from source they did; the bundled build ships two copies), so tests and
// the published CLI disagreed. One axe per document removes axe's shared state in every build,
// so concurrent scans in one process do not share an axe instance (the only other process-wide
// state, console.error, is handled by acquireConsoleFilter).
// It is injected through jsdom's VM context (its documented way to run code in the window),
// from one script compiled once, rather than by evaluating the source string.
export async function runAxe(dom: JSDOM, runTags: string[]) {
  freezeChildLists(dom)
  // jsdom has no layout, so nothing is ever at a point. Without this answer, axe's own fallback
  // throws, and every rule that asks loses its findings.
  Object.defineProperty(dom.window.Document.prototype, 'elementsFromPoint', { configurable: true, value: () => [] })
  axeScript ??= new Script(axe.source, { filename: 'axe-core.js' })
  axeScript.runInContext(dom.getInternalVMContext())
  const windowAxe = (dom.window as unknown as { axe: typeof axe }).axe
  windowAxe.configure({ rules: AXE_RULE_OVERRIDES })
  return windowAxe.run(dom.window.document.documentElement, {
    runOnly: {
      type: 'tag',
      values: runTags,
    },
    resultTypes: ['violations'],
    // Hand back each reported element itself (next to its selector), so locating it in
    // the source needs no selector lookup per finding.
    elementRef: true,
  })
}

// Make `children` return a plain array, built once per element, in this document's window.
// axe reads the children of an element's parent for each finding, and jsdom's live collection
// searches the whole list by name on every property read: with many findings under one parent,
// those reads took nearly all of the scan time. Safe only while no element is added, removed or
// moved under a parent whose list has been read, until the last selector is used: a stale list
// would give wrong selectors. The scanned scripts never run, and axe does not do it today;
// axe-large-files.test.ts fails if a later axe-core does.
function freezeChildLists(dom: JSDOM): void {
  const lists = new WeakMap<ParentNode, readonly Element[]>()
  for (const { prototype } of [dom.window.Element, dom.window.Document]) {
    Object.defineProperty(prototype, 'children', {
      configurable: true,
      enumerable: true,
      get(this: ParentNode): readonly Element[] {
        let list = lists.get(this)
        if (!list) {
          const found: Element[] = []
          for (let el = this.firstElementChild; el; el = el.nextElementSibling) found.push(el)
          list = Object.freeze(found) // shared by every reader
          lists.set(this, list)
        }
        return list
      },
    })
  }
}

// Why a finding on component source cannot be confirmed statically, or null when it can.
function componentReviewReason(
  ruleId: string,
  node: { target?: unknown[] },
  document: Document,
  unverifiable: Set<Element>,
): string | null {
  if (!COMPONENT_COUNTED_RULES.has(ruleId)) return REVIEW_REASON_RULE
  const selector = node.target?.[0]
  const el = typeof selector === 'string' ? document.querySelector(selector) : null
  if (el && unverifiable.has(el)) return REVIEW_REASON_ELEMENT
  if (ruleId === 'listitem') {
    const parent = el?.parentElement
    if (!parent || parent.tagName === 'BODY' || unverifiable.has(parent)) return REVIEW_REASON_ELEMENT
  }
  return null
}

// Contrast needs real rendering (computed colors, layout, backgrounds): disabled here, and
// declared partial (1.4.3) so it is never reported as tested.
const AXE_RULE_OVERRIDES = [
  { id: 'color-contrast', enabled: false },
  { id: 'color-contrast-enhanced', enabled: false },
]

// Build the tag filter for axe.run based on target WCAG level
function buildRunTags(level: WcagLevel): string[] {
  const tags = ['wcag2a', 'wcag21a', 'wcag22a']
  if (level === 'AA' || level === 'AAA') {
    tags.push('wcag2aa', 'wcag21aa', 'wcag22aa')
  }
  if (level === 'AAA') {
    tags.push('wcag2aaa', 'wcag21aaa', 'wcag22aaa')
  }
  // Always include best-practice for bonus value
  tags.push('best-practice')
  return tags
}
