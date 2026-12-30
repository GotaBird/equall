import { parserNotice } from './utils/parsers.js'
import { resolve } from 'node:path'
import { discoverFiles, fileTypeForPath, sanitizeVirtualPath, type UnreadFile } from './discover.js'
import { getAvailableScanners } from './scanners/index.js'
import { computeScanResult } from './scoring/score.js'
import { computeCoverage, honestTestedCriteria, withUncheckedFiles } from './coverage.js'
import { computeConformance } from './conformance/index.js'
import { computeConfidenceFlags } from './confidence/index.js'
import { getCriteriaForStandardLevel } from './wcag-catalog.js'
import { identified } from './utils/fingerprint.js'
import { errorText } from './utils/error-text.js'
import { countOutOfTime, fileLimitText, neverStarted, OVER_LIMIT_REASON, startTimeLimit, TIME_LIMIT_MS } from './utils/limits.js'
import { trimCommentEnd } from './utils/text-trim.js'
import { isDocumentUnit } from './utils/html-extract.js'
import { clearVueTemplateCache, hasNonHtmlTemplate, vueTemplateParseFailed, vueRawTextSwallow } from './utils/vue-template.js'
import { clearCommentCache } from './utils/js-comments.js'
import { clearJsxMarkupCache, jsxMarkup } from './utils/jsx-markup.js'
import { partitionPageLevelIssues, summarizeReclassified } from './rules/page-level.js'
import { mergeCrossEngineDuplicates } from './rules/equivalence.js'
import { detectRoutes, type RouteDetection } from './routes.js'
import type { ConfidenceFlag, ScanContext, ScanOptions, ScanResult, ScannerInfo, EquallIssue, IgnoreSource, WcagLevel, WcagStandard, FileEntry, UncheckedFile } from './types.js'

// A single in-memory file: code provided directly instead of read from disk (T1.1).
export interface FileInput {
  path: string                       // Relative path (extension drives file-type detection)
  content: string                    // File content
}

export interface RunScanOptions {
  path?: string
  level?: WcagLevel
  standard?: WcagStandard             // WCAG version view — 'wcag22' (default) | 'wcag21'
  include?: string[]
  exclude?: string[]
  disableScanners?: string[]
  // In-memory input (T1.1): when provided, scan these buffers instead of discovering
  // files on disk. Unblocks the MCP (T1.4) and diff-aware scanning (T1.2).
  files?: FileInput[]
  // Keep every occurrence: skip the cross-engine merge and the dedup (step 5). For the diff
  // scan only, which compares base and head occurrence by occurrence and then merges and
  // dedups the result itself. Both steps fold findings (the merge only when it is 1:1, the
  // dedup on identical markup), so running them before the comparison hides copies and can
  // fire on one side only.
  keepOccurrences?: boolean
  // Leave out the files that are too large to be checked in a reasonable time, and stop starting
  // new files once the time limit is reached (default true). What is left out is in `unchecked`.
  limits?: boolean
  timeLimitMs?: number               // Default 10 minutes. Not used with `limits: false`
}

// Build FileEntry[] from caller-supplied buffers, mirroring what discoverFiles
// produces on disk. Paths are untrusted input → sanitized against traversal/absolute.
function buildFileEntries(inputs: FileInput[], rootPath: string): FileEntry[] {
  return inputs.map((input) => {
    const relativePath = sanitizeVirtualPath(input.path)
    return {
      path: relativePath,
      absolute_path: resolve(rootPath, relativePath),
      content: input.content,
      type: fileTypeForPath(relativePath),
    }
  })
}

// The alt advice, or none when it cannot be computed: it must never cost the user the scan.
function confidenceFlags(files: FileEntry[], diagnostics: string[]): ConfidenceFlag[] {
  try {
    return computeConfidenceFlags(files)
  } catch (error) {
    diagnostics.push(`[confidence] the image alt advice could not be computed: ${errorText(error)}`)
    return []
  }
}

