// Forward-only searches that cut the markup out of a component file. Each one gives exactly
// what the lazy pattern quoted above it gives, but never reads the same text again from the
// next opening: every cursor only moves forward, so the cost is in proportion to the length of
// the text whatever it contains. (Files are read whole and nobody has vetted them.)
//
// Why the first opening decides, in the three functions that return one span: a pattern fails
// from an opening only when something it needs does not occur after it, and what does not
// occur after an opening does not occur after a later one either.

export type Span = [start: number, end: number]

// The content of the first `<template>` that is closed.
// Same as group 1 of /<template[^>]*>([\s\S]*?)<\/template>/
export function firstTemplateContent(text: string): Span | null {
  const open = text.indexOf('<template')
  if (open === -1) return null
  const tagEnd = text.indexOf('>', open + '<template'.length)
  if (tagEnd === -1) return null
  const close = text.indexOf('</template>', tagEnd + 1)
  return close === -1 ? null : [tagEnd + 1, close]
}

// The markup a JSX component returns: `return ( … )`, else `return <a>…</a>`.
export function returnedMarkup(text: string): Span | null {
  return parenthesizedReturn(text) ?? inlineReturn(text)
}

// Same as group 1 of /return\s*\(\s*([\s\S]*?)\s*\)\s*[;\n}]/
function parenthesizedReturn(text: string): Span | null {
  const open = /return\s*\(\s*/.exec(text)
  if (!open) return null
  const start = open.index + open[0].length
  const closing = /\)\s*[;\n}]/g
  closing.lastIndex = start
  const close = closing.exec(text)
  if (!close) return null
  let end = close.index
  while (end > start && /\s/.test(text[end - 1])) end--
  return [start, end]
}

// Same as group 1 of /return\s+(<[\s\S]*?>[\s\S]*?<\/[\s\S]*?>)/
function inlineReturn(text: string): Span | null {
  const open = /return\s+</.exec(text)
  if (!open) return null
  const start = open.index + open[0].length - 1
  const tagEnd = text.indexOf('>', start + 1)
  if (tagEnd === -1) return null
  const closingTag = text.indexOf('</', tagEnd + 1)
  if (closingTag === -1) return null
  const end = text.indexOf('>', closingTag + 2)
  return end === -1 ? null : [start, end + 1]
}

// Every block from `open` to the next `close`, left to right, without overlap.
// Same as the matches of /open[\s\S]*?close/g, for two plain strings.
export function delimitedBlocks(text: string, open: string, close: string): Span[] {
  const blocks: Span[] = []
  for (let at = text.indexOf(open); at !== -1; ) {
    const closeAt = text.indexOf(close, at + open.length)
    if (closeAt === -1) break
    const end = closeAt + close.length
    blocks.push([at, end])
    at = text.indexOf(open, end)
  }
  return blocks
}

// Every element with one of these names, from its opening tag to its first closing tag.
// Same as the matches of /<(name|…)(?=[\s/>])[\s\S]*?<\/\1\s*>/gi
export function elementBlocks(text: string, names: readonly string[]): Span[] {
  const blocks: Span[] = []
  const opening = new RegExp(`<(${names.join('|')})(?=[\\s/>])`, 'gi')
  // Per element name, the closing tag last found: still the next one until it is passed.
  const closings = new Map<string, { pattern: RegExp; next: Span | null }>()
  for (let open = opening.exec(text); open; open = opening.exec(text)) {
    const from = opening.lastIndex
    const name = open[1].toLowerCase()
    let closing = closings.get(name)
    if (!closing) {
      closing = { pattern: new RegExp(`</${name}\\s*>`, 'gi'), next: [-1, -1] }
      closings.set(name, closing)
    }
    if (closing.next && closing.next[0] < from) {
      closing.pattern.lastIndex = from
      const found = closing.pattern.exec(text)
      closing.next = found ? [found.index, closing.pattern.lastIndex] : null
    }
    if (!closing.next) continue // never closed: not a block, look for the next opening
    blocks.push([open.index, closing.next[1]])
    opening.lastIndex = closing.next[1]
  }
  return blocks
}

// The text with these blocks (in order, not overlapping) passed through `replace`.
export function replaceBlocks(text: string, blocks: readonly Span[], replace: (block: string) => string): string {
  if (blocks.length === 0) return text
  let out = ''
  let cursor = 0
  for (const [start, end] of blocks) {
    out += text.slice(cursor, start) + replace(text.slice(start, end))
    cursor = end
  }
  return out + text.slice(cursor)
}
