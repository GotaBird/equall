// Unified issue format — all scanners normalize to this
export interface EquallIssue {
  // Source scanner
  scanner: string                    // 'axe-core' | 'eslint-jsx-a11y' | 'html-validate' | ...
  scanner_rule_id: string            // Original rule ID from the scanner

  // WCAG mapping
  wcag_criteria: string[]            // ['1.1.1', '4.1.2'] — can map to multiple criteria
  wcag_level: WcagLevel | null       // 'A' | 'AA' | 'AAA' | null if unknown
  pour: PourPrinciple | null         // 'perceivable' | 'operable' | 'understandable' | 'robust'

  // Location
  file_path: string
  line: number | null
  column: number | null
  html_snippet: string | null        // The offending HTML element

  // Content
  severity: Severity
  message: string
  help_url: string | null            // Link to documentation

  // Fix
  suggestion: string | null          // How to fix it

  // Suppression. An ignored issue is present in the code but not counted: excluded from the
  // score, the violation counts and the conformance failures. Its absence is never a fix.
  ignored?: boolean                  // true if suppressed by a comment in the scanned code
  ignore_source?: IgnoreSource       // set whenever `ignored` is true: which comment silenced it
  // The lint directive's justification (the text after `--`), as plain text: control
  // characters stripped, whitespace collapsed, capped at 500 characters. Absent when the
  // directive gives none, and for the `lint-config` and `equall-ignore` sources.
  ignore_reason?: string

  // Review-only: a finding static analysis cannot confirm (e.g. axe on markup reconstructed
  // from component source, on an element whose name or content depends on props, runtime
  // expressions or a component). Reported with its fingerprint unchanged for a human or agent
  // to check, but never counted as a failure: excluded from the score, the conformance
  // verdicts and the violation counts. Absent = a counted finding.
  review_only?: boolean
  review_reason?: string             // why it could not be confirmed (plain language)

  // Cross-engine merge (rules/equivalence.ts): fingerprints of the findings this issue
  // absorbed (the axe twin of a jsx-a11y finding). Present only on merged issues; never part
  // of the fingerprint. A consumer tracking issues by fingerprint uses it to tell that a
  // twin which reappears, then disappears again, was merged back rather than fixed.
  merged_fingerprints?: string[]

  // Stable identity — survives reformatting; see utils/fingerprint.ts.
  // Populated by runScan() after dedup; absent on raw scanner output.
  // Hash of file_path + scanner_rule_id + sorted criteria + normalized html_snippet.
  fingerprint?: string

  // Engines that independently confirmed this issue — populated only when equivalent
  // findings from different engines were merged (see rules/equivalence.ts). `scanner`
  // still names the surviving engine, so existing consumers are unaffected.
  scanners?: string[]
}

// What silenced an ignored issue:
// - `equall-ignore`: Equall's own comment (`equall-ignore-next-line`, `equall-ignore-file`);
// - `lint-directive`: an `eslint-disable*` comment naming the rule (or all rules);
// - `lint-config`: an inline rule configuration comment (`/* eslint jsx-a11y/<rule>: "off" */`).
// The lint sources are a fact of the code: when the comment goes, the issue comes back counted.
export type IgnoreSource = 'equall-ignore' | 'lint-directive' | 'lint-config'

export type WcagLevel = 'A' | 'AA' | 'AAA'
// The WCAG version the conformance VIEW is rendered against. `wcag22` (default) is
// Equall's identity; `wcag21` is the public-sector legal bar (WAD / EN 301 549). A view filter
// only — it never changes the score. See getCriteriaForStandardLevel in wcag-catalog.ts.
export type WcagStandard = 'wcag22' | 'wcag21'
export type PourPrinciple = 'perceivable' | 'operable' | 'understandable' | 'robust'
export type Severity = 'critical' | 'serious' | 'moderate' | 'minor'

// Scanner adapter interface — every scanner implements this
export interface ScannerAdapter {
  name: string
  version: string
  fileTypes: FileType[]                // File types this scanner consumes — drives honest
                                       // coverage: a scanner only counts if the scan had files
                                       // of one of these types (T1.3)
  coveredCriteria: string[]            // WCAG criteria this scanner is capable of testing
  partialCriteria?: string[]           // Criteria it only partially tests statically (e.g.
                                       // contrast disabled) → reported `partial`, never `auto`
  scan(context: ScanContext): Promise<EquallIssue[]>
  isAvailable(): Promise<boolean>     // Can this scanner run? (e.g., are deps installed?)
}

// Honest coverage (T1.3) — a criterion's real, exercised status on THIS scan.
// `auto`: genuinely tested (a scanner that received eligible files exercised it).
// `partial`: nominally covered but statically incomplete (e.g. contrast) → needs the rendered check.
// `manual`: a scanner is capable of it but received no eligible files here → verify another way.
export type CoverageStatus = 'auto' | 'partial' | 'manual'

