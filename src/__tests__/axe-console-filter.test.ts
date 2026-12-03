import { describe, it, expect, vi } from 'vitest'
import { scanBuffer } from '../scan.js'
import { activeConsoleFilterUsers } from '../scanners/axe-scanner.js'

// The axe scanner filters jsdom's "not implemented" noise out of console.error while a
// document is analysed. console.error is process-wide: whatever happens during a scan
// (a document jsdom cannot build, overlapping scans, a host swapping console.error), the
// host must get its own function back once no document is being analysed.

const THROW_MARKER = 'force-jsdom-constructor-throw'
const REPLACE_MARKER = 'host-replaces-console-error'
const hostReplacement = vi.fn()

vi.mock('jsdom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('jsdom')>()
  class TestJSDOM extends actual.JSDOM {
    constructor(html?: string, options?: ConstructorParameters<typeof actual.JSDOM>[1]) {
      if (html?.includes(THROW_MARKER)) throw new Error('jsdom constructor failed')
      if (html?.includes(REPLACE_MARKER)) console.error = hostReplacement
      super(html, options)
    }
  }
  return { ...actual, JSDOM: TestJSDOM }
})

const SIGN_IN = `export function SignInForm() {
  return (
    <form>
      <label>
        Email
        <input type="email" name="email" autoComplete="email" />
      </label>
      <button type="submit">
        <svg width="16" height="16" viewBox="0 0 16 16"><path d="M2 8h12" /></svg>
      </button>
    </form>
  )
}`

const PAGE = `<!doctype html>
<html>
  <head><title>Gallery</title></head>
  <body>
    <main>
      <img src="a.png">
      <a href="/next"></a>
      <input type="text">
    </main>
  </body>
</html>`

const axeIssues = (r: Awaited<ReturnType<typeof scanBuffer>>) =>
  r.issues.filter((i) => i.scanner === 'axe-core' || i.scanners?.includes('axe-core'))

describe('axe scanner leaves console.error intact', () => {
  it('restores console.error after a document whose jsdom constructor throws', async () => {
    const host = console.error
    const r = await scanBuffer(`<p>${THROW_MARKER}</p>`, 'broken.html')
    expect(console.error).toBe(host)
    expect(activeConsoleFilterUsers()).toBe(0)
    // The failure is reported, not silent.
    expect(r.unchecked?.some((u) => u.scanner === 'axe-core' && u.file_path === 'broken.html')).toBe(true)
  })

  it('restores console.error after concurrent scans, with the same results as sequential ones', async () => {
    const host = console.error
    const sequential = [await scanBuffer(SIGN_IN, 'SignIn.tsx'), await scanBuffer(PAGE, 'gallery.html')]
    expect(axeIssues(sequential[0]).length).toBeGreaterThan(0)
    expect(axeIssues(sequential[1]).length).toBeGreaterThan(0)

    const concurrent = await Promise.all([scanBuffer(SIGN_IN, 'SignIn.tsx'), scanBuffer(PAGE, 'gallery.html')])
    expect(console.error).toBe(host)
    expect(activeConsoleFilterUsers()).toBe(0)
    expect(concurrent[0].issues).toEqual(sequential[0].issues)
    expect(concurrent[1].issues).toEqual(sequential[1].issues)
  })

  it('keeps a console.error the host installed while a scan was running', async () => {
    const host = console.error
    try {
      await scanBuffer(`<p>${REPLACE_MARKER}</p>`, 'swap.html')
      expect(console.error).toBe(hostReplacement)
      expect(activeConsoleFilterUsers()).toBe(0)
    } finally {
      console.error = host
    }
  })
})
