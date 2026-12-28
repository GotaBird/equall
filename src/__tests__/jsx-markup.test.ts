import { describe, expect, it } from 'vitest'
import { jsxMarkup } from '../utils/jsx-markup.js'
import { scanBuffer } from '../scan.js'

const BODY = `<div>
      <button><svg /></button>
      <select><option>x</option></select>
    </div>`

// What axe-core counts in a file: [rule, line].
const counted = async (source: string, name = 'A.tsx') =>
  (await scanBuffer(source, name)).issues
    .filter((i) => i.scanner === 'axe-core' && !i.review_only)
    .map((i) => [i.scanner_rule_id, i.line])

describe('axe-core reads all the markup of a component file', () => {
  it.each([
    ['a function', `function A() {\n  return (\n    ${BODY}\n  )\n}\n`, 4],
    ['an arrow function without a return', `const A = () => (\n    ${BODY}\n)\n`, 3],
    ['a component after a helper', `const sum = (a: number, b: number) => { return (a + b) }\nfunction A() {\n  return (\n    ${BODY}\n  )\n}\n`, 5],
    ['a second return', `function A({ x }) {\n  if (x) return (<p>none</p>)\n  return (\n    ${BODY}\n  )\n}\n`, 5],
    ['a value', `const a = ${BODY}\n`, 2],
    ['a function given to a component', `const A = () => <List row={() => (\n    ${BODY}\n)} />\n`, 3],
  ])('in %s', async (_, source, line) => {
    expect(await counted(source)).toEqual([['button-name', line], ['select-name', line + 1]])
  })

  it.each([
    ['a handler', '<a href="/x" onClick={() => go()}>x</a>'],
    ['a handler with nested blocks', '<a href="/x" onClick={() => { if (a > 1) { go({ b: { c: 1 } }) } }}>x</a>'],
    ['a condition', '{ok && (\n<p>ok</p>\n)}'],
    ['a list', '<ul>{items.map((i) => (\n<li key={i}>{i}</li>\n))}</ul>'],
    ['a comparison', '{a <b && <p>less</p>}'],
    ['a spread', '<p {...(a > 1 ? { id: "x" } : {})}>x</p>'],
  ])('after %s', async (_, before) => {
    expect(await counted(`function A() {\n  return (\n    <main>\n${before}\n${BODY}\n</main>\n  )\n}\n`)).toEqual(
      expect.arrayContaining([['button-name', expect.any(Number)], ['select-name', expect.any(Number)]]))
  })

  it('and not an element given to a component, which completes it', async () => {
    expect(await counted('const A = () => (<Button render={<a href="/x" />}>Home</Button>)')).toEqual([])
  })
})

describe('the markup of a component file', () => {
  it('is the text of the file when nothing in it can be misread', () => {
    const element = '<ul className="x">\n  {items.map((i) => (\n    <li key="a">{i.name}</li>\n  ))}\n</ul>'
    expect(jsxMarkup(`export const A = () => ${element}`, 'tsx')).toBe(element)
  })

  it('is empty without an element, and null when the file cannot be parsed', () => {
    expect(jsxMarkup('const f = (a: number) => a < 1', 'tsx')).toBe('')
    expect(jsxMarkup('const A = () => (<a onClick={)', 'tsx')).toBeNull()
  })

  it('leaves a trace when the file cannot be parsed', async () => {
    const r = await scanBuffer('export function A() {\n  return (\n    <main><button><svg /></button>\n', 'A.tsx')
    expect(r.unchecked).toContainEqual({ scanner: 'axe-core', file_path: 'A.tsx', reason: 'parse_error' })
    expect(r.diagnostics!.some((d) => d.startsWith('[jsx] A.tsx'))).toBe(true)
  })
})
