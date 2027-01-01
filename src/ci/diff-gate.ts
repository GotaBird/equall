import type { EquallIssue, Severity, UncheckedFile } from '../types.js'
import { countNotFullyChecked } from '../coverage.js'
import { OVER_LIMIT_REASON } from '../utils/limits.js'
import type { DiffDating, DiffScanResult } from '../diff-scan.js'
import { printableText } from '../output/printable.js'
import { cleanMessage } from '../output/terminal.js'
import { countUncheckedFiles, formatDiffGuardrail } from '../diff-scan.js'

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

const reportedBy = (i: EquallIssue): string[] => i.scanners ?? [i.scanner]

// The dating of a result that comes without it, from what the result shows: only a limit is
// recognised. A scanner left out of the new version has no finding there, so one with a finding
// was left out of the base version.
export function datingOf(result: DiffScanResult): DiffDating {
  const left = (result.unchecked ?? []).filter((u) => u.reason === OVER_LIMIT_REASON)
  const isLeft = (i: EquallIssue, scanner: string) => left.some((u) => u.scanner === scanner && u.file_path === i.file_path)
  return {
    undated: new Set(result.legacy_issues.filter((i) => reportedBy(i).every((s) => isLeft(i, s)))),
    baseSide: new Set(left.filter((u) => result.legacy_issues.some((i) => i.file_path === u.file_path && reportedBy(i).includes(u.scanner)))),
  }
}

// The reason of an entry, and which version of the file it is about when that is not the new one.
export const reasonText = (u: UncheckedFile, dating: DiffDating): string =>
  dating.baseSide.has(u) ? `${u.reason} in the base version` : u.reason

// The findings that do not block, said the same way in the terminal and in the job summary
// ('' when none).
export function notBlockingText(result: DiffScanResult, dating: DiffDating = datingOf(result)): string {
  const total = result.legacy_issues.length
  if (total === 0) return ''
  const unknown = dating.undated.size
  const known = total - unknown
  const what = known > 0 ? (unknown === 1 ? 'other finding' : 'others') : (unknown === 1 ? 'finding' : 'findings')
  return [
    known > 0 ? `${known} ${known === 1 ? 'finding' : 'findings'} existed before this change.` : '',
    unknown > 0 ? `Equall could not tell whether ${unknown} ${what} ${unknown === 1 ? 'was' : 'were'} new.` : '',
    total === 1 ? 'It does not block this check.' : known > 0 && unknown > 0 ? 'None of these findings block this check.' : 'None block this check.',
  ].filter(Boolean).join(' ')
}

export const changedFilesText = (n: number): string => `${n} changed ${n === 1 ? 'file' : 'files'}`

// What the files not fully checked mean for the findings: only what applies to them.
export function uncheckedMeaning(result: DiffScanResult, dating: DiffDating = datingOf(result), unchecked: UncheckedFile[] = result.unchecked ?? []): string {
  const compared = unchecked.map((u) => !dating.baseSide.has(u))
  if (!compared.includes(true)) return 'Equall could not tell whether some findings were new.'
  if (!compared.includes(false)) return 'Some findings may have been missed.'
  return 'Some findings may have been missed, or Equall could not tell whether they were new.'
}

// What a passing check must add when changed files were not fully checked ('' when none). It
// explains itself where it is read before the list of files (the job summary), not after it.
export function uncheckedText(result: DiffScanResult, dating?: DiffDating, explained = false): string {
  const counted = (result.unchecked ?? []).filter((u) => countNotFullyChecked([u]) > 0)
  return counted.length > 0 ? ` Equall could not fully check ${changedFilesText(countNotFullyChecked(counted))}.${explained ? '' : ` ${uncheckedMeaning(result, dating, counted)}`}` : ''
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

// The findings of unknown age behind an entry, by rule and line ('' when none is visible). In the
// annotation of the file, not one each: GitHub shows at most 10 warnings per step.
const undatedList = (u: UncheckedFile, dating: DiffDating): string => {
  const own = [...dating.undated].filter((i) => i.file_path === u.file_path && reportedBy(i).includes(u.scanner))
  return own.length > 0 ? `: ${own.map((i) => (i.line != null ? `${i.scanner_rule_id} (line ${i.line})` : i.scanner_rule_id)).join(', ')}` : ''
}

// One annotation per finding the change introduced: counted ones at or above the gate are
// errors, counted ones below it warnings, and review-only / advisory ones notices. Legacy
// findings get none: they are debt, not something this change did.
export function formatAnnotations(result: DiffScanResult, failOn: Severity | null, dating: DiffDating = datingOf(result)): string[] {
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
        `::warning file=${escapeProperty(u.file_path)},title=${escapeProperty('Equall · File not fully checked')}::` +
        escapeData(dating.baseSide.has(u)
          ? `${u.scanner} found issues in this file, but Equall could not tell whether they were new (${reasonText(u, dating)}). These findings do not block this check${undatedList(u, dating)}.`
          : `${u.scanner} could not fully analyse this file (${u.reason}). A passing check may still miss new findings here.`),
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
export function formatStepSummary(result: DiffScanResult, base: string, failOn: Severity | null, dating: DiffDating = datingOf(result)): string {
  const gating = new Set(gatingIssues(result, failOn))
  const verdict = !failOn
    ? 'Report only (no `--fail-on`).'
    : gating.size > 0
      ? `**Check fails**: ${gating.size} new violation(s) at ${failOn} or above.`
      : crashedFiles(result).length > 0
        ? `**Check could not be completed**: ${mdText(printableText(crashText(result)))}`
        : `**Check passes**: no new violation at ${failOn} or above.${uncheckedText(result, dating)} The rendered page still needs its own check.`
  const row = (i: EquallIssue, kind: string) =>
    `| ${kind} | ${i.severity} | ${code(i.line != null ? `${i.file_path}:${i.line}` : i.file_path)} | ${md(i.scanner_rule_id)} | ${md(i.wcag_criteria.join(', '))} | ${md(cleanMessage(i.message))}${i.ignored ? ` (not counted, ${mdText(silencedBy(i))})` : ''} |`
  const rows = [
    ...result.new_issues.map((i) => row(i, gating.has(i) ? 'blocking' : 'new')),
    ...result.new_review_only.map((i) => row(i, 'to review')),
    ...result.new_advisory.map((i) => row(i, 'advisory')),
    ...(result.new_ignored ?? []).map((i) => row(i, 'silenced')),
    ...[...dating.undated].map((i) => row(i, 'could be new')),
  ]
  const lines = [`### Equall: changes since ${md(base)}`, '', md(formatDiffGuardrail(result)), '', verdict, '']
  if (rows.length > 0) {
    lines.push('| | Severity | Where | Rule | WCAG | Message |', '|---|---|---|---|---|---|', ...rows, '')
  }
  if ((result.unchecked ?? []).length > 0) {
    lines.push(`**Changed ${countUncheckedFiles(result) === 1 ? 'file' : 'files'} Equall could not fully check:**`, '', uncheckedMeaning(result, dating), '')
    for (const u of result.unchecked) lines.push(`- ${code(u.file_path)}: ${u.scanner} (${reasonText(u, dating)})`)
    lines.push('')
  }
  const notBlocking = notBlockingText(result, dating)
  if (notBlocking) lines.push(notBlocking, '')
  return lines.join('\n')
}
