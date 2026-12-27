import { describe, it, expect } from 'vitest'
import {
  delimitedBlocks,
  elementBlocks,
  firstTemplateContent,
  replaceBlocks,
  returnedMarkup,
  type Span,
} from '../utils/markup-scan.js'
import { markupRegion } from '../utils/source-location.js'

// Each search must give exactly what a direct pattern gives. The patterns are the reference
// here and are not shipped: they read the text again from every opening.
const NAMES = ['template', 'textarea', 'title', 'noscript', 'xmp', 'script', 'style']

const group = (pattern: RegExp, text: string): Span | null => (pattern.exec(text)?.indices?.[1] as Span | undefined) ?? null
const matches = (pattern: RegExp, text: string): Span[] =>
  [...text.matchAll(pattern)].map((m): Span => [m.index, m.index + m[0].length])

const CHECKS: { name: string; actual: (text: string) => unknown; reference: (text: string) => unknown }[] = [
  {
    name: 'firstTemplateContent',
    actual: firstTemplateContent,
    reference: (t) => group(/<template[^>]*>([\s\S]*?)<\/template>/d, t),
  },
  {
    name: 'returnedMarkup',
    actual: returnedMarkup,
    reference: (t) =>
      group(/return\s*\(\s*([\s\S]*?)\s*\)\s*[;\n}]/d, t) ?? group(/return\s+(<[\s\S]*?>[\s\S]*?<\/[\s\S]*?>)/d, t),
  },
  {
    name: 'delimitedBlocks, script',
    actual: (t) => delimitedBlocks(t, '<script', '</script>'),
    reference: (t) => matches(/<script[\s\S]*?<\/script>/g, t),
  },
  {
    name: 'delimitedBlocks, HTML comment',
    actual: (t) => delimitedBlocks(t, '<!--', '-->'),
    reference: (t) => matches(/<!--[\s\S]*?-->/g, t),
  },
  {
    name: 'delimitedBlocks, JSX comment',
    actual: (t) => delimitedBlocks(t, '{/*', '*/}'),
    reference: (t) => matches(/\{\/\*[\s\S]*?\*\/\}/g, t),
  },
  {
    name: 'elementBlocks',
    actual: (t) => elementBlocks(t, NAMES),
    reference: (t) => matches(/<(template|textarea|title|noscript|xmp|script|style)(?=[\s/>])[\s\S]*?<\/\1\s*>/gi, t),
  },
]

const EDGE_CASES = [
  '',
  // templates
  '<template><p>a</p></template>',
  '<template lang="pug">a</template><template>b</template>',
  '<template><template>a</template>b</template>',
  '<template></template>',
  '<template',
  '<template>a',
  '</template><template>a</template>',
  '<template a="</template>">b</template>',
  '<template-x>a</template>',
  // returns
  'return (<p>a</p>)\n',
  'return(<p>a</p>);',
  'return (\n  <p>a</p>\n  )}',
  'return (\n  <p>{f(x)}</p>\n)',
  'return (   )  \n',
  'return ()',
  'return (a) b\nreturn (c);',
  'return ( a ) ; b )\n',
  'return (a)\r\n',
  'return (a)  ;',
  'return <p>a</p>',
  'return <p>a</p',
  'return <a></>',
  'return </a>b</a>',
  'return <br/> </p>',
  'return a\nreturn <p>b</p>',
  'return\n\n<p>a</p> return (b)',
  'myreturn (<i>a</i>)\n',
  // comments
  '<!-- a --><!-- b -->',
  '<!--><p>-->',
  '<!-->',
  '<!---->',
  '<!-- a <!-- b --> c -->',
  '{/* a */}{/* b */}',
  '{/*/}',
  '{/**/}',
  '{/* a */ } b */}',
  // elements
  '<script>a</script><script src="b"></script>',
  '<script',
  '<SCRIPT>a</script ><Title>b</TITLE\n>',
  '<title>a<title>b</title>c</title>',
  '<textarea><title>a</title></textarea>',
  '<title>a<textarea>b</textarea>',
  '<styled>a</styled><style/>b</style>',
  '<script>a</scripts></script>',
  '<ſcript>a</script>',
]

