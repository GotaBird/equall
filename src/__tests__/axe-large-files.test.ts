import { describe, it, expect } from 'vitest'
import { AxeScanner } from '../scanners/axe-scanner.js'

const ROW = '<div onClick={select} tabIndex={0}><img src="a.png" /></div>\n'

describe('axe-core on large component files', () => {
  it('reports every finding of a file with many of them, in reasonable time', async () => {
    const rows = 1500
    const content = `export function Gallery() {\n  return (\n    <main>\n${ROW.repeat(rows)}    </main>\n  )\n}\n`
    const started = performance.now()
    const issues = await new AxeScanner().scan({
      root_path: '/tmp/test',
      files: [{ path: 'Gallery.tsx', absolute_path: '/tmp/test/Gallery.tsx', content, type: 'tsx' }],
      options: { wcag_level: 'AA', include_patterns: [], exclude_patterns: [] },
    })
    const elapsed = performance.now() - started

    const images = issues.filter((i) => i.scanner_rule_id === 'image-alt')
    expect(images).toHaveLength(rows)
    expect(images.every((i) => !i.review_only)).toBe(true)
    // Takes about a second. The bound is wide so a slow machine passes; what it catches is a
    // cost that grows much faster than the file.
    expect(elapsed).toBeLessThan(12_000)
  }, 180_000)
})
