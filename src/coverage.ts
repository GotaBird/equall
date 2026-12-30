import type {
  ScannerAdapter,
  FileEntry,
  CoverageReport,
  CriterionCoverage,
  CoverageStatus,
  ReclassifiedRule,
  UncheckedFile,
  WcagLevel,
} from './types.js'

// How many files could not be fully checked. The reading level (3.1.5, AAA) is skipped on a page
// that is not in English: a gap for a AAA target, where 3.1.5 has a verdict and loses its
// support, and outside the question for any other target.
export function countNotFullyChecked(unchecked: UncheckedFile[] = [], target: WcagLevel = 'AA'): number {
  return new Set(unchecked
    .filter((u) => target === 'AAA' || u.reason !== 'language_skipped' || u.scanner !== 'readability')
    .map((u) => u.file_path)).size
}

// Honest coverage (T1.3): classify every criterion the active scanners are CAPABLE of
// by whether it was genuinely exercised on THIS scan's files.
//
// - `auto`    a scanner that received eligible files exercised it (and it isn't partial)
// - `partial` a scanner exercised it but only partially statically (e.g. contrast disabled)
// - `manual`  capable, but no scanner with eligible files covered it here → verify another way
//
// The rule that fixes the dishonesty: a scanner counts only if it analysed at least one file.
// `analysed` names the scanners that did, as they recorded it themselves; without it, a scanner
// counts when the scan has a file of one of its `fileTypes`. "Capable" is never "tested".
// A scanner that failed outright (`failed`) exercised nothing: it never counts as having run,
// so its criteria fall back to `manual` instead of being credited as tested.
export function computeCoverage(
  scanners: ScannerAdapter[],
  files: FileEntry[],
  failed: ReadonlySet<string> = new Set(),
  analysed?: ReadonlySet<string>,
): CoverageReport {
  const ran = scanners.filter((s) => !failed.has(s.name)
    && (analysed ? analysed.has(s.name) : files.some((f) => s.fileTypes.includes(f.type))))

  // Criteria only partially testable, declared by the scanners that actually ran.
  const partialSet = new Set(ran.flatMap((s) => s.partialCriteria ?? []))

  // criterion → names of ran scanners that cover it
  const exercisedBy = new Map<string, string[]>()
  for (const s of ran) {
    for (const c of s.coveredCriteria) {
      const list = exercisedBy.get(c) ?? []
      list.push(s.name)
      exercisedBy.set(c, list)
    }
  }

  // Universe = what ALL active scanners are capable of (so capable-but-not-run shows as manual).
  const universe = [...new Set(scanners.flatMap((s) => s.coveredCriteria))].sort()

  const criteria: CriterionCoverage[] = universe.map((criterion) => {
    const coverers = exercisedBy.get(criterion) ?? []
    let status: CoverageStatus
    if (coverers.length === 0) status = 'manual'
    else if (partialSet.has(criterion)) status = 'partial'
    else status = 'auto'
    return { criterion, status, scanners: coverers }
  })

  return report(criteria)
}

function report(criteria: CriterionCoverage[]): CoverageReport {
  const counts: Record<CoverageStatus, number> = { auto: 0, partial: 0, manual: 0 }
  for (const c of criteria) counts[c.status]++

  return {
    criteria,
    counts,
    auto_criteria: criteria.filter((c) => c.status === 'auto').map((c) => c.criterion),
  }
}

// A scanner that left a file unchecked did not fully test its criteria: a failure can hide in that
// file. They become `partial`, however many files were checked: a scanner that checked none is not
// in the `scanners` of a criterion, so what each one covers is read from the scanners themselves.
export function withUncheckedFiles(coverage: CoverageReport, unchecked: UncheckedFile[], scanners: ScannerAdapter[]): CoverageReport {
  const incomplete = new Set(unchecked.map((u) => u.scanner))
  const missed = new Set(scanners.filter((s) => incomplete.has(s.name)).flatMap((s) => s.coveredCriteria))
  return report(coverage.criteria.map((c) =>
    c.status === 'auto' && missed.has(c.criterion) ? { ...c, status: 'partial' } : c))
}

// The honest "criteria_tested" set — the criteria genuinely EXERCISED on this
// scan, the source of truth for the verdict and the POUR n/a gating. It starts from the
// coverage `auto` set (a scanner with eligible files actually exercised the criterion,
// not merely capable of it) and REMOVES any criterion reclassified out of violations on
// a fragment scan: a page-level rule (e.g. html-has-lang → 3.1.1, bypass → 2.4.1,
// document-title → 2.4.2) cannot be verified on a fragment, so it must not be reported as
// tested. Conservative by design — it under-claims rather than over-claims coverage.
export function honestTestedCriteria(
  coverage: CoverageReport,
  reclassified: ReclassifiedRule[]
): string[] {
  const removed = new Set(reclassified.flatMap((r) => r.wcag_criteria))
  return coverage.auto_criteria.filter((c) => !removed.has(c))
}

// The anti-"done" verdict (T1.3): the lines shown when static analysis found nothing to fix.
// It must NEVER claim the code is clean/done — only that automated checks found no failures,
// and always point at what automation cannot see. Returns plain lines (no ANSI).
export function formatNoFailureVerdict(coverage: CoverageReport | undefined): string[] {
  const lines = ['No automated failures found — automation is not the whole picture.']
  if (coverage) {
    const { auto, partial, manual } = coverage.counts
    lines.push(`${auto} criteria auto-tested · ${partial} partial · ${manual} need manual review.`)
  }
  lines.push('Automated tools catch ~30–40% of a11y issues. Run the rendered check and manual review (keyboard, screen reader, contrast in context) before calling it done.')
  return lines
}
