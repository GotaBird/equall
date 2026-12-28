import type { ScanResult } from './types.js'

type GateInput = Pick<ScanResult, 'score' | 'scanner_failures'> & {
  summary?: Pick<ScanResult['summary'], 'files_analysed'>
}

/**
 * Why the score cannot be gated on, or null when it can: nothing was analysed, or a scanner
 * failed on every file it should have read, so its findings are missing from the score.
 */
export function incompleteScanReason(result: GateInput): string | null {
  if (result.summary?.files_analysed === 0) return 'no file could be analysed'
  const failures = result.scanner_failures ?? []
  return failures.length > 0 ? `${failures.join(', ')} failed and checked nothing` : null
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
