import { ESLint, type Linter } from 'eslint'
import jsxA11yModule from 'eslint-plugin-jsx-a11y'
import * as tsParser from '@typescript-eslint/parser'
import { createRequire } from 'node:module'
import { errorText } from '../utils/error-text.js'
import { outOfTime, OUT_OF_TIME_REASON } from '../utils/limits.js'
import { astroParser } from '../utils/parsers.js'
import { fingerprint } from '../utils/fingerprint.js'
import { sanitizeIgnoreReason } from '../utils/ignore-reason.js'
import { extractHtml } from '../utils/html-extract.js'
import { a11ySeveritiesOnly } from '../utils/inline-rules.js'
import { hasInlineRuleConfig } from '../utils/js-comments.js'
import { jsxMarkup } from '../utils/jsx-markup.js'
import type {
  ScannerAdapter,
  ScanContext,
  EquallIssue,
  FileEntry,
  Severity,
  PourPrinciple,
  WcagLevel,
  FileType,
} from '../types.js'

const jsxA11y = (jsxA11yModule as any).default ?? jsxA11yModule

// A rule's mapping. `criteria: []` makes it a best-practice rule (not a WCAG violation).
// `severity` overrides the ESLint-level mapping; `suggestion` and `helpUrl` replace the
// generic fix hint and the plugin's rule page.
interface RuleMapping {
  criteria: string[]
  pour: PourPrinciple | null
  severity?: Severity
  suggestion?: string
  helpUrl?: string
}