// Always-attach the report fields on the empty-scan early returns, so EVERY ScanResult carries
// the shape the README's "Programmatic use" documents — coverage / criterion_conformance /
// standard / confidence_flags are present, never `undefined`. No scanners ran on these paths →
// coverage is all-manual and conformance all not_tested_manual; confidence still reads the files
// (advisories are independent of the engines).
function attachEmptyReport(result: ScanResult, files: FileEntry[], scanOptions: ScanOptions, diagnostics: string[], detection?: RouteDetection): ScanResult {
  const standard = scanOptions.standard ?? 'wcag22'
  const coverage = computeCoverage([], files)
  coverage.reclassified = []
  result.coverage = coverage
  result.criterion_conformance = computeConformance(scanOptions.wcag_level, standard, [], coverage)
  result.standard = standard
  result.confidence_flags = confidenceFlags(files, diagnostics)
  result.diagnostics = diagnostics
  result.unchecked = []
  result.scanner_failures = []
  result.summary.files_analysed = 0
  result.summary.ignored_by_source = {}
  // Tri-state (see ScanResult.routes): absent when detection was not attempted.
  if (detection) result.routes = detection.routes
  return result
}

export async function runScan(options: RunScanOptions = {}): Promise<ScanResult> {
  try {
    return await scan(options)
  } finally {
    // Parsed files are only shared within one scan: a long-lived host keeps none.
    clearVueTemplateCache()
    clearJsxMarkupCache()
    clearCommentCache()
  }
}

