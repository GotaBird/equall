import { describe, expect, it } from 'vitest'
import { gitProgram } from '../utils/git-path.js'

const GIT = 'C:\\Program Files\\Git\\cmd\\git.exe'
const only = (...files: string[]) => (file: string) => files.includes(file)

describe('gitProgram', () => {
  it('is the bare name where the working directory is not searched', () => {
    expect(gitProgram('darwin', '/usr/bin', () => false)).toBe('git')
    expect(gitProgram('linux', '', () => false)).toBe('git')
  })

  it('is the full path of the first git of the PATH on Windows', () => {
    const path = 'C:\\Windows;C:\\Program Files\\Git\\cmd;D:\\git'
    expect(gitProgram('win32', path, only(GIT, 'D:\\git\\git.exe'))).toBe(GIT)
    expect(gitProgram('win32', '"C:\\Program Files\\Git\\cmd"', only(GIT))).toBe(GIT)
    expect(gitProgram('win32', '\\\\server\\tools', () => true)).toBe('\\\\server\\tools\\git.exe')
  })

  it.each(['', '.', 'bin', '\\bin', 'C:', 'C:bin', '..\\bin'])('never reads the entry %j, which depends on the working directory', (entry) => {
    expect(gitProgram('win32', `${entry};C:\\Program Files\\Git\\cmd`, () => true)).toBe(GIT)
    expect(() => gitProgram('win32', entry, () => true)).toThrow('git was not found in the PATH')
  })
})