// Mapping eslint-plugin-jsx-a11y rules → WCAG criteria + POUR
// Source: https://github.com/jsx-eslint/eslint-plugin-jsx-a11y#supported-rules
const RULE_WCAG_MAP: Record<string, RuleMapping> = {
  'jsx-a11y/alt-text':                    { criteria: ['1.1.1'], pour: 'perceivable' },
  'jsx-a11y/anchor-has-content':          { criteria: ['2.4.4', '4.1.2'], pour: 'operable' },
  'jsx-a11y/anchor-is-valid':             { criteria: ['2.4.4'], pour: 'operable' },
  'jsx-a11y/aria-activedescendant-has-tabindex': { criteria: ['4.1.2'], pour: 'robust' },
  'jsx-a11y/aria-props':                  { criteria: ['4.1.2'], pour: 'robust' },
  'jsx-a11y/aria-proptypes':              { criteria: ['4.1.2'], pour: 'robust' },
  'jsx-a11y/aria-role':                   { criteria: ['4.1.2'], pour: 'robust' },
  'jsx-a11y/aria-unsupported-elements':   { criteria: ['4.1.2'], pour: 'robust' },
  'jsx-a11y/autocomplete-valid':          { criteria: ['1.3.5'], pour: 'perceivable' },
  'jsx-a11y/click-events-have-key-events': { criteria: ['2.1.1'], pour: 'operable' },
  'jsx-a11y/heading-has-content':         { criteria: ['2.4.6'], pour: 'operable' },
  'jsx-a11y/html-has-lang':               { criteria: ['3.1.1'], pour: 'understandable' },
  'jsx-a11y/iframe-has-title':            { criteria: ['2.4.1', '4.1.2'], pour: 'operable' },
  'jsx-a11y/img-redundant-alt':           { criteria: ['1.1.1'], pour: 'perceivable' },
  'jsx-a11y/interactive-supports-focus':   { criteria: ['2.1.1', '2.4.7'], pour: 'operable' },
  // One defect, one criterion: a label tied to no control is a broken relationship (1.3.1).
  'jsx-a11y/label-has-associated-control': { criteria: ['1.3.1'], pour: 'perceivable' },
  'jsx-a11y/lang':                        { criteria: ['3.1.2'], pour: 'understandable' },
  'jsx-a11y/media-has-caption':           { criteria: ['1.2.2', '1.2.3'], pour: 'perceivable' },
  'jsx-a11y/mouse-events-have-key-events': { criteria: ['2.1.1'], pour: 'operable' },
  'jsx-a11y/no-access-key':               { criteria: ['2.1.1'], pour: 'operable' },
  // Moving the focus on load is allowed by WCAG, and expected in a dialog or on a search page:
  // reported as a minor best practice.
  'jsx-a11y/no-autofocus': {
    criteria: [],
    pour: null,
    severity: 'minor',
    suggestion:
      'The focus moves to this field on its own, so a screen reader user can miss what comes ' +
      'before it. Keep it when the field is the purpose of the page or of the dialog it opens in; ' +
      'remove it otherwise.',
  },
  'jsx-a11y/no-distracting-elements':     { criteria: ['2.3.1'], pour: 'operable' },
  'jsx-a11y/no-interactive-element-to-noninteractive-role': { criteria: ['4.1.2'], pour: 'robust' },
  'jsx-a11y/no-noninteractive-element-interactions': { criteria: ['2.1.1'], pour: 'operable' },
  'jsx-a11y/no-noninteractive-element-to-interactive-role': { criteria: ['4.1.2'], pour: 'robust' },
  'jsx-a11y/no-noninteractive-tabindex':  { criteria: ['2.4.3'], pour: 'operable' },
  // A role equal to the element's implicit role leaves name, role and value correct, so it
  // is not a 4.1.2 failure: reported as a minor best practice.
  'jsx-a11y/no-redundant-roles': {
    criteria: [],
    pour: null,
    severity: 'minor',
    suggestion:
      "This role repeats the element's implicit role, so it adds nothing and can have unintended " +
      'effects (for example when the element changes later). Remove it. Exception: keep ' +
      'role="list" on a list whose markers are removed with list-style: none; Equall does not ' +
      'report that case.',
    helpUrl: 'https://www.w3.org/TR/html-aria/#avoid-specifying-redundant-roles',
  },
  'jsx-a11y/no-static-element-interactions': { criteria: ['2.1.1'], pour: 'operable' },
  // A role on a generic element is valid and gives the element its role: reported as a minor
  // best practice. Missing keyboard support has its own rules.
  'jsx-a11y/prefer-tag-over-role': {
    criteria: [],
    pour: null,
    severity: 'minor',
    suggestion:
      'An HTML element with this role exists. It brings its semantics, and its keyboard support ' +
      'when it has one, without extra code. Use it when it fits; the role is valid otherwise.',
  },
  'jsx-a11y/role-has-required-aria-props': { criteria: ['4.1.2'], pour: 'robust' },
  'jsx-a11y/role-supports-aria-props':    { criteria: ['4.1.2'], pour: 'robust' },
  'jsx-a11y/scope':                       { criteria: ['1.3.1'], pour: 'perceivable' },
  'jsx-a11y/tabindex-no-positive':        { criteria: ['2.4.3'], pour: 'operable' },
}

// Rule options, passed after the 'error' level. no-redundant-roles allows the list roles
// restated on lists: role="list" on ul/ol and role="listitem" on li restore the list
// semantics Safari/VoiceOver drops when list-style: none is set
// (https://www.scottohara.me/blog/2019/01/12/lists-and-safari.html). The plugin looks the
// option up per element, so elements without a key keep its default (nav → navigation).
const RULE_OPTIONS: Record<string, unknown[]> = {
  'jsx-a11y/no-redundant-roles': [{ ul: ['list'], ol: ['list'], li: ['listitem'] }],
}

// Map ESLint severity to Equall severity
function mapSeverity(eslintSeverity: number): Severity {
  switch (eslintSeverity) {
    case 2: return 'serious'     // error
    case 1: return 'moderate'    // warning
    default: return 'minor'
  }
}

// AA criteria in our RULE_WCAG_MAP — all others are Level A
const AA_CRITERIA = new Set(['1.3.5', '2.4.6', '2.4.7', '3.1.2'])