async function scan(options: RunScanOptions): Promise<ScanResult> {
  if (options.timeLimitMs !== undefined && !(Number.isFinite(options.timeLimitMs) && options.timeLimitMs >= 0)) {
    throw new Error(`Invalid timeLimitMs "${options.timeLimitMs}". Use a number of milliseconds, 0 or more, or \`limits: false\` for no limit.`)
  }
  const rootPath = resolve(options.path ?? process.cwd())
  const startTime = Date.now()

  const scanOptions: ScanOptions = {
    wcag_level: options.level ?? 'AA',
    standard: options.standard ?? 'wcag22',
    include_patterns: options.include ?? [],
    exclude_patterns: options.exclude ?? [],
  }

  // Non-fatal warnings collected during the scan (no scanners available, a scanner threw).
  // Returned on ScanResult.diagnostics instead of written to stderr — the CLI prints them;
  // a library / MCP consumer can capture them.
  const diagnostics: string[] = []

  // 1. Get files — from in-memory buffers (T1.1) or by discovering them on disk.
  const inMemory = options.files != null
  const unread: UnreadFile[] = []
  const limits = options.limits !== false
  const found = inMemory
    ? buildFileEntries(options.files!, rootPath)
    : await discoverFiles(rootPath, scanOptions, diagnostics, unread, limits)
  const files = !limits ? found : found.filter((file) => {
    const over = fileLimitText(file.content, file.type)
    if (over === null) return true
    unread.push({ path: file.path, type: file.type, reason: OVER_LIMIT_REASON })
    diagnostics.push(`[limits] ${file.path} was not checked: ${over}`)
    return false
  })

  // 1b. File-based route detection — disk mode only (a buffer has no project tree to
  // derive routes from). Runs BEFORE the early returns: a Pages-Router project of plain
  // .js files has zero scannable files yet real routes. Inert additive metadata — never
  // routed into the score, verdicts, or coverage (attached in step 15).
  const detection = inMemory ? undefined : await detectRoutes(rootPath)
  if (detection) {
    diagnostics.push(...detection.diagnostics)
  } else {
    diagnostics.push('[routes] skipped for in-memory input — no project tree to derive routes from.')
  }

  // A file that could not be read, or is over a limit, was still found: it counts, and is listed in `unchecked`.
  const fileCount = files.length + unread.length
  if (fileCount === 0) {
    const result = computeScanResult([], 0, [], Date.now() - startTime, scanOptions.wcag_level)
    return attachEmptyReport(result, files, scanOptions, diagnostics, detection)
  }

  // 2. Get available scanners (minus any the user disabled via CLI flag)
  const disabled = new Set(options.disableScanners ?? [])
  const scanners = (await getAvailableScanners()).filter(s => !disabled.has(s.name))
  if (scanners.length === 0) {
    diagnostics.push('No scanners available. Install axe-core and jsdom for HTML scanning.')
    const result = computeScanResult([], fileCount, [], Date.now() - startTime, scanOptions.wcag_level)
    return attachEmptyReport(result, files, scanOptions, diagnostics, detection)
  }

  // 3. Run all scanners in parallel
  // Scanners report what they could not analyse on the shared diagnostics list.
  const unchecked: UncheckedFile[] = []
  const recorded: NonNullable<ScanContext['analysed']> = []
  const scanContext: ScanContext = { root_path: rootPath, files, options: scanOptions, in_memory: inMemory, diagnostics, unchecked, analysed: recorded }
  if (limits) startTimeLimit(scanContext, options.timeLimitMs ?? TIME_LIMIT_MS)

  const scannerResults = await Promise.allSettled(
    scanners.map(async (scanner) => {
      const issues = await scanner.scan(scanContext)
      return {
        scanner,
        issues,
      }
    })
  )

  // 4. Aggregate results
  const allIssues: EquallIssue[] = []
  const scannersUsed: ScannerInfo[] = []
  const failedScanners = new Set<string>()

  for (const result of scannerResults) {
    if (result.status === 'fulfilled') {
      const { scanner, issues } = result.value
      allIssues.push(...issues)
      scannersUsed.push({
        name: scanner.name,
        version: scanner.version,
        rules_count: 0, // Could be enhanced per scanner
        // Findings a lint comment silenced are not counted here, as before they were reported.
        issues_found: issues.filter((i) => !isLintIgnored(i)).length,
      })
    } else {
      const name = scanners[scannerResults.indexOf(result)].name
      diagnostics.push(`[${name}] failed and did not run: ${errorText(result.reason, 120)}`)
      failedScanners.add(name)
    }
  }
  // A scanner that failed outright checked nothing: list the files it should have read.
  for (const scanner of scanners) {
    if (!failedScanners.has(scanner.name)) continue
    for (const file of files) {
      if (scanner.fileTypes.includes(file.type)) unchecked.push({ scanner: scanner.name, file_path: file.path, reason: 'analysis_error' })
    }
  }

  for (const scanner of scanners) {
    for (const file of unread) {
      if (scanner.fileTypes.includes(file.type)) unchecked.push({ scanner: scanner.name, file_path: file.path, reason: file.reason })
    }
  }

  // What the others say they analysed. A file read by a fallback is both analysed and `unchecked`.
  const analysed = recorded.filter((a) => !failedScanners.has(a.scanner))
  const analysing = new Set(analysed.map((a) => a.scanner))

  // Past the time limit, a file no scanner started is not read by the steps below either.
  const started = files.filter((f) => !neverStarted(scanContext, f.path))

  // 4b. Vue files the template parser could not read were extracted by the first-template
  // fallback, which can miss part of the markup: never present them as fully checked.
  const vueReaders = scannersUsed.map((s) => s.name).filter((name) => scanners.find((sc) => sc.name === name)?.fileTypes.includes('vue'))
  for (const file of started) {
    if (file.type !== 'vue' || !vueTemplateParseFailed(file.content)) continue
    // A template in another language is not read at all: that is a skip, not a failure.
    const skipped = hasNonHtmlTemplate(file.content)
    for (const scanner of vueReaders) unchecked.push({ scanner, file_path: file.path, reason: skipped ? 'language_skipped' : 'parse_error' })
    diagnostics.push(skipped
      ? `[vue] ${file.path} skipped: its template is not written in HTML`
      : `[vue] ${file.path}: the template could not be parsed; it was read with a fallback that may miss part of the markup`)
  }
  for (const file of started) {
    if (file.type === 'vue' && vueReaders.includes('axe-core') && vueRawTextSwallow(file.content)) {
      diagnostics.push(`[vue] ${file.path}: a self-closing raw-text element (e.g. <textarea />) makes the markup after it unreadable to axe-core; write its end tag to have it checked`)
    }
  }

  // Same for JSX files: the fallback only sees the first returned markup.
  for (const file of started) {
    if ((file.type !== 'jsx' && file.type !== 'tsx') || !file.content.includes('<') || jsxMarkup(file.content, file.type) !== null) continue
    // axe-core is the only one that reads this markup; the lint scanner reports its own errors.
    if (!scannersUsed.some((s) => s.name === 'axe-core')) break
    unchecked.push({ scanner: 'axe-core', file_path: file.path, reason: 'parse_error' })
    diagnostics.push(`[jsx] ${file.path}: the file could not be parsed; it was read with a fallback that may miss part of the markup`)
  }

  // 5. Merge cross-engine duplicates (rule-equivalence table, conservative 1:1 —
  // see rules/equivalence.ts), then deduplicate within engines (same file + same
  // rule + same line = one issue). Both run before fingerprinting, so surviving
  // issues keep the identity they would have had anyway.
  // Findings a lint comment silenced stay out of the cross-engine merge (foldOccurrences).
  const deduped = options.keepOccurrences ? allIssues : foldOccurrences(allIssues)

  // 5b. Reclassify page-level rules on fragment units — engine-agnostic
  // post-filter, after dedup (honest counts) and before ignores (an equall-ignore on a
  // reclassified issue is a harmless no-op, ignored_count stays meaningful). Reclassified
  // issues leave `issues` entirely and surface in coverage.reclassified (step 10).
  const fragmentByPath = new Map(started.map((f) => [f.path, !isDocumentUnit(f.content, f.type)]))
  const { kept, reclassified } = partitionPageLevelIssues(
    deduped,
    (path) => fragmentByPath.get(path) ?? true // unknown path → conservative: fragment
  )

  // 6. Apply equall-ignore comments
  const { active, ignored } = applyIgnoreComments(kept, files)

  // 6b. Review-only findings (static analysis cannot confirm them — see axe-scanner) are
  // reported but never counted: they stay out of the score, the summary counts and the
  // conformance failures. Split AFTER dedup and ignores, so which issue survives and what it
  // is called (its fingerprint) is exactly what it would have been without the flag.
  const counted = active.filter((i) => !i.review_only)
  const reviewOnly = active.filter((i) => i.review_only)

  // 7. Merge coverage from all active scanners.
  // criteria_covered is the CAPABLE union — it still feeds POUR scoring in score.ts and
  // is stored as-is; never route honest coverage into the score.
  const criteriaCovered = [...new Set(scanners.flatMap(s => s.coveredCriteria))].sort()

  // Total criteria for the selected standard + level — derived from the catalog (single
  // source of truth); never hardcoded. 2.2: A=31/AA=55/AAA=86 · 2.1: A=30/AA=50/AAA=78.
  const criteriaTotal = getCriteriaForStandardLevel(scanOptions.standard ?? 'wcag22', scanOptions.wcag_level).length

  // 7b. Honest coverage (T1.3) — exercised criteria only, never "capable" as "tested".
  // Computed BEFORE scoring so the genuinely-exercised set feeds the honest
  // criteria_tested + POUR n/a gating. The reclassified summary is what honestTestedCriteria
  // subtracts (page-level rules that can't be verified on a fragment).
  // `unchecked` is complete here: every file a scanner could not read is already in it.
  const ifAllChecked = computeCoverage(scanners, files, failedScanners, analysing)
  const coverage = withUncheckedFiles(ifAllChecked, unchecked, scanners)
  const notFullyChecked = new Set(ifAllChecked.auto_criteria.filter((c) => !coverage.auto_criteria.includes(c)))
  coverage.reclassified = summarizeReclassified(reclassified)
  const exercised = honestTestedCriteria(coverage, coverage.reclassified)

  // 8. Compute score (only counted issues affect scoring: not ignored, not review-only). `exercised` drives the honest
  // criteria_tested and the POUR n/a gating; `criteriaCovered` stays the stored capable union.
  const durationMs = Date.now() - startTime
  const result = computeScanResult(counted, fileCount, scannersUsed, durationMs, scanOptions.wcag_level, criteriaCovered, criteriaTotal, exercised)

  // 9. Attach stable fingerprints — identity for diff-aware scanning.
  // Metadata only: does not affect scoring (computed above from `active`).
  const withFingerprint = (list: EquallIssue[]): EquallIssue[] =>
    list.map(identified)

  // Include ignored issues in output for transparency, update count
  // Each group in a stable order (file, position, rule, identity), so the same code always
  // produces the same JSON, whatever order the scanners finished in.
  const inStableOrder = (list: EquallIssue[]) => withFingerprint(list).sort(compareIssues)
  const activeFingerprinted = inStableOrder(counted)
  result.issues = [...activeFingerprinted, ...inStableOrder(reviewOnly), ...inStableOrder(ignored)]
  result.summary.ignored_count = ignored.length
  result.summary.ignored_by_source = countIgnoredBySource(ignored)

  // 10. Attach the honest coverage report computed above.
  // Always attached ([] when none) so the emitted JSON shape stays stable.
  result.coverage = coverage

  // 11. Per-criterion conformance — the audit report backbone. Pure derivation from
  // the fingerprinted active issues × coverage; `evidence` reuses the fingerprints attached
  // above. Same additive-attach pattern as coverage (absent on the early-return paths).
  // Pass ALL issues (active + ignored) so conformance can count accepted_exceptions per criterion;
  // it re-filters to active for the failing set, so the ignored ones never become failures.
  result.criterion_conformance = computeConformance(scanOptions.wcag_level, scanOptions.standard ?? 'wcag22', result.issues, coverage, notFullyChecked)

  // 12. Stamp the standard the conformance view was rendered against.
  result.standard = scanOptions.standard ?? 'wcag22'

  // 13. Alt-quality confidence flags — an ADVISORY over the raw file contents. Runs
  // after the score + verdicts and only reads the files, so it cannot alter any of them. Always
  // attached ([] when none) for a stable JSON shape.
  result.confidence_flags = confidenceFlags(started, diagnostics)

  const late = countOutOfTime(scanContext)
  if (late > 0) diagnostics.push(`[limits] the time limit was reached: ${late} ${late === 1 ? 'file was' : 'files were'} not fully checked`)

  const notice = parserNotice()
  if (notice) diagnostics.push(notice)
  // An empty file holds nothing to check: no finding can be missing from it, so it is not
  // `unchecked`, but no scanner counts it as analysed either.
  for (const file of files) {
    if (file.content.trim() === '') diagnostics.push(`[scan] ${file.path} is empty: nothing to check`)
  }

  // 14. Non-fatal scan warnings — returned on the result, never written to the host's stderr.
  // Scanners run in parallel and push as they go: sort for a stable output.
  result.diagnostics = [...diagnostics].sort()
  result.unchecked = [...unchecked].sort((a, b) =>
    a.file_path.localeCompare(b.file_path) || a.scanner.localeCompare(b.scanner) || a.reason.localeCompare(b.reason))

  // 14b. What was really analysed, for the gates: how many files at least one scanner read, and
  // which scanners could read none of theirs. A file skipped for its language is not a failure.
  result.summary.files_analysed = new Set(analysed.map((a) => a.file_path)).size
  // Neither is a file without any markup: there was nothing in it to find. Nor one that could not
  // be read: the scanner never had it.
  const notItsFault = new Set([...files.filter((f) => !f.content.includes('<')), ...unread].map((f) => f.path))
  result.scanner_failures = scanners
    .filter((s) => failedScanners.has(s.name)
      || (!analysing.has(s.name) && unchecked.some((u) => u.scanner === s.name && u.reason !== 'language_skipped' && !notItsFault.has(u.file_path))))
    .map((s) => s.name)
    .sort()

  // 15. File-based routes — the additive inventory detected in step 1b. Tri-state (see
  // ScanResult.routes): absent when detection was not attempted (in-memory input), []
  // when the tree had no supported routing. Never routed into the score, verdicts, or
  // coverage.
  if (detection) result.routes = detection.routes

  return result
}