export interface CriterionCoverage {
  criterion: string
  status: CoverageStatus
  scanners: string[]                   // scanners that exercised it (empty for `manual`)
}

// A page-level rule reclassified out of violations on a fragment scan.
// Honest coverage: named, counted, never silently dropped. Engine-agnostic shape —
// `scanner` is 'axe-core' today, but the suppression layer is designed for any engine.
export interface ReclassifiedRule {
  rule_id: string
  scanner: string
  reason: string
  count: number                        // occurrences reclassified this scan
  files: string[]                      // unique affected files
  wcag_criteria: string[]              // [] for best-practice rules
}

export interface CoverageReport {
  criteria: CriterionCoverage[]
  counts: Record<CoverageStatus, number>
  auto_criteria: string[]              // criteria with status `auto` — the genuinely-checked set
  // Both halves are deliberate: the `?` keeps older JSON consumers type-compatible,
  // while runScan ALWAYS attaches it (`[]` when none) so the emitted shape stays stable.
  // Do not remove the `?` and do not make the attachment conditional.
  reclassified?: ReclassifiedRule[]
}

// Per-criterion conformance — the honest, scan-scoped verdict the audit
// report stands on. Pure derivation from issues × coverage × reclassified; no scanning,
// no scoring. This is the EVIDENCE layer, NOT the VPAT: the engine states only what
// automation established this scan, and a documented map (VERDICT_VPAT_MAP in
// conformance/) translates each verdict to the ITI VPAT vocabulary in E3-A4 + human
// attestation. Automation never emits a bare "Supports".
export type ConformanceVerdict =
  | 'fail'                         // ≥1 active issue maps to the criterion — fail always wins
  | 'pass_automated'              // exercised `auto` this scan, zero issues (automated checks only)
  | 'not_verifiable_on_this_scan' // reclassified page-level rule on a fragment — verify on the rendered page
  | 'not_tested_assisted'         // coverage `partial` (e.g. contrast) — needs a rendered/assisted check
  | 'not_tested_manual'           // coverage `manual` or uncovered — verify manually

export interface CriterionConformance {
  criterion: string                    // '1.4.3'
  level: WcagLevel                     // from the WCAG catalog
  name: string                         // criterion name from the catalog (inline for report/MCP)
  verdict: ConformanceVerdict
  evidence?: string[]                  // failing issue fingerprints — `fail` only
  reason?: string                      // why not verifiable / not tested — verdicts 3–5 only
  accepted_exceptions?: number         // count of ignored issues (any source) on this criterion —
                                       // inventory only, never counted in the failing set
                                       // (per-exception reasons are a planned follow-up). Absent = 0.
}

// Alt-quality confidence flag — an ADVISORY, never a WCAG failure. Surfaces a
// present-but-suspect `alt` (a filename, a generic placeholder, the src basename) that passes
// automated checks (so the criterion's verdict stays `pass_automated`) but is likely useless to
// a screen-reader user. Orthogonal metadata: it never touches issues, verdicts, the score, or
// coverage. Precision-first — it only fires on near-certain junk. Routes to human/agent review.
export interface ConfidenceFlag {
  criterion: string                    // the criterion the advisory relates to (e.g. '1.1.1')
  signal: string                       // which precision signal fired (see src/confidence)
  value: string                        // the offending attribute value (the alt text)
  file_path: string
  line?: number                        // best-effort; absent when not derivable
  reason: string                       // plain-language why it looks suspect
  confidence: 'low'                    // advisory only — reserved for future tiers
}

// What we pass to each scanner
export interface ScanContext {
  root_path: string                   // Absolute path to the project root
  files: FileEntry[]                  // Files to scan
  options: ScanOptions
  in_memory?: boolean                 // true when files come from buffers (T1.1) and
                                      // do not exist on disk — scanners that read the
                                      // filesystem (eslint) must use their in-memory path
  diagnostics?: string[]              // where a scanner reports what it could NOT analyse
                                      // (a file it skipped or failed to parse). runScan
                                      // returns them on ScanResult.diagnostics; scanners
                                      // never write to stderr themselves.
  unchecked?: UncheckedFile[]         // the same cases, structured (see ScanResult.unchecked)
  analysed?: { scanner: string; file_path: string }[] // where a scanner records each file it
                                      // analysed: only those count as evidence of a pass
}

// A file a scanner could not check. Its findings from that scanner are unknown, so a consumer
// must not read their absence as a fix. A scanner that failed outright lists every file it
// should have read, and is named in ScanResult.scanner_failures.
export interface UncheckedFile {
  scanner: string                     // scanner name, as in EquallIssue.scanner
  file_path: string                   // as in EquallIssue.file_path
  reason: 'parse_error' | 'analysis_error' | 'language_skipped' | 'read_error' | 'limit_reached'
}

export interface FileEntry {
  path: string                        // Relative path from root
  absolute_path: string               // Absolute path
  content: string                     // File content
  type: FileType
}

export type FileType = 'html' | 'jsx' | 'tsx' | 'vue' | 'svelte' | 'astro' | 'other'