// Slice the offending source token out of the file, using the message's reported
// span (line/column → endLine/endColumn). The text is what gives the issue a stable
// fingerprint; the positions are only used here to find it, never stored.
// `lines` is the file split on '\n', once for all its messages.
function extractTokenContext(lines: string[], msg: Linter.LintMessage): string | null {
  if (!msg.line) return null
  if (msg.line < 1 || msg.line > lines.length) return null

  const startLine = msg.line
  const endLine = msg.endLine ?? msg.line
  const startCol = (msg.column ?? 1) - 1
  const endCol = (msg.endColumn ?? (lines[endLine - 1]?.length ?? 0) + 1) - 1

  let raw: string
  if (endLine === startLine) {
    raw = lines[startLine - 1].slice(startCol, endCol)
  } else {
    const parts = [lines[startLine - 1].slice(startCol)]
    for (let i = startLine; i < endLine - 1; i++) parts.push(lines[i])
    parts.push((lines[endLine - 1] ?? '').slice(0, endCol))
    raw = parts.join(' ')
  }

  const trimmed = raw.trim()
  return trimmed ? trimmed.slice(0, 200) : null
}

// Turn one ESLint message into issues (one per WCAG level it maps to). Non-jsx-a11y messages
// yield none. `suppression` marks the issues ignored; it never changes their identity: a
// silenced finding has the fingerprint it would have without the comment.
function toIssues(
  msg: Linter.LintMessage | Linter.SuppressedLintMessage,
  relativePath: string,
  lines: string[] | undefined,
  suppression?: Pick<EquallIssue, 'ignored' | 'ignore_source' | 'ignore_reason'>,
): EquallIssue[] {
  const ruleId = msg.ruleId
  if (!ruleId || !ruleId.startsWith('jsx-a11y/')) return []

  const wcagMapping = RULE_WCAG_MAP[ruleId]
  const criteria = wcagMapping?.criteria ?? []
  const pour = wcagMapping?.pour ?? null

  // Capture the offending source token so the issue gets a stable identity.
  // We use line/column only to *locate* the token at scan time —
  // the fingerprint hashes the token text, not its position, so a reformat
  // that moves the line keeps the identity stable.
  const tokenContext = lines != null ? extractTokenContext(lines, msg) : null

  // Split criteria by WCAG level so each issue has a single level
  const aCriteria = criteria.filter(c => !AA_CRITERIA.has(c))
  const aaCriteria = criteria.filter(c => AA_CRITERIA.has(c))
  const groups: { criteria: string[]; level: WcagLevel | null }[] = []
  if (aCriteria.length > 0) groups.push({ criteria: aCriteria, level: 'A' })
  if (aaCriteria.length > 0) groups.push({ criteria: aaCriteria, level: 'AA' })
  // Best-practice rule (no criteria): no WCAG level, as for axe best practices.
  if (groups.length === 0) groups.push({ criteria, level: null })

  return groups.map((group) => ({
    scanner: 'eslint-jsx-a11y',
    scanner_rule_id: ruleId,
    wcag_criteria: group.criteria,
    wcag_level: group.level,
    pour,
    file_path: relativePath,
    line: msg.line ?? null,
    column: msg.column ?? null,
    html_snippet: tokenContext,
    severity: wcagMapping?.severity ?? mapSeverity(msg.severity),
    message: `${msg.message} (${ruleId})`,
    help_url: wcagMapping?.helpUrl ?? `https://github.com/jsx-eslint/eslint-plugin-jsx-a11y/blob/main/docs/rules/${ruleId.replace('jsx-a11y/', '')}.md`,
    suggestion: wcagMapping?.suggestion ?? (msg.fix ? 'Auto-fixable' : null),
    ...suppression,
  }))
}