describe('markup searches agree with the direct patterns', () => {
  for (const { name, actual, reference } of CHECKS) {
    it(`${name}: named cases`, () => {
      for (const text of EDGE_CASES) expect(actual(text), JSON.stringify(text)).toEqual(reference(text))
    })

    it(`${name}: generated inputs`, () => {
      const pieces = [
        '<template', '<template>', '</template>', '<title>', '</title>', '</TITLE >', '<script', '</script>', '<Style ', '</style>',
        '<!--', '-->', '{/*', '*/}', 'return', 'return (', 'return <', '(', ')', ');', '<', '</', '>', '/', '-', '*', '}', ';', '\n', ' ', 'a',
      ]
      let state = 23
      const next = (n: number) => {
        state = (state + 0x6d2b79f5) | 0
        let x = Math.imul(state ^ (state >>> 15), 1 | state)
        x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
        return ((x ^ (x >>> 14)) >>> 0) % n
      }
      const seen = new Set<string>()
      let found = 0
      for (let n = 0; n < 20000; n++) {
        let text = ''
        for (let k = next(24); k >= 0; k--) text += pieces[next(pieces.length)]
        seen.add(text)
        const expected = reference(text)
        if (Array.isArray(expected) && expected.length > 0) found++
        // Compared as text first: a matcher call per input would dominate the run.
        if (JSON.stringify(actual(text)) !== JSON.stringify(expected)) expect(actual(text), JSON.stringify(text)).toEqual(expected)
      }
      // The inputs differ from each other, and both answers are exercised.
      expect(seen.size).toBeGreaterThan(18000)
      expect(found).toBeGreaterThan(200)
      expect(found).toBeLessThan(19800)
    })
  }
})

describe('replaceBlocks', () => {
  it('replaces each block and keeps the rest', () => {
    expect(replaceBlocks('ab[c]d[e]', [[2, 5], [6, 9]], (b) => b.toUpperCase())).toBe('ab[C]d[E]')
    expect(replaceBlocks('abc', [], () => 'x')).toBe('abc')
  })
})

describe('markupRegion', () => {
  // Lines and columns are read from offsets in this text, so nothing in it may move.
  it('keeps the length and every line break, whatever it blanks', () => {
    const noise = '<!-- a\r\n<img> \u{1F600} -->\n<title>b\r</title>\r\n<script>\n"</p>"\r\n</script>\u2028<TEXTAREA>\né</TEXTAREA >'
    const markup = `<main>\r\n  <p id="kept">text \u{1F600}</p>\n  ${noise}\r  <img src="kept.png">\n</main>`
    const sources: Record<string, string> = {
      tsx: `// \u{1F600} <b>\r\nexport function A() {\n  return (\r\n    ${markup.replace('<main>', '<main>{/* c\r\n<i> */}')}\n  )\n}\r\n`,
      jsx: `const a = 1\r\nexport const B = () => {\n  return <p id="kept">\r\n<img src="kept.png"></p>\n}\n`,
      vue: `<script>\r\nlet a\n</script>\n<template>\r\n${markup}\n</template>\r\n<style>\np {}\n</style>`,
      svelte: `<style>\r\np {}\n</style>\n${markup}`,
      astro: `---\r\nconst a = '<b>'\n---\n${markup}`,
      html: markup,
    }
    const breaks = (text: string) => [...text.matchAll(/[\r\n]/g)].map((m) => [m.index, m[0]])
    for (const [type, source] of Object.entries(sources)) {
      const region = markupRegion(source, type)
      expect(region.length, type).toBe(source.length)
      expect(breaks(region), type).toEqual(breaks(source))
      // Blanked text is spaces; what stays is where it was.
      expect(region.split('').every((c, i) => c === ' ' || region[i] === source[i]), type).toBe(true)
      for (const kept of ['<p id="kept">', '<img src="kept.png">']) expect(region.indexOf(kept), type).toBe(source.indexOf(kept))
      for (const gone of ['<!--', '<title>', '<script>', '<style>', '<TEXTAREA>', '<b>', '<i>']) expect(region, type).not.toContain(gone)
    }
  })
})

describe('markup searches on large files', () => {
  it('take time in proportion to the size', () => {
    const openings = ['<template>', 'return (', 'return <', 'return <a> <', '<script ', '<title>', '<!--', '{/*']
    const files = openings.map((unit) => unit.repeat(Math.ceil(1_000_000 / unit.length)))
    const started = performance.now()
    for (const text of files) for (const { actual } of CHECKS) actual(text)
    expect(performance.now() - started).toBeLessThan(3000)
  })
})
