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

  it('include focusable content hidden from assistive technology', async () => {
    expect(await axeRules('<main><div aria-hidden="true"><button>Close</button></div></main>')).toContain('aria-hidden-focus')
  })
})
