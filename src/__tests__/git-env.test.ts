import { describe, it, expect } from 'vitest'
import { gitEnvironment } from '../utils/git-env.js'

describe('gitEnvironment', () => {
  it('keeps what git needs to run, to find the user configuration and to reach a remote', () => {
    const env = { PATH: '/usr/bin', HOME: '/home/me', SSH_AUTH_SOCK: '/run/agent', https_proxy: 'http://proxy', GIT_CEILING_DIRECTORIES: '/home', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'https', GIT_PROTOCOL_FROM_USER: '0' }
    expect(gitEnvironment(env)).toEqual(env)
  })

  it('leaves out every other variable, and those that are not set', () => {
    expect(gitEnvironment({
      HOME: undefined, GIT_DIR: 'x', GIT_WORK_TREE: 'x', GIT_INDEX_FILE: 'x', GIT_COMMON_DIR: 'x', GIT_CONFIG: 'x', GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_PARAMETERS: 'x', GIT_CONFIG_GLOBAL: 'x', GIT_EXTERNAL_DIFF: 'x', GIT_PAGER: 'x', GIT_EXEC_PATH: 'x', GIT_ATTR_SOURCE: 'x', SOMETHING_NEW: 'x',
    })).toEqual({})
  })
})
