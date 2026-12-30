// What one scan accepts to read. A file over a limit is never dropped silently: it is listed in
// `unchecked`, so no criterion reads as supported because of it.
import type { FileType, ScanContext, UncheckedFile } from '../types.js'

export const MAX_FILE_BYTES = 2 * 1024 * 1024
// The time a file takes follows its number of tags, not its size: a large page can be mostly script.
export const MAX_TAGS = 10_000
export const MAX_TAGS_ASTRO = 2_000 // its parser gets slow much earlier
export const TIME_LIMIT_MS = 10 * 60_000

export const OVER_LIMIT_REASON: UncheckedFile['reason'] = 'limit_reached'
export const OUT_OF_TIME_REASON: UncheckedFile['reason'] = 'limit_reached'

export function sizeLimitText(bytes: number): string | null {
  return bytes > MAX_FILE_BYTES ? `it is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB` : null
}

// Which limit a file is over, or null. Tags are counted in the source as written, scripts included.
export function fileLimitText(content: string, type: FileType): string | null {
  const size = sizeLimitText(Buffer.byteLength(content))
  if (size) return size
  const max = type === 'astro' ? MAX_TAGS_ASTRO : MAX_TAGS
  let tags = 0
  for (const _ of content.matchAll(/<[a-zA-Z]/g)) if (++tags > max) return `it has more than ${max} tags`
  return null
}

interface Budget { end: number; started: Set<string>; skipped: Set<string> }
const budgets = new WeakMap<ScanContext, Budget>()

export function startTimeLimit(context: ScanContext, ms: number): void {
  budgets.set(context, { end: performance.now() + ms, started: new Set(), skipped: new Set() })
}

// True when the scan has used its time: the file is then listed as not checked by this scanner.
// Asked between files, because the check of one file cannot be interrupted.
export function outOfTime(context: ScanContext, scanner: string, filePath: string): boolean {
  const budget = budgets.get(context)
  if (!budget) return false
  if (performance.now() < budget.end) {
    budget.started.add(filePath)
    return false
  }
  budget.skipped.add(filePath)
  context.unchecked?.push({ scanner, file_path: filePath, reason: OUT_OF_TIME_REASON })
  return true
}

// True when the time ran out before any scanner started the file: nothing else should read it.
export function neverStarted(context: ScanContext, filePath: string): boolean {
  const budget = budgets.get(context)
  return budget !== undefined && budget.skipped.has(filePath) && !budget.started.has(filePath)
}

// How many files at least one scanner had no time to check.
export function countOutOfTime(context: ScanContext): number {
  return budgets.get(context)?.skipped.size ?? 0
}
