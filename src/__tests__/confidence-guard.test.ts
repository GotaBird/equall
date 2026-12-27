import { describe, it, expect, vi } from 'vitest'
import { runScan, scanBuffer } from '../scan.js'

vi.mock('../confidence/index.js', () => ({
  computeConfidenceFlags: () => {
    throw new Error('unexpected')
  },
}))

describe('confidence flags', () => {
  it('never fail a scan: the findings are kept and the gap is reported', async () => {
    const result = await scanBuffer('<img src="a.png">', 'a.html')
    expect(result.issues.map((i) => i.scanner_rule_id)).toContain('image-alt')
    expect(result.confidence_flags).toEqual([])
    expect(result.diagnostics).toContain('[confidence] the image alt advice could not be computed: unexpected')
  })

  it('never fail a scan with nothing to check either', async () => {
    const result = await runScan({ files: [] })
    expect(result.confidence_flags).toEqual([])
    expect(result.diagnostics).toContain('[confidence] the image alt advice could not be computed: unexpected')
  })
})
