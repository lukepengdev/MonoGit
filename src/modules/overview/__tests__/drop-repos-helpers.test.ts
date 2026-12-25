import { describe, expect, it } from 'vitest'
import { resolveDropRouteDecision } from '../drop-repos-helpers'

describe('drop-repos-helpers', () => {
  it('routes single existing, single new, single non-git, empty, and mixed payloads', () => {
    expect(
      resolveDropRouteDecision({
        newRepos: [],
        existingRepos: [],
        nonGitDirs: [],
        ignoredFiles: ['/tmp/note.txt'],
      }),
    ).toEqual({ kind: 'empty', ignoredCount: 1 })

    expect(
      resolveDropRouteDecision({
        newRepos: [],
        existingRepos: [{ path: '/repo/a', repoId: 'id-a', name: 'Repo A' }],
        nonGitDirs: [],
        ignoredFiles: [],
      }),
    ).toEqual({ kind: 'single-existing', repoId: 'id-a', name: 'Repo A' })

    expect(
      resolveDropRouteDecision({
        newRepos: [{ path: '/repo/b', name: 'Repo B', headLabel: 'main' }],
        existingRepos: [],
        nonGitDirs: [],
        ignoredFiles: [],
      }),
    ).toEqual({ kind: 'single-new', path: '/repo/b', name: 'Repo B' })

    expect(
      resolveDropRouteDecision({
        newRepos: [],
        existingRepos: [],
        nonGitDirs: [{ path: '/tmp/plain', name: 'plain' }],
        ignoredFiles: [],
      }),
    ).toEqual({ kind: 'single-non-git', path: '/tmp/plain', name: 'plain' })

    const mixed = {
      newRepos: [{ path: '/repo/b', name: 'Repo B', headLabel: 'main' }],
      existingRepos: [{ path: '/repo/a', repoId: 'id-a', name: 'Repo A' }],
      nonGitDirs: [],
      ignoredFiles: [],
    }
    expect(resolveDropRouteDecision(mixed)).toEqual({
      kind: 'summary',
      classified: mixed,
    })
  })
})
