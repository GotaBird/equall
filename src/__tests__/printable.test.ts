import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatAnnotations, formatStepSummary } from '../ci/diff-gate.js'
import type { DiffScanResult } from '../diff-scan.js'
import { printDiffResult } from '../output/diff.js'
import { printable, printableText } from '../output/printable.js'
import { printResult } from '../output/terminal.js'
import { runScan } from '../scan.js'

// Text from the scanned project is printed as text, whatever it holds.

const NAME = 'a\n::notice::b\u001b[31m`c`.html'
const ESC = String.fromCharCode(27)

function printed(run: () => void): string {
  const lines: string[] = []
  const log = vi.spyOn(console, 'log').mockImplementation((...args) => { lines.push(args.join(' ')) })
  try {
    run()
  } finally {
    log.mockRestore()
  }
  return lines.join('\n')
}
afterEach(() => vi.restoreAllMocks())

const scan = () => runScan({ files: [{ path: NAME, content: '<main><img src="x.png"><img src="x.png" alt="x\n::notice::y.png"></main>' }] })
const isPlain = (text: string) => {
  expect(text).not.toContain(ESC)
  expect(text.split('\n').filter((line) => /^\s*::/.test(line))).toEqual([])
}

describe('printed text', () => {
  it.each([
    ['a\nb', 'a\\nb'],
    ['a\u001b[0mb', 'a\\u001b[0mb'],
    ['a\u202eb', 'a\\u202eb'],
    ['::notice::a', '\\u003a:notice::a'],
    ['a ##[group]b', 'a #\\u0023[group]b'],
    ['src/[id]/página a::b.tsx', 'src/[id]/página a::b.tsx'],
    ['👩‍💻.html', '👩‍💻.html'],
  ])('%j becomes %j', (text, expected) => {
    expect(printableText(text)).toBe(expected)
  })

  it('keeps the lines of a suggestion, and does not touch the original', () => {
    const issue = { suggestion: 'Fix:\n  one', file_path: 'a\nb', line: 3, ignored: false, wcag_criteria: ['1.1.1'], html_snippet: null }
    expect(printable(issue)).toEqual({ ...issue, file_path: 'a\\nb' })
    expect(issue.file_path).toBe('a\nb')
  })
})

describe('the reports', () => {
  it('print a file name and an attribute value as text', async () => {
    const result = await scan()
    const text = printed(() => printResult(result, { color: false, all: true, showReview: true, showIgnored: true, verbose: true }))
    expect(text).toContain('a\\n::notice::b\\u001b[31m`c`.html')
    isPlain(text)
    expect(result.issues[0].file_path).toBe(NAME) // the result itself is exact
  })

  it('print them as text in the diff report, the annotations and the job summary', async () => {
    const { issues } = await scan()
    const result = {
      merge_base: 'abcdef0', new_issues: issues, new_review_only: [], new_advisory: [], new_ignored: [], legacy_issues: [],
      not_testable: [NAME], excluded: [], unchecked: [{ scanner: 'axe-core', file_path: NAME, reason: 'analysis_error' }],
      summary: { new_count: issues.length, legacy_count: 0, not_testable_count: 1, unchecked_count: 1 },
    } as unknown as DiffScanResult
    isPlain(printed(() => printDiffResult(result, { base: 'main', failOn: 'minor', color: false })))
    // Two names that print the same stay two files for the verdict.
    const twins = { ...result, new_issues: [], unchecked: ['a\\nb.html', 'a\nb.html'].map((file_path) => ({ scanner: 'axe-core', file_path, reason: 'analysis_error' as const })) }
    const verdict = printed(() => printDiffResult({ ...twins, unchecked_legacy: twins.unchecked.slice(0, 1) }, { base: 'main', failOn: 'minor', color: false }))
    expect(verdict).toContain('Check could not be completed')
    const annotations = formatAnnotations(result, 'minor')
    expect(annotations).toHaveLength(issues.length + 1)
    for (const line of annotations) expect(line).toMatch(/^::(error|warning) [^\u0000-\u001f]*$/)
    expect(annotations[0]).toContain('\\u001b[31m`c`.html')
    const summary = formatStepSummary(result, 'main', 'minor')
    isPlain(summary)
    expect(summary).toContain('| `` a\\n::notice::b\\u001b[31m`c`.html')
    expect(formatStepSummary({ ...result, new_issues: [{ ...issues[0], file_path: 'src/a.html' }] }, 'main', 'minor')).toContain('| `src/a.html')
  })
})