// The findings of the inline-config-off pass that the normal pass neither reported nor
// suppressed. Matched occurrence by occurrence on identity (the fingerprint), so N copies of
// a finding in the normal pass absorb N in the strict pass and only the extras are silenced.
// The strict pass also turns eslint-disable directives off, which is why the suppressed
// findings of the normal pass are part of what it is matched against.
function silencedByConfig(strictIssues: EquallIssue[], normalIssues: EquallIssue[]): EquallIssue[] {
  const remaining = new Map<string, number>()
  for (const issue of normalIssues) {
    const fp = fingerprint(issue)
    remaining.set(fp, (remaining.get(fp) ?? 0) + 1)
  }
  const silenced: EquallIssue[] = []
  for (const issue of strictIssues) {
    const fp = fingerprint(issue)
    const left = remaining.get(fp) ?? 0
    if (left > 0) remaining.set(fp, left - 1)
    else silenced.push(issue)
  }
  return silenced
}

export class EslintJsxA11yScanner implements ScannerAdapter {
  name = 'eslint-jsx-a11y'
  version = ''
  fileTypes: FileType[] = ['jsx', 'tsx', 'astro']
  // Criteria this scanner only touches indirectly, so they are never reported as
  // automatically tested: 2.4.7 Focus Visible comes from interactive-supports-focus (is the
  // element focusable at all, not whether focus is visible) and 2.3.1 Three Flashes from
  // no-distracting-elements (<marquee>/<blink>, not flash frequency).
  partialCriteria = ['2.4.7', '2.3.1']
  coveredCriteria = [
    '1.1.1', '1.2.2', '1.2.3', '1.3.1', '1.3.5',
    '2.1.1', '2.3.1', '2.4.1', '2.4.3', '2.4.4', '2.4.6', '2.4.7',
    '3.1.1', '3.1.2',
    '4.1.2',
  ]

  async isAvailable(): Promise<boolean> {
    return true
  }

