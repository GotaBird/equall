// The message of a caught error, as one line of at most `max` characters, for `diagnostics`.
// Never throws: it runs in handlers whose purpose is to keep the scan going, and anything can
// be thrown, including a value that cannot be converted to text.
export function errorText(error: unknown, max = 100): string {
  let text: string
  try {
    text = String(error instanceof Error ? error.message : error)
  } catch {
    return 'unknown error'
  }
  // Code points, so the cut never splits a surrogate pair.
  return Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, max).join('') || 'unknown error'
}
