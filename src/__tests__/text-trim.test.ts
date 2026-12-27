import { describe, it, expect } from 'vitest'
import { trimCommentEnd, trimTrailingNumber } from '../utils/text-trim.js'
import { computeConfidenceFlags, imageTags } from '../confidence/index.js'
import { applyIgnoreComments } from '../scan.js'
import type { EquallIssue, FileEntry } from '../types.js'

// Each function must give exactly what a direct pattern gives. The patterns are the reference
// here and are not shipped: they start again at every character of a long run.
const CHECKS: { name: string; actual: (t: string) => unknown; reference: (t: string) => unknown; cases: string[]; pieces: string[] }[] = [
  {
    name: 'trimCommentEnd',
    actual: trimCommentEnd,
    reference: (t) => t.replace(/\s*(?:-->|\*\/\}?)\s*$/g, ''),
    cases: ['', '-->', 'a -->', 'a --> \t', 'a --> b', 'a --> -->', 'a */', 'a */}', 'a */ }', 'a */}}', 'a  ', '{/* x */}\r', 'a -->﻿', 'a */　', '--> */', '->', '/'],
    pieces: ['-->', '--', '>', '*/', '*/}', '}', '*', '/', ' ', '\t', '\r', ' ', '﻿', '​', '᠎', 'a'],
  },
  {
    name: 'trimTrailingNumber',
    actual: trimTrailingNumber,
    reference: (t) => t.replace(/[\s_-]*\d+$/, ''),
    cases: ['', '1', '12', 'image', 'image1', 'image 12', 'image_-_ 3', 'image 1a', '1 2', '1_2 3', 'image 1 ', 'image١', 'image 1', '--1', '-_ ', 'a1\n'],
    pieces: ['image', '1', '23', '0', '_', '-', ' ', '\n', ' ', '١', '.', 'a'],
  },
  {
    name: 'imageTags',
    actual: imageTags,
    reference: (t) => [...t.matchAll(/<(?:img|image)\b[^>]*>/gi)].map((m) => ({ tag: m[0], index: m.index })),
    cases: ['', '<img>', '<img', '<img <img>', '<IMG/><Image a="b">', '<imagemap><image>', '<ImageGallery>', '<img-x>', '<img_x>', '<img a=">">', '<im<img>', '<img\n>\n<img>', '<İmg>'],
    pieces: ['<img', '<Image', '<IMG ', '<imagemap', '<', 'img', '>', '/>', ' ', '\n', '-', '_', 'alt="a"', '"'],
  },
]

// Mulberry32: a full-period generator, so the inputs do not repeat.
function generator(seed: number): (n: number) => number {
  let state = seed
  return (n) => {
    state = (state + 0x6d2b79f5) | 0
    let x = Math.imul(state ^ (state >>> 15), 1 | state)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) % n
  }
}

describe('text searches agree with the direct patterns', () => {
  for (const { name, actual, reference, cases, pieces } of CHECKS) {
    it(name, () => {
      for (const text of cases) expect(actual(text), JSON.stringify(text)).toEqual(reference(text))
      const next = generator(31)
      const seen = new Set<string>()
      let changed = 0
      for (let n = 0; n < 20000; n++) {
        let text = ''
        for (let k = 3 + next(12); k >= 0; k--) text += pieces[next(pieces.length)]
        seen.add(text)
        const expected = reference(text)
        if (Array.isArray(expected) ? expected.length > 0 : expected !== text) changed++
        if (JSON.stringify(actual(text)) !== JSON.stringify(expected)) expect(actual(text), JSON.stringify(text)).toEqual(expected)
      }
      expect(seen.size).toBeGreaterThan(18000)
      expect(changed).toBeGreaterThan(1000)
      expect(changed).toBeLessThan(19900)
    })
  }
})

const file = (content: string): FileEntry => ({ path: 'a.html', absolute_path: '/t/a.html', content, type: 'html' })

describe('confidence flags', () => {
  it('give the line of each image, flagged or not in between', () => {
    const content = '<p>\r\n</p>\n<img alt="image"><img alt="photo 2">\n<img alt="A red fox">\n\n<img\n  alt="IMG_1024">\n<img alt="icon">'
    expect(computeConfidenceFlags([file(content), file(content)]).map((f) => f.line)).toEqual([3, 3, 6, 8, 3, 3, 6, 8])
  })
})

describe('text checks on large files', () => {
  it('take time in proportion to the size', () => {
    const size = 1_000_000
    const issue = { scanner: 'eslint-jsx-a11y', scanner_rule_id: 'jsx-a11y/alt-text', file_path: 'a.html', line: 2 } as EquallIssue
    const started = performance.now()
    computeConfidenceFlags([
      file('<img '.repeat(size / 5)),
      file(`<img alt="${'_'.repeat(size)}a">`),
      file(`<img alt="${'1'.repeat(size)}a">`),
      file('<img alt="image">\n'.repeat(size / 18)),
    ])
    const { ignored } = applyIgnoreComments([issue], [file(`<!-- equall-ignore-next-line ${' '.repeat(size)}-->\n<img>`)])
    expect(performance.now() - started).toBeLessThan(3000)
    expect(ignored).toHaveLength(1)
  })
})