export interface ScanOptions {
  wcag_level: WcagLevel               // Target conformance level
  standard?: WcagStandard             // WCAG version view — 'wcag22' (default) | 'wcag21'
  include_patterns: string[]          // Glob patterns to include
  exclude_patterns: string[]          // Glob patterns to exclude
}

// Scoring output
export interface ScanResult {
  score: number                        // 0-100
  conformance_level: ConformanceLevel
  issues: EquallIssue[]
  summary: ScanSummary
  scanners_used: ScannerInfo[]
  criteria_covered: string[]           // Union of all scanner coveredCriteria
  criteria_total: number               // Total WCAG criteria for the target level
  coverage?: CoverageReport            // Honest, exercised coverage (T1.3) — attached by runScan
  // Per-criterion conformance — the audit report backbone. Like `coverage?`, the `?`
  // is for older-consumer compatibility; runScan ALWAYS attaches it (absent only on the
  // early-return paths that also omit `coverage`). Never routed into the score.
  criterion_conformance?: CriterionConformance[]
  // WCAG standard the conformance view was rendered against. Optional for older
  // consumers; runScan always sets it. `wcag22` (default) or `wcag21` (the legal-bar view).
  standard?: WcagStandard
  // Alt-quality advisories — additive, attached by runScan ([] when none). Never
  // routed into the score, verdicts, coverage, or issues; a review suggestion only.
  confidence_flags?: ConfidenceFlag[]
  // Non-fatal warnings from the scan (no scanners available, a scanner threw). Attached by
  // runScan ([] when none) so the engine never writes to the host's stderr — the CLI decides
  // whether to print them, and a library / MCP consumer can capture them.
  diagnostics?: string[]
  // Files a scanner could not check, structured for consumers that track issues across scans
  // (the diagnostics above are the human-readable form). Attached by runScan ([] when none),
  // sorted by file then scanner.
  unchecked?: UncheckedFile[]
  // Scanners that had files to read and failed on all of them, sorted by name. Whatever they
  // would have found is missing from `issues` and from the score. Optional for older consumers;
  // runScan always attaches it ([] when none).
  scanner_failures?: string[]
  // File-based routes detected in the scanned tree (Next.js App/Pages Router, Astro, plain
  // HTML) — an additive inventory, never routed into the score, verdicts, or coverage.
  // UNLIKE `coverage?`, absence is meaningful here (tri-state): the field is absent when
  // detection was not attempted (in-memory input — no project tree), [] when the tree was
  // scanned and no supported routing was found. Both cases carry a `diagnostics` note.
  routes?: RouteInfo[]
  scanned_at: string                   // ISO timestamp
  duration_ms: number
  // Version stamps so results are comparable across releases.
  // Optional to keep older JSON consumers type-compatible, but runScan / computeScanResult
  // ALWAYS populate them — like `coverage?`, the `?` is compatibility, not "sometimes absent".
  // Per-scanner versions live in `scanners_used[].version`.
  engine_version?: string              // Engine (package) version, e.g. "0.2.0"
  score_model?: number                 // Scoring-model version (bumped when the formula/semantics change)
}

export type ConformanceLevel = 'AAA' | 'AA' | 'A' | 'Partial A' | 'None'

export interface ScanSummary {
  files_scanned: number
  // Files at least one scanner analysed. When it is 0 nothing was checked, so `score` says
  // nothing about the code. Optional for older consumers; runScan always sets it.
  files_analysed?: number
  total_issues: number
  by_severity: Record<Severity, number>
  by_scanner: Record<string, number>
  criteria_tested: string[]            // WCAG criteria IDs that were evaluated
  criteria_failed: string[]            // WCAG criteria IDs that had violations
  ignored_count: number                // Ignored issues, whatever silenced them (see ignored_by_source)
  // Ignored issues per source; a source with none is absent. Optional for older consumers;
  // runScan always sets it ({} when nothing is ignored).
  ignored_by_source?: Partial<Record<IgnoreSource, number>>
}

export interface ScannerInfo {
  name: string
  version: string
  rules_count: number
  issues_found: number
}

// Routing convention a route was derived from. SvelteKit and Nuxt are not yet supported —
// when their markers are detected, the scan says so on `diagnostics` instead of guessing
// (routes are never silently omitted).
export type RouteFramework = 'next-app' | 'next-pages' | 'astro' | 'html'

// A URL route derived from file-based routing conventions — an inventory of what the
// project's router serves, so consumers can join scan results to URLs. Derived from file
// paths only (no crawling, no network, no rendering).
export interface RouteInfo {
  // URL pattern — leading '/', POSIX separators; dynamic segments keep their source
  // syntax (e.g. '/products/[slug]', '/docs/[...path]')
  pattern: string
  // Source file the route derives from, relative to the scanned root (POSIX)
  file: string
  framework: RouteFramework
  // true when the pattern contains a dynamic segment
  dynamic: boolean
}