  async scan(context: ScanContext): Promise<EquallIssue[]> {
    // Read version from the plugin's package.json (meta.version is unreliable)
    try {
      const req = createRequire(import.meta.url)
      const pluginPkg = req('eslint-plugin-jsx-a11y/package.json')
      this.version = pluginPkg.version ?? 'unknown'
    } catch {
      this.version = jsxA11y?.meta?.version ?? 'unknown'
    }

    // Scan JSX/TSX and Astro files. Astro is parsed with astro-eslint-parser so the
    // same jsx-a11y rules run on the .astro template (T1.8) — frontmatter is handled
    // by the parser; rules apply to the markup.
    const eligibleFiles = context.files.filter(
      (f) => this.fileTypes.includes(f.type)
    )
    if (eligibleFiles.length === 0) return []

    // jsx-a11y rules, shared by the JSX and Astro config blocks.
    const a11yRules = Object.fromEntries(
      Object.keys(RULE_WCAG_MAP).map((rule) => [rule, ['error', ...(RULE_OPTIONS[rule] ?? [])]])
    ) as Linter.RulesRecord

    // Build flat config with jsx-a11y recommended rules. Inline configuration stays allowed
    // (ESLint's default), so `eslint-disable*` directives in the scanned code apply. What they
    // silence is not dropped: ESLint returns it on `suppressedMessages`, and it is reported as
    // ignored with the directive's justification (see toIssues).
    const overrideConfig: Linter.Config[] = [
      {
        files: ['**/*.{jsx,tsx,js,ts}'],
        plugins: {
          'jsx-a11y': jsxA11y,
        },
        rules: a11yRules,
        languageOptions: {
          parser: a11ySeveritiesOnly(tsParser.default ?? tsParser, jsxA11y.rules),
          parserOptions: {
            ecmaFeatures: { jsx: true },
          },
        },
      },
      {
        // .astro: astro-eslint-parser exposes the template as JSX-compatible nodes,
        // so the same jsx-a11y/* rule IDs fire and RULE_WCAG_MAP maps them unchanged.
        files: ['**/*.astro'],
        plugins: {
          'jsx-a11y': jsxA11y,
        },
        rules: a11yRules,
        languageOptions: {
          parser: a11ySeveritiesOnly(astroParser, jsxA11y.rules),
          parserOptions: {
            parser: tsParser.default ?? tsParser,
            extraFileExtensions: ['.astro'],
            ecmaFeatures: { jsx: true },
          },
        },
      },
    ]
    // The repository's own eslint.config.* is never read (overrideConfigFile: true), so the
    // scanned code can only change what runs through inline comments (see a11ySeveritiesOnly).
    const eslint = new ESLint({ overrideConfigFile: true, overrideConfig, cwd: context.root_path })

    const allIssues: EquallIssue[] = []

    try {
      // Disk mode: lintFiles reads from the filesystem (unchanged behavior).
      // In-memory mode (T1.1): buffers don't exist on disk, so lint the content
      // directly via lintText. warnIgnored:false stops a virtual path that looks
      // ignored from being silently skipped (the false-negative trap); the filePath
      // keeps a real extension so the flat config still parses it as JSX/TSX.
      let results: ESLint.LintResult[]
      if (context.in_memory) {
        results = await lintEach(eligibleFiles, context, (f) =>
          eslint.lintText(f.content, { filePath: f.absolute_path, warnIgnored: false }))
      } else {
        // In batches, so the time limit is seen between two of them.
        results = []
        const alone: FileEntry[] = []
        for (let i = 0; i < eligibleFiles.length; i += DISK_BATCH) {
          const batch = eligibleFiles.slice(i, i + DISK_BATCH).filter((f) => !outOfTime(context, this.name, f.path))
          if (batch.length === 0) continue
          try {
            results.push(...await eslint.lintFiles(batch.map((f) => f.absolute_path)))
          } catch {
            // A rule that throws on one file rejects the whole batch: lint its files one by one,
            // so only the file that cannot be analysed is lost.
            alone.push(...batch)
          }
        }
        if (alone.length > 0) results.push(...await lintEach(alone, context, (f) => eslint.lintFiles([f.absolute_path]), results.length > 0))
      }

      const fileByPath = new Map(eligibleFiles.map((f) => [f.absolute_path, f]))
      for (const result of results) {
        const fileEntry = fileByPath.get(result.filePath)
        const relativePath = fileEntry?.path ?? result.filePath
        const lines = fileEntry?.content.split('\n')
        // A file without markup (a hook, a context) gives the rules nothing to check.
        if (fileEntry && !result.messages.some((m) => m.fatal) && hasMarkup(fileEntry)) {
          context.analysed?.push({ scanner: this.name, file_path: relativePath })
        }

        for (const msg of result.messages) {
          // A fatal message (ruleId null) means the file could not be parsed, so no rule ran
          // on it. Never let that read as a clean file.
          if (msg.fatal) {
            context.unchecked?.push({ scanner: this.name, file_path: relativePath, reason: 'parse_error' })
            context.diagnostics?.push(`[eslint-jsx-a11y] ${relativePath} could not be parsed and was not checked by the JSX rules: ${errorText(msg.message)}`)
            continue
          }
          allIssues.push(...toIssues(msg, relativePath, lines))
        }

        // Findings an eslint-disable directive silenced: reported, ignored, with the reason.
        for (const msg of result.suppressedMessages ?? []) {
          const reason = sanitizeIgnoreReason(msg.suppressions?.[0]?.justification)
          allIssues.push(...toIssues(msg, relativePath, lines, {
            ignored: true,
            ignore_source: 'lint-directive',
            ...(reason ? { ignore_reason: reason } : {}),
          }))
        }
      }

      // An inline rule configuration (`/* eslint jsx-a11y/alt-text: "off" */`) stops the rule
      // from running, so what it silences is neither reported nor suppressed. Lint the files
      // that carry one a second time with inline configuration off; the findings that pass
      // adds are the silenced ones.
      const configured = eligibleFiles.filter((f) => hasInlineRuleConfig(f.content))
      if (configured.length > 0) {
        const strict = new ESLint({
          overrideConfigFile: true,
          overrideConfig: [...overrideConfig, { linterOptions: { noInlineConfig: true } }],
          cwd: context.root_path,
        })
        for (const file of configured) {
          if (context.unchecked?.some((u) => u.scanner === this.name && u.file_path === file.path && u.reason === OUT_OF_TIME_REASON)) continue
          // The second pass is an addition: if it fails, keep the first pass's findings and say
          // what could not be checked, never fail the whole scanner.
          let strictResult: ESLint.LintResult | undefined
          try {
            [strictResult] = await strict.lintText(file.content, { filePath: file.absolute_path, warnIgnored: false })
          } catch (error) {
            context.diagnostics?.push(`[eslint-jsx-a11y] ${file.path}: findings turned off by an inline lint configuration comment could not be listed: ${errorText(error)}`)
            continue
          }
          if (!strictResult) continue
          const lines = file.content.split('\n')
          const strictIssues = strictResult.messages
            .filter((m) => !m.fatal)
            .flatMap((m) => toIssues(m, file.path, lines, { ignored: true, ignore_source: 'lint-config' }))
          allIssues.push(...silencedByConfig(strictIssues, allIssues.filter((i) => i.file_path === file.path)))
        }
      }
    } catch (error) {
      // The whole lint run failed: surface it as a scanner failure (runScan records it on
      // diagnostics and leaves this scanner out of the coverage it would otherwise claim).
      throw new Error(`eslint-jsx-a11y: ${lintErrorText(error)}`)
    }

    return allIssues
  }
}