// Stable order for issues: file, line, column, rule, then fingerprint as the final tiebreak.
function compareIssues(a: EquallIssue, b: EquallIssue): number {
  return a.file_path.localeCompare(b.file_path)
    || (a.line ?? -1) - (b.line ?? -1)
    || (a.column ?? -1) - (b.column ?? -1)
    || a.scanner_rule_id.localeCompare(b.scanner_rule_id)
    || (a.fingerprint ?? '').localeCompare(b.fingerprint ?? '')
}

// Scan a single in-memory file (T1.1). Thin wrapper over runScan's buffer path —
// the entry point the MCP (T1.4) and diff-aware scanning (T1.2) build on.
export function scanBuffer(
  content: string,
  filename: string,
  options: Omit<RunScanOptions, 'files' | 'path'> = {}
): Promise<ScanResult> {
  return runScan({ ...options, files: [{ path: filename, content }] })
}

// Ignored issues per source, for ScanSummary.ignored_by_source (a source with none is absent).
export function countIgnoredBySource(ignored: EquallIssue[]): Partial<Record<IgnoreSource, number>> {
  const counts: Partial<Record<IgnoreSource, number>> = {}
  for (const issue of ignored) {
    const source = issue.ignore_source ?? 'equall-ignore'
    counts[source] = (counts[source] ?? 0) + 1
  }
  return counts
}

