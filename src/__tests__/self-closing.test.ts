import { describe, expect, it } from 'vitest'
import { closeHidingElements } from '../utils/self-closing.js'
import { scanBuffer } from '../scan.js'

const FILES: [string, (markup: string) => string][] = [
  ['A.tsx', (m) => `export function A() {\n  return (<main>${m}</main>)\n}\n`],
  ['a.jsx', (m) => `export function A() {\n  return (<main>${m}</main>)\n}\n`],
  ['a.svelte', (m) => `<main>${m}</main>`],
  ['a.vue', (m) => `<template><main>${m}</main></template>`],
  ['a.astro', (m) => `---\nconst a = 1\n---\n<main>${m}</main>`],
]
const names = async (file: string, source: string) =>
  (await scanBuffer(source, file)).issues.filter((i) => ['button-name', 'link-name'].includes(i.scanner_rule_id)).map((i) => i.scanner_rule_id)

describe.each(FILES)('a hidden icon before a text, in %s', (file, wrap) => {
  it.each([
    '<button><Icon aria-hidden="true" /> Save</button>',
    '<button><span aria-hidden="true" /> Save</button>',
    '<a href="/x"><Icon.Home aria-hidden="true" size={12} /> Home</a>',
    '<button><i hidden /><b>Save</b></button>',
    '<a href="/x"><Icon aria-hidden="true" /><img alt="" src="/a.png" /> Home</a>',
  ])('does not hide the text: %s', async (markup) => {
    expect(await names(file, wrap(markup))).toEqual([])
  })

  it('does not hide the elements that follow either: an empty button is reported', async () => {
    expect(await names(file, wrap('<Icon aria-hidden="true" /><button></button>'))).toEqual(['button-name'])
  })

  it('still reports a button that only has the icon', async () => {
    expect(await names(file, wrap('<button><Icon aria-hidden="true" /></button>'))).toEqual(['button-name'])
  })
})

describe('closing the elements that hide what they contain', () => {
  it.each([
    // Not hiding, nothing after, void, foreign, or already closed.
    '<p><Icon size="1" /> x</p>',
    '<p><Icon aria-hidden="false" /> x</p>',
    '<p><Icon className="size-4 hidden md:block" /> x</p>',
    '<p><Icon title="it is hidden " /> x</p>',
    '<p><Icon aria-hidden=trueish /> x</p>',
    '<p><Icon aria-hidden="true" />\n</p>',
    '<p><img aria-hidden="true" src="a" /> x</p>',
    '<svg><g aria-hidden="true" /><path /></svg>',
    '<svg aria-hidden="true" /> x',
    '<p><i aria-hidden="true"></i> x</p>',
    '<!-- <Icon aria-hidden="true" /> --> x',
    '<p title=\'<Icon aria-hidden="true" /> x\'>y</p>',
    '<Row label={ hidden /> x} /> y',
    '<p>1 / 2 > 0 <br/> it\'s <b>fine</b></p>',
  ])('leaves this as written: %s', (html) => {
    expect(closeHidingElements(html)).toBe(html)
  })

  it('reads an unquoted value', () => {
    expect(closeHidingElements('<Icon aria-hidden=true /> x')).toBe('<Icon aria-hidden=true ></Icon> x')
    expect(closeHidingElements('<Icon aria-hidden=true/> x')).toBe('<Icon aria-hidden=true></Icon> x')
  })

  it('reads values that hold a `>`', () => {
    expect(closeHidingElements('<Icon on:click={() => { go("}") }} aria-hidden="true" /> x')).toBe(
      '<Icon on:click={() => { go("}") }} aria-hidden="true" ></Icon> x')
  })

  it('takes time in proportion to the text', () => {
    const started = performance.now()
    for (const unit of ['<a ', '<a {', '<a "', '<a/>', '<i hidden/>', '<svg>', '<!--', '<i hidden/>   ']) closeHidingElements(unit.repeat(200_000) + '/>')
    expect(performance.now() - started).toBeLessThan(3000)
  })
})
