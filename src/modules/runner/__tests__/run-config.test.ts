import { describe, expect, it } from 'vitest'
import type { RepoRunInspection, RunDevice, RunLogLine, RunSessionSnapshot } from '@/lib/tauri'
import {
  buildAiErrorReport,
  formatByteSize,
  parseRepoRunConfigMap,
  projectNeedsDeviceSelection,
  resolveEffectiveDevice,
  resolveEffectiveRunProfile,
  resolveEffectiveSyncFiles,
  resolveEffectiveTarget,
  serializeRepoRunConfigMap,
} from '../run-config'

describe('run-config helpers', () => {
  it('parses and serializes per-repo preferences safely', () => {
    const raw = serializeRepoRunConfigMap({
      '/repo/ios': {
        projectKind: 'xcode-ios',
        targetName: 'DemoApp',
        deviceId: 'PHYS-1',
        deviceEmulatorName: 'Demo Emulator',
        syncFiles: ['LocalSecrets.xcconfig'],
        syncFilesConfigured: true,
        autoInstallDeps: true,
        useSharedCache: true,
      },
    })
    const parsed = parseRepoRunConfigMap(raw)
    expect(parsed['/repo/ios']).toEqual({
      projectKind: 'xcode-ios',
      targetName: 'DemoApp',
      deviceId: 'PHYS-1',
      deviceEmulatorName: 'Demo Emulator',
      syncFiles: ['LocalSecrets.xcconfig'],
      syncFilesConfigured: true,
      autoInstallDeps: true,
      useSharedCache: true,
    })

    expect(parseRepoRunConfigMap('not-json')).toEqual({})
    expect(parseRepoRunConfigMap('[]')).toEqual({})
  })

  it('selects connected physical device over simulators when no preference matches', () => {
    const devices: RunDevice[] = [
      {
        id: 'sim-shutdown',
        displayName: 'iPhone 17',
        platform: 'ios',
        kind: 'simulator',
        state: 'shutdown',
        osVersion: '26.0',
        transport: 'local',
        hardwareUdid: 'sim-shutdown',
        emulatorName: 'iPhone 17',
      },
      {
        id: 'sim-booted',
        displayName: 'iPhone 17 Pro',
        platform: 'ios',
        kind: 'simulator',
        state: 'booted',
        osVersion: '26.0',
        transport: 'local',
        hardwareUdid: 'sim-booted',
        emulatorName: 'iPhone 17 Pro',
      },
      {
        id: 'phys-1',
        displayName: 'iPhone 17',
        platform: 'ios',
        kind: 'physical',
        state: 'connected',
        osVersion: '27.3',
        transport: 'wired',
        hardwareUdid: 'HW-UDID-1',
        emulatorName: null,
      },
    ]

    expect(resolveEffectiveDevice(devices, undefined)?.id).toBe('phys-1')
    expect(resolveEffectiveDevice(devices, { deviceId: 'sim-booted' })?.id).toBe('sim-booted')
    expect(resolveEffectiveDevice(devices, { deviceId: 'missing' })?.id).toBe('phys-1')
    expect(resolveEffectiveDevice([devices[0], devices[1]], undefined)?.id).toBe('sim-booted')

    const harmonyDevices: RunDevice[] = [
      {
        id: '127.0.0.1:5555',
        displayName: 'Demo Phone',
        platform: 'harmony',
        kind: 'simulator',
        state: 'booted',
        osVersion: 'HarmonyOS 6.1.1(24)',
        transport: 'local',
        hardwareUdid: null,
        emulatorName: 'Demo Phone',
      },
    ]
    expect(
      resolveEffectiveDevice(harmonyDevices, {
        deviceId: 'hvd:Demo Phone',
        deviceEmulatorName: 'Demo Phone',
      })?.id,
    ).toBe('127.0.0.1:5555')
    expect(
      resolveEffectiveDevice(
        [
          {
            ...harmonyDevices[0],
            id: 'hvd:Demo Phone',
            kind: 'hvd',
            state: 'shutdown',
          },
        ],
        {
          deviceId: '127.0.0.1:5555',
          deviceEmulatorName: 'Demo Phone',
        },
      )?.id,
    ).toBe('hvd:Demo Phone')
  })

  it('resolves effective profile, target, sync files, and mobile device requirement', () => {
    const inspection: RepoRunInspection = {
      mainRepoPath: '/repo/android',
      worktreePath: '/wt/feat',
      primaryKind: 'android',
      nativeIde: null,
      suggestedSyncFiles: ['local.properties'],
      profiles: [
        {
          kind: 'android',
          label: 'Android · Gradle',
          entryPath: '/wt/feat/gradlew',
          defaultTarget: ':app:installDebug',
          packageManager: 'gradle',
          devPort: null,
          suggestedSyncFiles: ['local.properties'],
          missingDepsHint: null,
          signingReady: null,
          targets: [
            { id: ':app:installDebug', label: 'app · Debug', description: null, isDefault: true },
            { id: ':app:installRelease', label: 'app · Release', description: null, isDefault: false },
          ],
        },
      ],
    }

    const profile = resolveEffectiveRunProfile(inspection, undefined)
    expect(profile?.kind).toBe('android')
    expect(resolveEffectiveTarget(profile, undefined)).toBe(':app:installDebug')
    expect(resolveEffectiveTarget(profile, { targetName: ':app:installRelease' })).toBe(
      ':app:installRelease',
    )
    expect(resolveEffectiveSyncFiles(inspection, undefined)).toEqual(['local.properties'])
    expect(
      resolveEffectiveSyncFiles(inspection, { syncFiles: [], syncFilesConfigured: true }),
    ).toEqual([])
    expect(projectNeedsDeviceSelection('xcode-ios')).toBe(true)
    expect(projectNeedsDeviceSelection('web')).toBe(false)
  })

  it('formats concise AI error report and byte sizes', () => {
    const session: RunSessionSnapshot = {
      runId: 'run-1',
      mainRepoPath: '/repo/ios',
      worktreePath: '/wt/feat-a',
      worktreeLabel: 'feat-a',
      branch: 'feat/a',
      projectKind: 'xcode-ios',
      targetName: 'DemoApp',
      deviceId: 'DEV-1',
      deviceLabel: 'iPhone 17',
      runtimeDeviceId: 'DEV-1',
      runtimeDeviceKind: 'physical',
      emulatorName: null,
      launchedBundleId: 'com.example.demo',
      launchedPid: 1234,
      emulatorRunning: false,
      phase: 'failed',
      detectedUrl: null,
      errorMessage: 'Xcode build failed',
      errorHint: 'Check signing',
      startedAtMs: 1000,
      endedAtMs: 3000,
      commandPreview: 'xcodebuild -scheme DemoApp build',
      isActive: false,
    }
    const logs: RunLogLine[] = [
      { seq: 1, stream: 'stdout', text: 'Compiling App.swift', level: 'info' },
      { seq: 2, stream: 'stderr', text: 'error: cannot find Foo in scope', level: 'error' },
    ]
    const md = buildAiErrorReport(session, logs)
    expect(md).toContain('/wt/feat-a')
    expect(md).toContain('feat/a')
    expect(md).toContain('error: cannot find Foo in scope')

    expect(formatByteSize(0)).toBe('0 MB')
    expect(formatByteSize(512 * 1024)).toBe('512 KB')
    expect(formatByteSize(15 * 1024 * 1024)).toBe('15.0 MB')
    expect(formatByteSize(2 * 1024 * 1024 * 1024)).toBe('2.00 GB')
  })
})
