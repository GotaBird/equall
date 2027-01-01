import type { EquallIssue } from '../types.js'
import { fingerprint } from '../utils/fingerprint.js'

// Cross-engine rule equivalence — the dedup layer's knowledge of which rules assert the
// SAME requirement on the SAME element across engines. Aggregating engines means the same
// missing `alt` arrives twice: once as eslint `jsx-a11y/alt-text` (with a source line),
// once as axe `image-alt` (with a DOM snippet). Counting it twice inflates every
// number a consumer sees; this table lets the merge pass collapse the pair into one issue
// that credits both engines.
//
// Declarative on purpose (same philosophy as page-level.ts): supporting a new engine means
// adding rows, not merge logic.
//
// Inclusion principle (audited against the eslint RULE_WCAG_MAP and axe-core 4.x metadata):
// - PAIR only rules that fire on the SAME element for the same defect. Both engines
//   agreeing is one finding observed twice.
// - Audited and deliberately EXCLUDED: `jsx-a11y/label-has-associated-control` vs axe
//   `label`/`select-name` — they see the same broken pairing from opposite ends (eslint
//   flags the orphan <label>, axe flags the unlabeled control). Those can be two distinct
//   spots in the same file; merging could drop a real finding. Also excluded:
//   `img-redundant-alt` vs axe `image-redundant-alt` (advisory, low duplication value).

export interface EquivalentRulePair {
  // scanner_rule_id as emitted by eslint-jsx-a11y (plugin-prefixed) — always the survivor
  eslint: string
  // axe-core rule ids asserting the same requirement on the same element
  axe: string[]
  wcag_criteria: string[]
  note: string
}

const pair = (eslint: string, axe: string[], wcag_criteria: string[], note: string): EquivalentRulePair => ({
  eslint,
  axe,
  wcag_criteria,
  note,
})

export const RULE_EQUIVALENCE: EquivalentRulePair[] = [
  pair(
    'jsx-a11y/alt-text',
    ['image-alt', 'input-image-alt', 'area-alt', 'object-alt'],
    ['1.1.1'],
    'Text alternative missing on the media element itself.'
  ),
  pair(
    'jsx-a11y/anchor-has-content',
    ['link-name'],
    ['2.4.4', '4.1.2'],
    'Anchor with no discernible content / accessible name.'
  ),
  pair(
    'jsx-a11y/iframe-has-title',
    ['frame-title'],
    ['2.4.1', '4.1.2'],
    'Frame element without a title.'
  ),
  pair('jsx-a11y/aria-role', ['aria-roles'], ['4.1.2'], 'Invalid role value on the element.'),
  pair('jsx-a11y/aria-props', ['aria-valid-attr'], ['4.1.2'], 'Unknown aria-* attribute name.'),
  pair(
    'jsx-a11y/aria-proptypes',
    ['aria-valid-attr-value'],
    ['4.1.2'],
    'Invalid value for a valid aria-* attribute.'
  ),
  pair(
    'jsx-a11y/role-has-required-aria-props',
    ['aria-required-attr'],
    ['4.1.2'],
    'Role missing one of its required aria-* attributes.'
  ),
  pair(
    'jsx-a11y/html-has-lang',
    ['html-has-lang'],
    ['3.1.1'],
    'Same rule id on both engines. eslint only fires on a literal <html> element, which also makes the file a document unit — so the axe twin is active (not reclassified) whenever this pair can match.'
  ),
]

function pairs(eslintSide: EquallIssue[], axeSide: EquallIssue[]): [EquallIssue, EquallIssue][] {
  if (eslintSide.length === 1 && axeSide.length === 1) return [[eslintSide[0], axeSide[0]]]
  const byLine = (side: EquallIssue[]) => {
    const lines = new Map<number, EquallIssue[]>()
    for (const issue of side) if (issue.line != null) lines.set(issue.line, [...(lines.get(issue.line) ?? []), issue])
    for (const list of lines.values()) list.sort((a, b) => (a.column ?? 0) - (b.column ?? 0))
    return lines
  }
  const axeLines = byLine(axeSide)
  return [...byLine(eslintSide)].flatMap(([line, list]) => {
    const twins = axeLines.get(line) ?? []
    return twins.length === list.length ? list.map((issue, i): [EquallIssue, EquallIssue] => [issue, twins[i]]) : []
  })
}

// Merge cross-engine duplicates: when both sides of an equivalence pair fired in the same
// file and the match is UNAMBIGUOUS, keep the eslint issue and credit both engines on it
// (`scanners`). Unambiguous means that both sides have the same number of findings on the same
// line, or exactly one finding each in the file. The survivor is chosen by engine,
// never by which side has a line: axe findings can carry a source line too (derived when it
// is certain), and the eslint side must stay the survivor so its fields — and fingerprint —
// are unchanged.
//
// Deliberately conservative: an axe finding without a line, among several occurrences, cannot be
// paired with certainty, so ambiguous cases keep BOTH issues.
// Over-counting a duplicate is a visible, known cost; silently dropping a real finding is
// not acceptable.
//
// Runs before deduplicateIssues and before fingerprinting: the survivor keeps every field
// it had (rule id, snippet, criteria), so its fingerprint — and diff-aware identity — is
// exactly what it would have been without the merge.
export function mergeCrossEngineDuplicates(issues: EquallIssue[]): EquallIssue[] {
  const dropped = new Set<EquallIssue>()
  const credited = new Map<EquallIssue, { scanners: string[]; merged: string[] }>()
  for (const [survivor, twin] of equivalentPairs(issues)) {
    dropped.add(twin)
    // The twin's fields are final here, so its fingerprint is the one it would carry
    // unmerged. Recorded so a consumer can tell a twin merged back from a twin fixed.
    credited.set(survivor, { scanners: [survivor.scanner, twin.scanner], merged: [fingerprint(twin)] })
  }

  if (dropped.size === 0) return issues
  return issues
    .filter((issue) => !dropped.has(issue))
    .map((issue) => {
      const merge = credited.get(issue)
      return merge ? { ...issue, scanners: merge.scanners, merged_fingerprints: merge.merged } : issue
    })
}

// The findings of the two engines that are the same defect: [eslint side, axe side].
export function equivalentPairs(issues: EquallIssue[]): [EquallIssue, EquallIssue][] {
  // file_path → scanner_rule_id → issues
  const byFileAndRule = new Map<string, Map<string, EquallIssue[]>>()
  for (const issue of issues) {
    let rules = byFileAndRule.get(issue.file_path)
    if (!rules) {
      rules = new Map()
      byFileAndRule.set(issue.file_path, rules)
    }
    const list = rules.get(issue.scanner_rule_id)
    if (list) list.push(issue)
    else rules.set(issue.scanner_rule_id, [issue])
  }

  const found: [EquallIssue, EquallIssue][] = []
  for (const rules of byFileAndRule.values()) {
    for (const { eslint, axe } of RULE_EQUIVALENCE) {
      found.push(...pairs(rules.get(eslint) ?? [], axe.flatMap((id) => rules.get(id) ?? [])))
    }
  }
  return found
}
