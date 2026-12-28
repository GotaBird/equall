import { createHash } from 'node:crypto'
import type { EquallIssue } from '../types.js'

// One level of brace nesting: matches `{ ... }` including a single nested `{ ... }`, so
// JSX `style={{ ... }}` is consumed whole (a bare `[^}]*` would mangle nested braces).
// Shared regex fragment — reused by the axe extraction path (utils/html-extract.ts) so
// both sites match expressions identically.
export const ONE_LEVEL_BRACE_EXPR = '\\{(?:[^{}]|\\{[^{}]*\\})*\\}'

// Rules now reported as best practices that used to count against a criterion. Their identity
// keeps that criterion, so that a finding someone tracks or has ignored stays the same finding.
// It applies by rule id, whatever criteria the issue carries: remove the entry of a rule that counts again.
const IDENTITY_CRITERIA = new Map([
  ['jsx-a11y/no-autofocus', ['2.4.3']],
  ['jsx-a11y/prefer-tag-over-role', ['4.1.2']],
])

// Stable identity for an issue.
//
// The fingerprint must survive cosmetic churn so diff-aware scanning (T1.2) and
// the decision registry (T2.1) can match the *same* issue across commits:
//   - a Prettier reformat (whitespace / quote style / line breaks) must NOT change it,
//   - a CSS class change on the offending element must NOT change it,
//   - it must NEVER depend on line/column (an axe finding only carries a line when it can
//     be located in the source, and any added import shifts every line — every violation
//     would look "new").
//
// Identity = hash of: file_path + scanner_rule_id + sorted WCAG criteria (or the
// ones of IDENTITY_CRITERIA) + normalized snippet.
// For eslint issues the "snippet" is the offending source token captured by the scanner
// (see eslint-jsx-a11y-scanner.ts), so two violations of the same rule in the same file
// stay distinct instead of collapsing onto one fingerprint.
export function fingerprint(issue: EquallIssue): string {
  const criteria = [...(IDENTITY_CRITERIA.get(issue.scanner_rule_id) ?? issue.wcag_criteria)].sort()
  const context = normalizeSnippet(issue.html_snippet)
  // JSON.stringify gives unambiguous field boundaries (quotes are escaped), so no
  // value can bleed across fields and forge a collision.
  const canonical = JSON.stringify([issue.file_path, issue.scanner_rule_id, criteria, context])
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}

// A label tied to no field used to be two findings, one per criterion: 1.3.1 and 3.3.2. The first
// one stays and absorbs the second.
const ABSORBED_CRITERIA = new Map([['jsx-a11y/label-has-associated-control', ['3.3.2']]])

// The issue with its fingerprint, and the fingerprints of the findings it stands for.
export function identified(issue: EquallIssue): EquallIssue {
  const absorbed = ABSORBED_CRITERIA.get(issue.scanner_rule_id)
  return {
    ...issue,
    fingerprint: fingerprint(issue),
    ...(absorbed ? { merged_fingerprints: [...(issue.merged_fingerprints ?? []), fingerprint({ ...issue, wcag_criteria: absorbed })] } : {}),
  }
}

// Strip the parts of a snippet that change without changing the issue's identity:
// cosmetic presentation attributes (class/className/style), quote style and whitespace.
// The brace alternative handles one level of nesting so JSX `style={{ ... }}` is stripped
// whole. Deeper nesting is best-effort — it only risks a (harmless) split into two
// fingerprints, never a false merge.
export function normalizeSnippet(snippet: string | null | undefined): string {
  if (!snippet) return ''
  return snippet
    // drop cosmetic attributes entirely (HTML class / JSX className / inline style)
    .replace(
      new RegExp(`\\s+(?:class|className|style)\\s*=\\s*(?:"[^"]*"|'[^']*'|${ONE_LEVEL_BRACE_EXPR}|[^\\s>]+)`, 'gi'),
      ''
    )
    // normalize quote style (Prettier may rewrite ' -> ")
    .replace(/['"]/g, '"')
    // collapse all whitespace runs to a single space
    .replace(/\s+/g, ' ')
    // normalize whitespace around tag closers so `<img ... >` == `<img ...>`
    .replace(/\s*\/>/g, '/>')
    .replace(/\s+>/g, '>')
    .trim()
}
