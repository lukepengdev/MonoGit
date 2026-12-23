import { describe, expect, it } from 'vitest'
import type { ConflictFileData } from '@/lib/tauri'
import {
  buildBatchDecisions,
  buildConflictFingerprint,
  canUseBlockResolver,
  composeResolvedContent,
  countResolvedBlocks,
  findNextUnresolvedBlockId,
  getConflictBlocks,
  hasConflictMarkersInText,
  isAllConflictsResolved,
  isExternallyCleanedConflict,
  resolveBlockLines,
  resolveTargetEditorLine,
  stepConflictBlockId,
} from '../conflict-parser'

function makeSampleConflict(overrides?: Partial<ConflictFileData>): ConflictFileData {
  return {
    path: 'src/demo.ts',
    exists: true,
    isBinary: false,
    tooLarge: false,
    byteSize: 256,
    lineEnding: '\n',
    trailingNewline: true,
    hasConflictMarkers: true,
    hasMalformedMarkers: false,
    conflictCount: 2,
    totalLines: 14,
    oursLabel: 'HEAD',
    theirsLabel: 'feat/branch',
    segments: [
      { kind: 'context', startLine: 1, endLine: 2, lines: ['import x from "x"', ''] },
      {
        kind: 'conflict',
        id: 1,
        startLine: 3,
        endLine: 8,
        oursLabel: 'HEAD',
        baseLabel: 'base',
        theirsLabel: 'feat/branch',
        oursLines: ['const a = 1', 'const b = 2'],
        baseLines: ['const a = 0'],
        theirsLines: ['const a = 10'],
      },
      { kind: 'context', startLine: 9, endLine: 9, lines: ['export function run() {'] },
      {
        kind: 'conflict',
        id: 2,
        startLine: 10,
        endLine: 13,
        oursLabel: 'HEAD',
        baseLabel: null,
        theirsLabel: 'feat/branch',
        oursLines: ['  return a'],
        baseLines: null,
        theirsLines: ['  return a * 2'],
      },
      { kind: 'context', startLine: 14, endLine: 14, lines: ['}'] },
    ],
    ...overrides,
  }
}

describe('conflict-parser', () => {
  it('composes resolved content for ours, theirs, and both (with order swap)', () => {
    const data = makeSampleConflict()
    const blocks = getConflictBlocks(data)
    expect(blocks).toHaveLength(2)

    expect(
      resolveBlockLines(blocks[0], { choice: 'both', bothOrder: 'ours-first' }),
    ).toEqual(['const a = 1', 'const b = 2', 'const a = 10'])

    expect(
      resolveBlockLines(blocks[0], { choice: 'both', bothOrder: 'theirs-first' }),
    ).toEqual(['const a = 10', 'const a = 1', 'const b = 2'])

    const merged = composeResolvedContent(data, {
      1: { choice: 'both', bothOrder: 'theirs-first' },
      2: { choice: 'ours', bothOrder: 'ours-first' },
    })

    expect(merged).toBe(
      [
        'import x from "x"',
        '',
        'const a = 10',
        'const a = 1',
        'const b = 2',
        'export function run() {',
        '  return a',
        '}',
        '',
      ].join('\n'),
    )
    expect(hasConflictMarkersInText(merged)).toBe(false)
  })

  it('preserves CRLF line endings and non-trailing-newline files', () => {
    const data = makeSampleConflict({
      lineEnding: '\r\n',
      trailingNewline: false,
    })
    const decisions = buildBatchDecisions(getConflictBlocks(data), 'theirs')
    expect(isAllConflictsResolved(data, decisions)).toBe(true)

    const merged = composeResolvedContent(data, decisions)
    expect(merged).toBe(
      [
        'import x from "x"',
        '',
        'const a = 10',
        'export function run() {',
        '  return a * 2',
        '}',
      ].join('\r\n'),
    )
  })

  it('throws when attempting to compose with unresolved blocks', () => {
    const data = makeSampleConflict()
    expect(isAllConflictsResolved(data, { 1: { choice: 'ours', bothOrder: 'ours-first' } })).toBe(
      false,
    )
    expect(() =>
      composeResolvedContent(data, { 1: { choice: 'ours', bothOrder: 'ours-first' } }),
    ).toThrow(/#2/)
  })

  it('tracks navigation across blocks and resolves editor target line', () => {
    const data = makeSampleConflict()
    const blocks = getConflictBlocks(data)

    expect(stepConflictBlockId(blocks, null, 1)).toBe(1)
    expect(stepConflictBlockId(blocks, 1, 1)).toBe(2)
    expect(stepConflictBlockId(blocks, 2, 1)).toBe(1)
    expect(stepConflictBlockId(blocks, 1, -1)).toBe(2)

    const decisions = { 1: { choice: 'ours' as const, bothOrder: 'ours-first' as const } }
    expect(countResolvedBlocks(blocks, decisions)).toBe(1)
    expect(findNextUnresolvedBlockId(blocks, decisions, 1)).toBe(2)
    expect(resolveTargetEditorLine(data, decisions, null)).toBe(10)
    expect(resolveTargetEditorLine(data, decisions, 1)).toBe(3)
  })

  it('evaluates block resolver eligibility and external edit detection accurately', () => {
    expect(canUseBlockResolver(makeSampleConflict())).toBe(true)
    expect(canUseBlockResolver(makeSampleConflict({ isBinary: true }))).toBe(false)
    expect(canUseBlockResolver(makeSampleConflict({ tooLarge: true }))).toBe(false)
    expect(canUseBlockResolver(makeSampleConflict({ exists: false }))).toBe(false)
    expect(canUseBlockResolver(makeSampleConflict({ hasMalformedMarkers: true }))).toBe(false)

    const cleaned = makeSampleConflict({
      conflictCount: 0,
      hasConflictMarkers: false,
      segments: [{ kind: 'context', startLine: 1, endLine: 1, lines: ['resolved'] }],
    })
    expect(canUseBlockResolver(cleaned)).toBe(false)
    expect(isExternallyCleanedConflict(cleaned, false)).toBe(false)
    expect(isExternallyCleanedConflict(cleaned, true)).toBe(true)
  })

  it('detects conflict markers without false-positive on markdown headings', () => {
    expect(hasConflictMarkersInText('Title\n=======\n\nBody\n')).toBe(false)
    expect(hasConflictMarkersInText('<<<<<<< HEAD\na\n=======\nb\n>>>>>>> main\n')).toBe(true)
    expect(hasConflictMarkersInText('>>>>>>> leftover\n')).toBe(true)
  })

  it('produces stable content fingerprints across clones and changes on equal-length edits', () => {
    const original = makeSampleConflict()
    const cloned = structuredClone(original)
    expect(buildConflictFingerprint(cloned)).toBe(buildConflictFingerprint(original))

    const sameLengthEdited = structuredClone(original)
    const firstBlock = sameLengthEdited.segments[1]
    if (firstBlock && firstBlock.kind === 'conflict') {
      // 将 "const a = 1" 改为等长 "const a = 9"
      firstBlock.oursLines[0] = 'const a = 9'
    }
    expect(buildConflictFingerprint(sameLengthEdited)).not.toBe(
      buildConflictFingerprint(original),
    )
  })
})
