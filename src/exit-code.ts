import { OUT_OF_TIME_REASON } from './utils/limits.js'
import type { ScanResult } from './types.js'

type GateInput = Pick<ScanResult, 'score' | 'scanner_failures' | 'unchecked'> & Partial<Pick<ScanResult, 'scanners_used'>> & {
  summary?: Pick<ScanResult['summary'], 'files_analysed'> & Partial<Pick<ScanResult['summary'], 'files_scanned'>>
}

// Why there is no score, or null when at least one file was analysed. axe-core reads every type of
// file: when it ran and nothing is `unchecked`, the files were read and hold no markup.
export function noScoreText(result: Omit<GateInput, 'score'>): string | null {
  if (result.summary?.files_analysed !== 0) return null
  const readAll = result.scanners_used?.some((s) => s.name === 'axe-core') && !result.unchecked?.length
  const files = result.summary.files_scanned ?? 0
  if (!readAll || files === 0) return 'no file could be analysed'
  return files === 1 ? 'the scanned file holds no markup' : `none of the ${files} scanned files holds markup`
}

// What happened to the scanners in `scanner_failures`, or null when there is none. A scanner that
// only met files it cannot parse did not crash: it says how many. Nor did one the time limit stopped.
export function failureText(result: Pick<ScanResult, 'scanner_failures' | 'unchecked'>): string | null {
  const names = result.scanner_failures ?? []
  const onlyUnparsed = (name: string) => {
    const missed = (result.unchecked ?? []).filter((u) => u.scanner === name)
    return missed.some((u) => u.reason === 'parse_error') && missed.every((u) => u.reason !== 'analysis_error')
  }
  const unparsed = names.filter(onlyUnparsed)
  const files = new Set((result.unchecked ?? []).filter((u) => u.reason === 'parse_error' && unparsed.includes(u.scanner)).map((u) => u.file_path)).size
  const late = names.filter((name) => {
    const missed = (result.unchecked ?? []).filter((u) => u.scanner === name)
    return missed.length > 0 && missed.every((u) => u.reason === OUT_OF_TIME_REASON)
  })
  const failed = names.filter((name) => !unparsed.includes(name) && !late.includes(name))
  return [
    failed.length > 0 ? `${failed.join(', ')} failed and checked nothing` : '',
    unparsed.length > 0 ? `${unparsed.join(', ')} could not parse ${files} file${files > 1 ? 's' : ''} and read no other markup` : '',
    late.length > 0 ? `${late.join(', ')} had no time to check any file` : '',
  ].filter(Boolean).join('; ') || null
}

/**
 * Why the score cannot be gated on, or null when it can: nothing was analysed, or a scanner
 * failed on every file it should have read, so its findings are missing from the score.
 */
export function incompleteScanReason(result: GateInput): string | null {
  return noScoreText(result) ?? failureText(result)
}

/**
 * Exit-code policy for `scan`, extracted as a pure function so it is unit-testable
 * (asserting `process.exit` directly is impractical).
 *
 * A scan that ran successfully exits `0` — the score gate is opt-in via
 * `--min-score`, so interactive runs never look like a failure.
 *   0 — scan completed (default), or score is at/above the threshold
 *   1 — `minScore` was given and the score is strictly below it
 *   2 — `minScore` was given and the score cannot be trusted to pass (incompleteScanReason)
 *
 * Process-level errors (thrown during the scan) exit `2` from the CLI's catch
 * handler and never reach this function.
 */
export function computeExitCode(result: GateInput, minScore: number | null): number {
  if (minScore === null) return 0
  if (result.score < minScore) return 1
  return incompleteScanReason(result) ? 2 : 0
}
