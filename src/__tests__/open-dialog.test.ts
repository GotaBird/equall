import { describe, it, expect } from 'vitest'
import { scanBuffer } from '../scan.js'

const axeRules = async (html: string, file = 'a.html') =>
  (await scanBuffer(html, file)).issues.filter((i) => i.scanner === 'axe-core').map((i) => i.scanner_rule_id)

describe('axe-core findings that depend on what is on screen', () => {
  const DIALOG = '<dialog open><p>Hello</p></dialog>'

  it.each([
    ['a.html', `<main>${DIALOG}<img src="a.png"><input type="text"></main>`],
    ['a.vue', `<template><main>${DIALOG}<img src="a.png"><input type="text"></main></template>`],
    ['a.svelte', '<main><dialog open={shown}><p>Hello</p></dialog><img src="a.png"><input type="text"></main>'],
  ])('are kept beside an open dialog (%s)', async (file, html) => {
    expect(await axeRules(html, file)).toEqual(expect.arrayContaining(['image-alt', 'label']))
  })

  const page = (body: string, head = '') =>
    `<!doctype html><html lang="en"><head><title>t</title>${head}</head><body>${body}</body></html>`

  // A modal closed by its stylesheet, which is not loaded: correct in a browser.
  it('include focusable content hidden from assistive technology, for review only', async () => {
    const modal = '<div class="modal fade" tabindex="-1" aria-hidden="true"><button type="button">Close</button><a href="/help">Help</a></div>'
    const r = await scanBuffer(page(`<main><h1>Hi</h1></main>${modal}`, '<link rel="stylesheet" href="modal.css">'), 'a.html')
    const found = r.issues.filter((i) => i.scanner_rule_id === 'aria-hidden-focus')
    expect(found).toHaveLength(1)
    expect(found[0].review_only).toBe(true)
    expect(found[0].review_reason).toContain('stylesheet')
    expect(r.score).toBe(100)
    expect(r.summary.criteria_failed).not.toContain('4.1.2')
    expect(r.criterion_conformance!.find((c) => c.criterion === '4.1.2')!.verdict).not.toBe('fail')
  })

  it.each([
    ['the main landmark', '<h1>Hi</h1><p>Text</p>', ['landmark-one-main']],
    ['the level-one heading', '<main><p>Text</p></main>', ['page-has-heading-one']],
    // Both are reported on the same element without a criterion, so the dedup keeps the first.
    ['both', '<p>Text</p>', ['landmark-one-main']],
  ])('include best practices on a page missing %s', async (_, body, expected) => {
    const rules = await axeRules(page(body))
    expect(rules.filter((r) => r === 'landmark-one-main' || r === 'page-has-heading-one')).toEqual(expected)
  })
})