export const isLintIgnored = (issue: EquallIssue) =>
  issue.ignored === true && (issue.ignore_source === 'lint-directive' || issue.ignore_source === 'lint-config')

// Fold raw occurrences the way a full scan does: cross-engine merge, then within-engine dedup.
// A finding a lint comment silenced is kept out of the merge: the comment addresses the linter
// only, so the axe finding of the same defect must stay counted, not be absorbed into an ignored
// survivor. Silenced findings are deduplicated among themselves.
export function foldOccurrences(issues: EquallIssue[]): EquallIssue[] {
  const silenced = issues.filter(isLintIgnored)
  const rest = issues.filter((i) => !isLintIgnored(i))
  return [...deduplicateIssues(mergeCrossEngineDuplicates(rest)), ...deduplicateIssues(silenced)]
}

// An equall-ignore-next-line comment: the rule it names, or null when it covers every rule.
type NextLineDirective = { ruleId: string | null }

function nextLineDirective(line: string): NextLineDirective | null {
  if (!line.includes('equall-ignore-next-line')) return null
  // Strip comment closing tokens (-->, */, */}) before matching
  const match = trimCommentEnd(line).match(/equall-ignore-next-line\s+([\w\-/.]+)/)
  return { ruleId: match ? match[1] : null }
}

