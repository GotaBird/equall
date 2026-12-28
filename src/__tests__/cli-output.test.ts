import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// What a program that runs the CLI gets: the whole report, and the documented exit code.

let dir: string
let clean: string
const CLI = ['--import', 'tsx', join(process.cwd(), 'src/cli.ts')]

// The report is read late, so the pipe is full when the scan ends.
const run = (args: string[], read: 'all' | 'first' = 'all') => new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
  const child = spawn(process.execPath, [...CLI, ...args], { cwd: process.cwd() })
  let stdout = ''
  let stderr = ''
  child.stderr.on('data', (d) => { stderr += d })
  child.stdout.on('data', (d) => {
    stdout += d
    if (read === 'first') child.stdout.destroy()
  })
  child.stdout.pause()
  setTimeout(() => child.stdout.resume(), 3000)
  child.on('close', (code) => done({ code, stdout, stderr }))
})

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'equall-out-'))
  writeFileSync(join(dir, 'A.jsx'), `export const A = () => <main>\n${'<div onClick={go}>x</div>\n'.repeat(400)}</main>\n`)
  clean = mkdtempSync(join(tmpdir(), 'equall-ok-'))
  writeFileSync(join(clean, 'A.jsx'), 'export const A = () => <p>ok</p>\n')
})
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
  rmSync(clean, { recursive: true, force: true })
})

describe('a report read through a pipe', () => {
  it('is complete, with its exit code', async () => {
    const out = join(dir, 'report.json')
    const { code, stdout } = await run(['scan', dir, '--json', '--json-out', out, '--min-score', '100'])
    expect(stdout.length).toBeGreaterThan(200_000)
    expect(JSON.parse(stdout)).toEqual(JSON.parse(readFileSync(out, 'utf-8')))
    expect(code).toBe(1)
  }, 60_000)

  it('is complete in a diff check', async () => {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, stdio: 'pipe' })
    git('init', '-q')
    git('commit', '-q', '--allow-empty', '-m', 'base')
    git('add', 'A.jsx')
    git('commit', '-q', '-m', 'change')
    const { code, stdout } = await run(['scan', dir, '--diff', 'HEAD~1', '--fail-on', 'minor', '--json', '--json-out', join(dir, 'missing.json')])
    expect(JSON.parse(stdout).new_issues.length).toBeGreaterThan(0)
    expect(code).toBe(1)
  }, 60_000)

  it('ends without an error when the reader stops early', async () => {
    const { code, stderr } = await run(['scan', dir, '--json', '--min-score', '100'], 'first')
    expect(code).toBe(1)
    expect(stderr).not.toContain('EPIPE')
  }, 60_000)
})

describe('an invalid option', () => {
  it.each([
    [['--min-score', '']],
    [['--min-score', ' ']],
    [['--min-score', 'high']],
    [['--min-score', '101']],
    [['--min-score']],
    [['--level', 'B']],
    [['--standard', 'wcag30']],
    [['--unknown']],
  ])('exits 2: %j', async (args) => {
    const { code, stderr } = await run(['scan', clean, ...args])
    expect(code).toBe(2)
    expect(stderr).toMatch(/invalid|unknown option|argument missing/i)
  }, 60_000)

  it('does not concern help, the version and a score of 0', async () => {
    expect(execFileSync(process.execPath, [...CLI, '--help'], { encoding: 'utf-8' })).toContain('Usage: equall')
    expect(execFileSync(process.execPath, [...CLI, 'scan', clean, '--min-score', '0'], { encoding: 'utf-8' })).toContain('Summary')
  }, 60_000)
})
