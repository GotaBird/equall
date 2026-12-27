import { describe, it, expect, vi } from 'vitest'
import { runScan, scanBuffer } from '../scan.js'

const thrown = vi.hoisted(() => ({ value: undefined as unknown }))

vi.mock('../confidence/index.js', () => ({
  computeConfidenceFlags: () => {
    throw thrown.value
  },
}))

const LINE = '[confidence] the image alt advice could not be computed'

describe('confidence flags', () => {
  it.each([
    ['an error', new Error('unexpected'), 'unexpected'],
    ['an object that cannot be converted to text', Object.create(null), 'unknown error'],
    ['an error whose message is not a text', Object.assign(new Error(), { message: 42 }), '42'],
  ])('never fail a scan: the findings are kept and the gap is reported (%s)', async (_, value, reason) => {
    thrown.value = value
    const result = await scanBuffer('<img src="a.png">', 'a.html')
    expect(result.issues.map((i) => i.scanner_rule_id)).toContain('image-alt')
    expect(result.confidence_flags).toEqual([])
    expect(result.diagnostics).toContain(`${LINE}: ${reason}`)
  })

  it('never fail a scan with nothing to check either', async () => {
    thrown.value = new Error('unexpected')
    const result = await runScan({ files: [] })
    expect(result.confidence_flags).toEqual([])
    expect(result.diagnostics).toContain(`${LINE}: unexpected`)
  })
})
