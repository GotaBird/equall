import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { computeExitCode } from '../exit-code.js'
import { runScan } from '../scan.js'

// A file removed between the listing and the reading.
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return {
    ...fs,
    readFile: (path: string, ...rest: []) =>
      String(path).endsWith('gone.html') ? Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })) : fs.readFile(path, ...rest),
  }
})

let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'equall-gone-'))
  writeFileSync(join(dir, 'gone.html'), '<p>x</p>')
  writeFileSync(join(dir, 'A.tsx'), 'export const A = () => <main>ok</main>')
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

it('is reported as not read, and the others are scanned', async () => {
  const r = await runScan({ path: dir })
  expect(r.diagnostics).toContain('[discovery] gone.html could not be read and was not checked (ENOENT)')
  expect(r.unchecked!.map((u) => u.file_path)).toContain('gone.html')
  expect(r.scanner_failures).toEqual([])
  expect(r.summary).toMatchObject({ files_scanned: 2, files_analysed: 1 })
  expect(computeExitCode(r, 0)).toBe(0)
})