// Apply equall-ignore comments to suppress known false positives.
// Issues with ignored: true are excluded from scoring but included in JSON output.
// An issue a scanner already reported as ignored (a lint directive) passes through unchanged:
// when both comments cover it, its source stays the lint one.
export function applyIgnoreComments(
  issues: EquallIssue[],
  files: FileEntry[]
): { active: EquallIssue[]; ignored: EquallIssue[] } {
  // Build a map of file contents for quick lookup
  const fileContentMap = new Map<string, string[]>()
  for (const file of files) {
    const lines = file.content.split('\n')
    fileContentMap.set(file.path, lines)
  }

  // Check which files have equall-ignore-file in the first 5 lines
  const ignoredFiles = new Set<string>()
  for (const [filePath, lines] of fileContentMap) {
    const header = lines.slice(0, 5)
    if (header.some(line => line.includes('equall-ignore-file'))) {
      ignoredFiles.add(filePath)
    }
  }

  // What each line that precedes a finding says, read once however many findings follow it.
  const directives = new Map<string[], Map<number, NextLineDirective | null>>()
  const directiveAt = (lines: string[], index: number): NextLineDirective | null => {
    let known = directives.get(lines)
    if (!known) directives.set(lines, (known = new Map()))
    let directive = known.get(index)
    if (directive === undefined) known.set(index, (directive = nextLineDirective(lines[index] ?? '')))
    return directive
  }

  const active: EquallIssue[] = []
  const ignored: EquallIssue[] = []

  for (const issue of issues) {
    if (issue.ignored) {
      ignored.push(issue)
      continue
    }

    // File-level ignore
    if (ignoredFiles.has(issue.file_path)) {
      ignored.push({ ...issue, ignored: true, ignore_source: 'equall-ignore' })
      continue
    }

    // Line-level ignore (only if issue has a line number). axe-core findings are left out
    // on purpose: their source line is derived and only set when certain, so an ignore
    // comment's effect would depend on whether the line could be found. Their handling is
    // unchanged (file-level ignores still apply).
    if (issue.line != null && issue.line > 1 && issue.scanner !== 'axe-core') {
      const lines = fileContentMap.get(issue.file_path)
      if (lines) {
        const directive = directiveAt(lines, issue.line - 2) // -2 because lines are 0-indexed in array
        // No rule-id = ignore all issues on that line; otherwise only if the rule-id matches
        if (directive && (directive.ruleId === null || directive.ruleId === issue.scanner_rule_id)) {
          ignored.push({ ...issue, ignored: true, ignore_source: 'equall-ignore' })
          continue
        }
      }
    }

    active.push(issue)
  }

  return { active, ignored }
}

// Deduplicate issues from multiple scanners that flag the same problem.
// Two issues are considered duplicates if they target the same file, same WCAG criteria,
// and same location (line or HTML element).
export function deduplicateIssues(issues: EquallIssue[]): EquallIssue[] {
  const seen = new Set<string>()
  const result: EquallIssue[] = []

  for (const issue of issues) {
    // Sort criteria so ["4.1.2", "2.4.4"] and ["2.4.4", "4.1.2"] produce the same key
    const sortedCriteria = [...issue.wcag_criteria].sort().join(',')

    // Location: line+column for line-reporting engines (ESLint). axe-core findings always
    // key on their markup snippet, even when they carry a source line: the line is derived
    // display metadata (see utils/source-location.ts), and keying on it would split findings
    // this dedup has always folded together — changing counts and scores.
    const location = issue.line != null && issue.scanner !== 'axe-core'
      ? `L${issue.line}:${issue.column ?? 0}`
      : issue.html_snippet?.slice(0, 80) ?? 'no-loc'

    const key = `${issue.file_path}|${sortedCriteria}|${location}`

    if (!seen.has(key)) {
      seen.add(key)
      result.push(issue)
    }
  }

  return result
}
