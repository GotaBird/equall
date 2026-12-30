import type { EquallIssue, Severity, UncheckedFile } from '../types.js'
import { countNotFullyChecked } from '../coverage.js'
import type { DiffScanResult } from '../diff-scan.js'
import { printableText } from '../output/printable.js'
import { cleanMessage } from '../output/terminal.js'
import { formatDiffGuardrail } from '../diff-scan.js'

// CI gate for the diff scan: which base to compare against, whether the change fails the
// check, and the GitHub Actions annotations that point at what it introduced. Pure functions,
// so the CLI stays a thin wrapper and every rule here is unit-tested.

export const SEVERITIES: readonly Severity[] = ['critical', 'serious', 'moderate', 'minor']

const RANK: Record<Severity, number> = { critical: 4, serious: 3, moderate: 2, minor: 1 }

export function isSeverity(value: string): value is Severity {
  return (SEVERITIES as readonly string[]).includes(value)
}

// The ref to diff against. An explicit value wins; `--diff` with no value reads the pull
// request's base from the CI environment. GitLab exposes the merge-base commit itself, which
// is in a merge-request pipeline's clone when the target branch usually is not, so it is used
// first. Otherwise the target branch is returned as `origin/<branch>` (the checkout must have
// fetched it).
export function resolveBaseRef(explicit: string | true, env: NodeJS.ProcessEnv = process.env): string {
  if (typeof explicit === 'string' && explicit.length > 0) return explicit
  if (env.CI_MERGE_REQUEST_DIFF_BASE_SHA) return env.CI_MERGE_REQUEST_DIFF_BASE_SHA
  const target =
    env.GITHUB_BASE_REF ||
    env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME ||
    env.SYSTEM_PULLREQUEST_TARGETBRANCH?.replace(/^refs\/heads\//, '')
  if (!target) {
    throw new Error(
      'No base to compare against. Pass one (--diff origin/main), or run in a pull request ' +
        'on GitHub Actions, GitLab CI or Azure Pipelines, where the target branch is detected.',
    )
  }
  return `origin/${target}`
}

// Counted violations the change introduced at or above the threshold. Review-only,
// best-practice, above-target and silenced (ignored) findings are never in `new_issues`, so they
// never gate. A lint comment silences only the linter: when axe sees the same defect, axe's
// finding stays in `new_issues` and gates.
export function gatingIssues(result: DiffScanResult, failOn: Severity | null): EquallIssue[] {
  if (!failOn) return []
  return result.new_issues.filter((i) => RANK[i.severity] >= RANK[failOn])
}

// Changed files the change made a scanner crash on. The check cannot vouch for them, so it must
// not pass. A crash the base version already had is existing debt: reported, never blocking, like
// a file that does not parse or is in a language a scanner skips.
export function crashedFiles(result: DiffScanResult): string[] {
  const legacy = result.unchecked_legacy ?? []
  const before = (u: UncheckedFile) => legacy.some((l) => l.scanner === u.scanner && l.file_path === u.file_path && l.reason === u.reason)
  return [...new Set((result.unchecked ?? []).filter((u) => u.reason === 'analysis_error' && !before(u)).map((u) => u.file_path))]
}

// Why the check could not be completed.
export function crashText(result: DiffScanResult): string {
  const files = crashedFiles(result)
  return `a scanner failed on ${files.length} changed file(s) (${files.slice(0, 3).join(', ')}${files.length > 3 ? ', …' : ''}). Findings in them could not be evaluated: there may be new violations.`
}

// What a passing check must add when changed files were not fully checked ('' when none).
export function uncheckedText(result: DiffScanResult): string {
  const n = countNotFullyChecked(result.unchecked)
  return n > 0 ? ` ${n} changed file(s) could not be fully checked: new violations in them may be missing.` : ''
}

// With --fail-on: 1 when the change introduced a counted violation at or above it, 2 when none
// was found but the change made a scanner crash on a file, 0 otherwise. Legacy debt and files that
// could not be statically tested never fail the check.
export function computeDiffExitCode(result: DiffScanResult, failOn: Severity | null): number {
  if (!failOn) return 0
  if (gatingIssues(result, failOn).length > 0) return 1
  return crashedFiles(result).length > 0 ? 2 : 0
}

// GitHub Actions workflow-command escaping (see "Workflow commands for GitHub Actions"):
// data escapes % and line breaks; property values also escape ':' and ','. Other control
// characters are shown as text.
const escapeData = (s: string) => s.split(/\r?\n/).map(printableText).join('\n').replace(/%/g, '%25').replace(/\n/g, '%0A')
const escapeProperty = (s: string) => escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C')

// What a silenced finding's annotation and summary row say about why it is not counted.
const silencedBy = (i: EquallIssue): string =>
  i.ignore_source === 'lint-config'
    ? 'turned off by an inline lint configuration comment'
    : i.ignore_source === 'equall-ignore'
      ? 'ignored by an equall-ignore comment'
      : `silenced by a lint comment: ${i.ignore_reason ?? 'no reason given'}`

function annotation(level: 'error' | 'warning' | 'notice', issue: EquallIssue, title: string): string {
  const props = [`file=${escapeProperty(issue.file_path)}`]
  if (issue.line != null) props.push(`line=${issue.line}`)
  if (issue.line != null && issue.column != null) props.push(`col=${issue.column}`)
  props.push(`title=${escapeProperty(title)}`)
  const criteria = issue.wcag_criteria.length > 0 ? ` (WCAG ${issue.wcag_criteria.join(', ')})` : ''
  const reason = issue.ignored
    ? ` Not counted, ${silencedBy(issue)}.`
    : issue.review_only && issue.review_reason ? ` ${issue.review_reason}` : ''
  return `::${level} ${props.join(',')}::${escapeData(`${issue.scanner_rule_id}: ${cleanMessage(issue.message)}${criteria}${reason}`)}`
}

// One annotation per finding the change introduced: counted ones at or above the gate are
// errors, counted ones below it warnings, and review-only / advisory ones notices. Legacy
// findings get none: they are debt, not something this change did.
export function formatAnnotations(result: DiffScanResult, failOn: Severity | null): string[] {
  const gating = new Set(gatingIssues(result, failOn))
  return [
    ...result.new_issues.map((i) =>
      gating.has(i)
        ? annotation('error', i, `Equall · new ${i.severity} accessibility violation`)
        : annotation('warning', i, `Equall · new ${i.severity} accessibility violation`),
    ),
    ...result.new_review_only.map((i) => annotation('notice', i, 'Equall · to review (not counted)')),
    ...result.new_advisory.map((i) => annotation('notice', i, 'Equall · advisory (not counted)')),
    ...(result.new_ignored ?? []).map((i) => annotation('notice', i, 'Equall · silenced in this change (not counted)')),
    ...(result.unchecked ?? []).map(
      (u) =>
        `::warning file=${escapeProperty(u.file_path)},title=${escapeProperty('Equall · not fully checked')}::` +
        escapeData(`${u.scanner}: this file was not fully checked (${u.reason}). Findings in it may be missing or could not be compared, and a passing check says nothing about them.`),
    ),
  ]
}

// A file name in a code span: the fence is longer than any run of backticks in the name.
const code = (path: string) => {
  const text = md(printableText(path))
  const fence = '`'.repeat(Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length)) + 1)
  return fence.length === 1 ? `\`${text}\`` : `${fence} ${text} ${fence}`
}
const md = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
// Free text from the scanned code (a lint directive's reason): also neutralise the characters
// that would let it render as HTML, a link, an image or code in the job summary.
const mdText = (s: string) => md(s.replace(/[\\`*_[\]<>!]/g, (c) => `\\${c}`))

// Markdown for the job summary ($GITHUB_STEP_SUMMARY). GitHub shows at most 10 error and 10
// warning annotations per step, so the summary is where every finding is listed.
export function formatStepSummary(result: DiffScanResult, base: string, failOn: Severity | null): string {
  const gating = new Set(gatingIssues(result, failOn))
  const verdict = !failOn
    ? 'Report only (no `--fail-on`).'
    : gating.size > 0
      ? `**Check fails**: ${gating.size} new violation(s) at ${failOn} or above.`
      : crashedFiles(result).length > 0
        ? `**Check could not be completed**: ${mdText(printableText(crashText(result)))}`
        : `**Check passes**: no new violation at ${failOn} or above.${uncheckedText(result)} The rendered page still needs its own check.`
  const row = (i: EquallIssue, kind: string) =>
    `| ${kind} | ${i.severity} | ${code(i.line != null ? `${i.file_path}:${i.line}` : i.file_path)} | ${md(i.scanner_rule_id)} | ${md(i.wcag_criteria.join(', '))} | ${md(cleanMessage(i.message))}${i.ignored ? ` (not counted, ${mdText(silencedBy(i))})` : ''} |`
  const rows = [
    ...result.new_issues.map((i) => row(i, gating.has(i) ? 'blocking' : 'new')),
    ...result.new_review_only.map((i) => row(i, 'to review')),
    ...result.new_advisory.map((i) => row(i, 'advisory')),
    ...(result.new_ignored ?? []).map((i) => row(i, 'silenced')),
  ]
  const lines = [`### Equall: changes since ${md(base)}`, '', md(formatDiffGuardrail(result)), '', verdict, '']
  if (rows.length > 0) {
    lines.push('| | Severity | Where | Rule | WCAG | Message |', '|---|---|---|---|---|---|', ...rows, '')
  }
  if ((result.unchecked ?? []).length > 0) {
    lines.push('**Not fully checked** (findings in these files may be missing or could not be compared):', '')
    for (const u of result.unchecked) lines.push(`- ${code(u.file_path)}: ${u.scanner} (${u.reason})`)
    lines.push('')
  }
  if (result.summary.legacy_count > 0) lines.push(`${result.summary.legacy_count} finding(s) in the changed files already existed before this change, or could not be compared with it: not blocking.`, '')
  return lines.join('\n')
}