// Is there an element in the file, as its parser reads it? Null means that this parser failed
// where ESLint did not: the rules ran, so the file counts.
function hasMarkup(file: FileEntry): boolean {
  if (file.type === 'astro') return extractHtml(file.content, file.type).trim() !== ''
  return jsxMarkup(file.content, file.type) !== ''
}

const LINT_BATCH = 16
const DISK_BATCH = 100

// Lint files one by one, a few at a time. A file a rule throws on is reported as not checked and the others
// keep their findings. When no file could be linted, the scanner itself failed: rethrow.
async function lintEach(
  files: FileEntry[],
  context: ScanContext,
  lint: (file: FileEntry) => Promise<ESLint.LintResult[]>,
  othersLinted = false,
): Promise<ESLint.LintResult[]> {
  const settled: PromiseSettledResult<ESLint.LintResult[]>[] = []
  const linted: FileEntry[] = []
  for (let i = 0; i < files.length; i += LINT_BATCH) {
    const batch = files.slice(i, i + LINT_BATCH).filter((f) => !outOfTime(context, 'eslint-jsx-a11y', f.path))
    linted.push(...batch)
    settled.push(...await Promise.allSettled(batch.map(lint)))
  }
  const failures = settled.flatMap((s, i) => (s.status === 'rejected' ? [{ file: linted[i], error: s.reason as unknown }] : []))
  if (!othersLinted && failures.length > 0 && failures.length === files.length) throw failures[0].error
  for (const { file, error } of failures) {
    context.unchecked?.push({ scanner: 'eslint-jsx-a11y', file_path: file.path, reason: 'analysis_error' })
    context.diagnostics?.push(`[eslint-jsx-a11y] ${file.path} could not be analysed and was not checked by the JSX rules: ${lintErrorText(error)}`)
  }
  return settled.flatMap((s) => (s.status === 'fulfilled' ? s.value : []))
}

// ESLint appends the absolute path of the file and the rule to the message of a rule that threw.
// Keep the rule, drop the path: it is the host's, not the project's.
function lintErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const rule = /^Rule: "([^"]+)"/m.exec(message)?.[1]
  return errorText(message.replace(/\s*Occurred while linting [\s\S]*$/, ''), 120) + (rule ? ` (rule ${rule})` : '')
}
