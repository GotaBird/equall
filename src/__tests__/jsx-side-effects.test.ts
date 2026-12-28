import { describe, expect, it } from 'vitest'
import { scanBuffer } from '../scan.js'
import { jsxMarkup } from '../utils/jsx-markup.js'
import type { ScanResult } from '../types.js'

// Reading a whole file must not count a defect twice, tie an identity to a position, or let one
// component change what is said of another.

const scan = (source: string, name = 'A.tsx') => scanBuffer(source, name)
const counted = (r: ScanResult) => r.issues.filter((i) => !i.review_only && i.wcag_criteria.length > 0).map((i) => [i.scanner_rule_id, i.line])
const review = (r: ScanResult) => r.issues.filter((i) => i.review_only).map((i) => [i.scanner_rule_id, i.line])
const ICON = '<button><svg /></button>'

describe('a defect the lint rules and axe-core both see', () => {
  it.each([
    ['on two lines', '<div>\n<img src="a.png" />\n<img src="b.png" />\n</div>', [2, 3]],
    ['on one line', '<div><img src="a.png" /><img src="b.png" /></div>', [1, 1]],
  ])('is counted once, %s', async (_, markup, lines) => {
    const r = await scan(`export const A = () => ${markup}`)
    expect(counted(r)).toEqual(lines.map((line) => ['jsx-a11y/alt-text', line]))
    for (const issue of r.issues) expect(issue.scanners).toEqual(['eslint-jsx-a11y', 'axe-core'])
    expect(new Set(r.issues.flatMap((i) => i.merged_fingerprints ?? [])).size).toBe(2)
  })

  it('and a defect only one of them sees is kept', async () => {
    const r = await scan('export const A = () => <div>\n<img src="a.png" />\n<img src="b.png" />\n<img src="c.png" {...p} />\n</div>')
    expect(counted(r)).toContainEqual(['jsx-a11y/alt-text', 2])
    expect(counted(r)).toContainEqual(['jsx-a11y/alt-text', 3])
  })
})

describe('the identity of a finding', () => {
  const SOURCES = {
    'before a script component': `const A = () => <button className="a" />\nconst B = () => <Script src="x" />\nconst C = () => <p>${ICON}</p>`,
    'around a text field': 'const A = () => <button><textarea>{<Icon size={1} />}</textarea></button>\nconst B = () => <a href="/x"><Title /><Icon /></a>',
    'with a shared id': 'const A = () => <input id="email" />\nconst B = () => <label htmlFor="email">Email</label>',
  }
  it.each(Object.entries(SOURCES))('does not depend on its position, %s', async (_, source) => {
    const before = await scan(source)
    const after = await scan(`// a line added above\n// and another\n${source}`)
    expect(before.issues.length).toBeGreaterThan(0)
    expect(after.issues.map((i) => i.fingerprint).sort()).toEqual(before.issues.map((i) => i.fingerprint).sort())
    expect(JSON.stringify(before.issues)).not.toMatch(/data-eq-|\u2063/)
  })
})

describe('an element that closes itself', () => {
  it.each(['<textarea />', '<iframe title="x" />', '<script src="x" />', '<Textarea />', '<Select />', '<Title />', '<Table />', '<button aria-label="x" />', '<div />', '<Icon />'])('does not hide the components after it: %s', async (element) => {
    const r = await scan(`const A = () => <label>Notes ${element}</label>\nconst B = () => <main>${ICON}</main>`)
    expect(counted(r)).toContainEqual(['button-name', 2])
  })
})

describe('an element that closes itself last in its parent', () => {
  it('stays as written when the parent closes it, so the snippets around it do not change', async () => {
    const r = await scan('const A = () => <main><button><div className="x" /></button></main>')
    expect(r.issues.find((i) => i.scanner_rule_id === 'button-name')!.html_snippet).toBe('<button><div classname="x"></div></button>')
    expect(jsxMarkup('const A = () => <button><div /></button>', 'tsx')).toBe('<button><div /></button>')
  })
})

describe('an element that closes itself last in a link', () => {
  it('is closed, so the link does not take in what follows', async () => {
    const r = await scan('const A = () => <main><a href="/"><div className="x" /></a><p>Text</p></main>')
    expect(r.issues.find((i) => i.scanner_rule_id === 'link-name')!.html_snippet).toBe('<a href="/"><div classname="x"></div></a>')
  })
})

describe('the same id in two components', () => {
  it('is for review too when the label is held in a variable', async () => {
    const r = await scan('const A = () => {\n  const label = <label htmlFor="email">Email</label>\n  return <form>{label}<input id="email" /></form>\n}')
    expect(review(r)).toContainEqual(['label', 3])
    expect(counted(r)).toEqual([])
  })

  it('does not name a field: the finding is for review, since both can be on the page', async () => {
    const r = await scan('const A = () => <input id="email" />\nconst B = () => <label htmlFor="email">Email</label>')
    expect(counted(r)).toEqual([])
    expect(review(r)).toContainEqual(['label', 1])
    expect(r.issues.find((i) => i.scanner_rule_id === 'label')!.html_snippet).toBe('<input id="email">')
  })

  it('links a label and its field in each', async () => {
    const field = '<form><label htmlFor="q">Search</label><input id="q" /></form>'
    const r = await scan(`const A = ({ x }) => x ? ${field} : ${field}\nconst B = () => ${field}`)
    expect(r.issues.filter((i) => i.scanner === 'axe-core')).toEqual([])
  })

  it('is only for review when another component refers to the field', async () => {
    const r = await scan('const A = () => <input id="q" />\nconst B = () => <form><label htmlFor="q">Search</label><input id="q" /></form>')
    expect(review(r)).toContainEqual(['label', 1])
    expect(counted(await scan('const A = () => <input id="q" />\nconst B = () => <p id="q">x</p>'))).toEqual([['label', 1]])
  })
})

describe('markup given in an attribute', () => {
  it('is read, for review only', async () => {
    const r = await scan(`const A = () => <Route element={<main>\n${ICON}\n<select><option>x</option></select>\n</main>} />`)
    expect(counted(r)).toEqual([])
    expect(review(r)).toEqual(expect.arrayContaining([['button-name', 2], ['select-name', 3]]))
  })
})

describe('a file that cannot be parsed', () => {
  const BROKEN = 'export const A = () => { return (<main><button onClick={></button></main>) }'
  it('is listed only for the scanners that read this type of file', async () => {
    const r = await scan(BROKEN)
    expect(r.unchecked!.map((u) => u.scanner)).toEqual(['axe-core', 'eslint-jsx-a11y'])
  })

  it('is not said to be read with a fallback when axe-core is off', async () => {
    const r = await scanBuffer(BROKEN, 'A.tsx', { disableScanners: ['axe-core'] })
    expect(r.unchecked!.map((u) => u.scanner)).toEqual(['eslint-jsx-a11y'])
    expect(r.diagnostics!.filter((d) => d.startsWith('[jsx]'))).toEqual([])
  })
})
