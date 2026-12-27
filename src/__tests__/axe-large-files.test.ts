import { describe, it, expect } from 'vitest'
import { JSDOM, VirtualConsole } from 'jsdom'
import { AxeScanner, runAxe } from '../scanners/axe-scanner.js'
import { wrapFragment } from '../utils/html-extract.js'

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
    // Takes 4 to 12 seconds depending on the machine, and well over a minute if the sibling
    // list is read again for each finding. The bound sits between the two.
    expect(elapsed).toBeLessThan(35_000)
  }, 180_000)
})

// The scanner gives axe a fixed list of each element's children. That is only right as long as
// axe leaves the document's structure alone while it runs.
describe('child lists during an axe run', () => {
  const open = (html: string) =>
    new JSDOM(wrapFragment(html), { runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: new VirtualConsole() })

  // Every node whose `children` differs from its actual element children.
  const stale = (document: Document): string[] => {
    const out: string[] = []
    const visit = (node: Element | Document) => {
      const actual = Array.from(node.childNodes).filter((n): n is Element => n.nodeType === 1)
      const listed = Array.from(node.children)
      if (listed.length !== actual.length || listed.some((el, i) => el !== actual[i])) out.push(node.nodeName)
      actual.forEach(visit)
    }
    visit(document)
    return out
  }

  const TAGS = ['wcag2a', 'wcag21a', 'wcag22a', 'wcag2aa', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'wcag21aaa', 'wcag22aaa', 'best-practice']
  const IMAGES = '<img src="a.png"><img src="a.png">'

  const DOCUMENTS: Record<string, string> = {
    'nested lists': `<ul><li>a<ul><li>${IMAGES}</li><li><a href="#"></a></li></ul></li><div>b</div></ul><ol><p>c</p></ol><dl><dt>d</dt><dd>e</dd><p>f</p></dl>`,
    tables: `<table><caption>t</caption><colgroup><col><col></colgroup><thead><tr><th>a</th><th></th></tr></thead><tbody><tr><td headers="x">1</td><td>${IMAGES}</td></tr></tbody></table>`,
    'SVG and MathML': `<svg role="img"><g><path d="M0 0"/><path d="M1 1"/></g></svg><math><mrow><mi>x</mi><mo>+</mo></mrow></math>${IMAGES}`,
    'iframes and templates': `<iframe src="about:blank"></iframe><iframe srcdoc="<p>a</p>"></iframe><template>${IMAGES}</template><div><template><p>b</p></template>${IMAGES}</div>`,
    'custom elements': `<x-card><x-title></x-title><button></button><button></button></x-card><x-card>${IMAGES}</x-card>`,
    'forms and dialogs': `<form><input type="text"><input type="text"><select><option>a</option><option>b</option></select><fieldset><legend></legend><input type="radio" name="r"></fieldset></form><dialog><button></button></dialog><div role="dialog" aria-modal="true"><a href="#"></a></div>`,
    'headings, links and landmarks': `<header><h1></h1></header><nav><a href="#a"></a><a href="#a"></a></nav><main><h4>a</h4><h2></h2><p><b>b</b></p><p>c</p></main><main></main><footer></footer>`,
    'many siblings': `<main>${'<div tabindex="0"><img src="a.png"></div>'.repeat(60)}</main>`,
    'a full document': `<!DOCTYPE html><html><head><meta name="viewport" content="user-scalable=no"><style>p{color:red}</style></head><body>${IMAGES}<p id="d">a</p><p id="d">b</p></body></html>`,
  }

  for (const [name, html] of Object.entries(DOCUMENTS)) {
    it(`still match the document afterwards: ${name}`, async () => {
      const dom = open(html)
      try {
        const results = await runAxe(dom, TAGS)
        expect(results.violations.length).toBeGreaterThan(0)
        expect(stale(dom.window.document)).toEqual([])
      } finally {
        dom.window.close()
      }
    }, 30_000)
  }

  it('would be reported here if the document changed', async () => {
    const dom = open(DOCUMENTS['many siblings'])
    try {
      await runAxe(dom, TAGS)
      const { document } = dom.window
      document.querySelector('main')!.append(document.createElement('div'))
      expect(stale(document)).toEqual(['MAIN'])
    } finally {
      dom.window.close()
    }
  }, 30_000)
})
