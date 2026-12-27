// Trimming from the end of a text, by walking back from the end. The equivalent `…\s*$`
// patterns start again at every character of a long run, so their cost grows with the square of
// its length; these stay in proportion to it. Each gives exactly what the quoted pattern gives.

// A line without the token that closes its comment, and without the space around that token.
// Same as line.replace(/\s*(?:-->|\*\/\}?)\s*$/, '')
export function trimCommentEnd(line: string): string {
  const text = line.trimEnd()
  for (const token of ['-->', '*/}', '*/']) {
    if (text.endsWith(token)) return text.slice(0, -token.length).trimEnd()
  }
  return line
}

// A text without its trailing number, and without the separators before that number.
// Same as text.replace(/[\s_-]*\d+$/, '')
export function trimTrailingNumber(text: string): string {
  let end = text.length
  while (end > 0 && text[end - 1] >= '0' && text[end - 1] <= '9') end--
  if (end === text.length) return text
  while (end > 0 && /[\s_-]/.test(text[end - 1])) end--
  return text.slice(0, end)
}
