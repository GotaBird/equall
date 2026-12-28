import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { globby } from 'globby'
import { runScan } from '../scan.js'
import { runDiffScan } from '../diff-scan.js'
import { addIgnore, addIgnoreFile, checkLineIgnore, findIgnores } from '../ignores.js'
import { listTreeFiles } from '../utils/tree-files.js'

const IMG = '<!-- equall-ignore-next-line x -->\n<img src="a.png">\n'

let base: string
let root: string

async function write(path: string, content = IMG): Promise<void> {
  await mkdir(dirname(join(base, path)), { recursive: true })
  await writeFile(join(base, path), content, 'utf-8')
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'equall-tree-'))
  root = join(base, 'project')
  await write('project/index.html')
  await write('project/pages/about.html')
  await write('other/outside.html')
})

afterEach(async () => {
  await rm(base, { recursive: true, force: true })
})

const paths = (issues: { file_path: string }[]) => [...new Set(issues.map((i) => i.file_path))].sort()

describe('listing the files of a project', () => {
  it('does not follow links to files or folders', async () => {
    await symlink(join(base, 'other/outside.html'), join(root, 'file-link.html'))
    await symlink(join(base, 'other'), join(root, 'folder-link'))
    await symlink(join(root, 'pages'), join(root, 'pages-link'))

    const result = await runScan({ path: root })
    expect(paths(result.issues)).toEqual(['index.html', 'pages/about.html'])
    expect(result.summary.files_scanned).toBe(2)
    expect(result.routes?.map((r) => r.file).sort()).toEqual(['index.html', 'pages/about.html'])
    expect(paths(await findIgnores(root))).toEqual(['index.html', 'pages/about.html'])
  })

  it('lists each file once when a link leads to the project itself', async () => {
    for (const name of ['a', 'b', 'c']) await symlink('.', join(root, name))
    const result = await runScan({ path: root })
    expect(result.summary.files_scanned).toBe(2)
  }, 20_000)

  it('ignores links named in a pattern', async () => {
    await symlink(join(base, 'other/outside.html'), join(root, 'file-link.html'))
    await symlink(join(base, 'other'), join(root, 'folder-link'))
    const include = ['index.html', 'file-link.html', 'folder-link/outside.html', 'folder-link/*.html']
    const result = await runScan({ path: root, include })
    expect(paths(result.issues)).toEqual(['index.html'])
  })

  it('refuses an include pattern that points outside', async () => {
    // The tree holds the same path as the one outside, seen from its own root.
    const outside = join(base, 'other/outside.html')
    await write(`project/${outside}`, '<p>copy</p>')
    for (const pattern of [outside, join(base, 'other/*.html'), '/**/outside.html', '../other/*.html', 'pages/../../other/outside.html']) {
      await expect(runScan({ path: root, include: [pattern] })).rejects.toThrow('outside the scanned folder')
    }
    const braces = await runScan({ path: root, include: [`{${outside},index.html}`] })
    expect(paths(braces.issues)).toEqual(['index.html'])
  })

  it('accepts an absolute pattern that points inside, whichever way the root is written', async () => {
    await symlink(root, join(base, 'root-link'))
    for (const path of [root, join(base, 'root-link')]) {
      const one = await runScan({ path, include: [join(path, 'pages/**/*.html')] })
      expect(paths(one.issues)).toEqual(['pages/about.html'])
      const braces = await runScan({ path, include: [`{${join(path, 'index.html')},pages/none.html}`] })
      expect(paths(braces.issues)).toEqual(['index.html'])
      const without = await runScan({ path, exclude: [join(path, 'pages/**')] })
      expect(paths(without.issues)).toEqual(['index.html'])
    }
  })

  it('says how many links were not followed, and nothing about them', async () => {
    const about = async () => (await runScan({ path: root })).diagnostics!.filter((d) => d.startsWith('[discovery]'))
    expect(await about()).toEqual([])
    await symlink(join(base, 'other/outside.html'), join(root, 'file-link.html'))
    await symlink(join(base, 'other'), join(root, 'folder-link'))
    await symlink(join(base, 'nowhere'), join(root, 'skipped-link'))
    await write('project/.gitignore', 'skipped-link\n')
    expect(await about()).toEqual(['[discovery] 2 symbolic links were not followed. To check a linked folder, scan it directly.'])
  })

  it('does not take a linked configuration file for a framework marker', async () => {
    await write('other/nuxt.config.js', '')
    const before = (await runScan({ path: root })).routes
    await symlink(join(base, 'other/nuxt.config.js'), join(root, 'nuxt.config.js'))
    expect((await runScan({ path: root })).routes).toEqual(before)
    await rm(join(root, 'nuxt.config.js'))
    await write('project/nuxt.config.js', '')
    expect((await runScan({ path: root })).routes).toEqual([])
  })

  it('does not add an ignore comment through a link', async () => {
    await symlink(join(base, 'other/outside.html'), join(root, 'file-link.html'))
    await symlink(join(base, 'other'), join(root, 'folder-link'))
    for (const file of ['file-link.html', 'folder-link/outside.html', '../other/outside.html']) {
      expect(await addIgnoreFile(root, file)).toBeNull()
      expect(await addIgnore(root, `${file}:2`)).toBeNull()
      expect(await checkLineIgnore(root, `${file}:2`)).toBeNull()
    }
    expect(await readFile(join(base, 'other/outside.html'), 'utf-8')).toBe(IMG)
    expect(await addIgnoreFile(root, join(root, 'index.html'))).not.toBeNull()
  })

  it('accepts a root that is itself a link', async () => {
    await symlink(root, join(base, 'root-link'))
    const result = await runScan({ path: join(base, 'root-link') })
    expect(result.summary.files_scanned).toBe(2)
  })

  it('does not read a package.json that is a link', async () => {
    await write('other/package.json', '{"dependencies":{"nuxt":"1"}}')
    await symlink(join(base, 'other/package.json'), join(root, 'package.json'))
    const result = await runScan({ path: root })
    expect(result.routes).toHaveLength(2) // a framework marker would turn these routes off
  })

  it('does not read a .gitignore that is a link', async () => {
    await write('other/rules', '*.html\n')
    await symlink(join(base, 'other/rules'), join(root, '.gitignore'))
    expect((await runScan({ path: root })).summary.files_scanned).toBe(2)
  })

  it('applies .gitignore files as globby does, whatever the folder is called', async () => {
    await write('project/.gitignore', 'drafts/\n*.tmp.html\n')
    await write('project/drafts/a.html')
    await write('project/b.tmp.html')
    for (const folder of ['[id]', '[...all]', '(group)', 'a!b', '!x', '{x}', '@slot', 'a+b', 'a b', '$x', '#x', 'x,y']) {
      await write(`project/${folder}/.gitignore`, 'secret.html\n!keep.tmp.html\n')
      for (const file of ['secret.html', 'keep.tmp.html', 'page.html', 'sub/secret.html']) await write(`project/${folder}/${file}`)
    }
    const files = await listTreeFiles(root, ['**/*.html'], [])
    expect(files.sort()).toEqual((await globby('**/*.html', { cwd: root, gitignore: true })).sort())
    expect(files).toContain('@slot/keep.tmp.html')
    expect(files).not.toContain('@slot/secret.html')
    expect(files).not.toContain('drafts/a.html')
  })
})

describe('the working tree in a diff scan', () => {
  it('lists an added link as not testable', async () => {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root })
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'base')
    await symlink(join(base, 'other/outside.html'), join(root, 'file-link.html'))
    const result = await runDiffScan({ base: 'HEAD', workingTree: true, cwd: root })
    expect(result.new_issues).toEqual([])
    expect(result.not_testable).toEqual(['file-link.html'])
  })
})
