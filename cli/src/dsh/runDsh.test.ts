import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RPC_METHODS } from '@hapi/protocol'
import type { AgentBackend, PermissionRequest } from '@/agent/types'
import { AcpPermissionHandler } from '@/modules/common/permission/AcpPermissionHandler'
import type { DshSession } from './session'

const harness = vi.hoisted(() => {
    const session = {
        rpcHandlerManager: { registerHandler: vi.fn() },
        keepAlive: vi.fn(),
        updateAgentState: vi.fn(),
        emitMessagesConsumed: vi.fn(),
        updateMetadata: vi.fn(),
        getMetadata: vi.fn(() => ({})),
        onUserMessage: vi.fn(),
        onCancelQueuedMessage: vi.fn()
    }
    const lifecycleOptions: { stopKeepAlive?: () => void; onBeforeClose?: () => void | Promise<void> } = {}
    const lifecycle = {
        registerProcessHandlers: vi.fn(),
        cleanupAndExit: vi.fn(async () => {
            lifecycleOptions.stopKeepAlive?.()
        }),
        markCrash: vi.fn(),
        setSessionEndReason: vi.fn(),
        setArchiveReason: vi.fn()
    }

    return {
        session,
        lifecycle,
        lifecycleOptions,
        bootstrapExistingSession: vi.fn(),
        bootstrapSession: vi.fn(),
        setControlledByUser: vi.fn(),
        createRunnerLifecycle: vi.fn((options: typeof lifecycleOptions) => {
            lifecycleOptions.stopKeepAlive = options.stopKeepAlive
            lifecycleOptions.onBeforeClose = options.onBeforeClose
            return lifecycle
        }),
        registerKillSessionHandler: vi.fn(),
        launcherLaunch: vi.fn(async () => {}),
        launcherConstructor: vi.fn()
    }
})

vi.mock('@/agent/sessionFactory', () => ({
    bootstrapExistingSession: harness.bootstrapExistingSession,
    bootstrapSession: harness.bootstrapSession
}))
vi.mock('@/agent/runnerLifecycle', () => ({
    createRunnerLifecycle: harness.createRunnerLifecycle,
    setControlledByUser: harness.setControlledByUser
}))
vi.mock('@/claude/registerKillSessionHandler', () => ({
    registerKillSessionHandler: harness.registerKillSessionHandler
}))
vi.mock('@/ui/logger', () => ({
    logger: {
        getLogPath: vi.fn(() => '/tmp/dsh-test/hapi.log'),
        debug: vi.fn()
    }
}))
vi.mock('./dshRemoteLauncher', () => ({
    DshRemoteLauncher: class {
        constructor(...args: unknown[]) {
            harness.launcherConstructor(...args)
        }

        async launch(): Promise<void> {
            await harness.launcherLaunch()
        }

        async kill(): Promise<void> {}
    }
}))

import { runDsh } from './runDsh'

describe('runDsh', () => {
    beforeEach(() => {
        harness.session.rpcHandlerManager.registerHandler.mockClear()
        harness.lifecycleOptions.stopKeepAlive = undefined
        harness.lifecycleOptions.onBeforeClose = undefined
        harness.lifecycle.markCrash.mockClear()
        harness.bootstrapExistingSession.mockReset()
        harness.bootstrapSession.mockReset()
        harness.setControlledByUser.mockClear()
        harness.createRunnerLifecycle.mockClear()
        harness.registerKillSessionHandler.mockClear()
        harness.session.keepAlive.mockClear()
        harness.session.updateAgentState.mockClear()
        harness.launcherLaunch.mockClear()
        harness.launcherConstructor.mockClear()
        harness.session.updateMetadata.mockClear()
        harness.session.getMetadata.mockReturnValue({})
        harness.bootstrapExistingSession.mockResolvedValue({
            api: {},
            session: harness.session,
            sessionInfo: {
                id: 'hapi-session-dsh',
                metadata: { dshSessionId: 'dsh-session-1' }
            },
            machineId: 'm1'
        })
        harness.bootstrapSession.mockResolvedValue({
            api: {},
            session: harness.session,
            sessionInfo: { id: 'hapi-session-fresh', metadata: {} },
            machineId: 'm1'
        })
    })

    function liveDshSession(): DshSession {
        const call = harness.launcherConstructor.mock.calls[0]
        if (!call) throw new Error('expected a DshSession to be passed to the launcher')
        return call[0] as DshSession
    }

    function configRpc() {
        const entry = harness.session.rpcHandlerManager.registerHandler.mock.calls
            .find(([method]) => method === RPC_METHODS.SetSessionConfig)
        if (!entry) throw new Error('Missing session config RPC')
        return entry[1] as (config: { permissionMode: string }) => Promise<unknown>
    }

    it('switches future Bash approvals during a turn without answering earlier cards or restarting', async () => {
        harness.launcherLaunch.mockImplementationOnce(async () => {
            const session = liveDshSession()
            session.onThinkingChange(true)
            const configure = configRpc()
            let request!: (request: PermissionRequest) => void
            const respond = vi.fn(async () => {})
            const backend = {
                onPermissionRequest: (callback: typeof request) => { request = callback },
                respondToPermission: respond
            }
            const bridge = new AcpPermissionHandler(session.client, backend as unknown as AgentBackend,
                () => session.getPermissionMode())
            const bash = (id: string) => request({
                id, sessionId: 'test-dsh', toolCallId: id, title: 'Bash', kind: 'execute',
                rawInput: { command: 'echo test' },
                options: [
                    { optionId: 'always', name: 'Always', kind: 'allow_always' },
                    { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
                    { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }
                ]
            })
            expect(session.getPermissionMode()).toBe('default')
            bash('pending')
            expect(bridge.hasPendingRequests()).toBe(true)
            await expect(configure({ permissionMode: 'safe-yolo' })).resolves.toEqual({ applied: { permissionMode: 'safe-yolo' } })
            expect(harness.session.keepAlive).toHaveBeenLastCalledWith(true, 'remote', expect.objectContaining({ permissionMode: 'safe-yolo' }))
            expect(respond).not.toHaveBeenCalled()
            bash('next')
            expect(respond).toHaveBeenCalledWith('test-dsh', expect.objectContaining({ id: 'next' }),
                { outcome: 'selected', optionId: 'allow-once' })
            expect(bridge.hasPendingRequests()).toBe(true)
            await configure({ permissionMode: 'default' })
            bash('manual-again')
            expect(respond).toHaveBeenCalledTimes(1)
            expect(harness.session.keepAlive).toHaveBeenLastCalledWith(true, 'remote', expect.objectContaining({ permissionMode: 'default' }))
            await expect(configure({ permissionMode: 'yolo' })).rejects.toThrow('Invalid permission mode')
            expect(session.getPermissionMode()).toBe('default')
        })
        await runDsh({ startedBy: 'terminal', workingDirectory: '/tmp/project' })
        expect(harness.lifecycle.markCrash).not.toHaveBeenCalled()
        expect(harness.launcherLaunch).toHaveBeenCalledTimes(1)
    })

    it.each(['read-only', 'yolo'])('preserves an explicit %s launch preset', async (permissionMode) => {
        await runDsh({ permissionMode, workingDirectory: '/tmp/project' })
        await expect(configRpc()({ permissionMode: 'safe-yolo' })).rejects.toThrow('sandbox presets')
        expect(liveDshSession().getPermissionMode()).toBe(permissionMode)
    })

    function metadataAfterConfirmation(nativeId: string): Record<string, unknown> {
        liveDshSession().onSessionFound(nativeId)
        const update = harness.session.updateMetadata.mock.calls.at(-1)
        if (!update) throw new Error('expected onSessionFound to update metadata')
        const updater = update[0] as (metadata: Record<string, unknown>) => Record<string, unknown>
        return updater({})
    }

    it('registers the local handoff RPC for an active DSH resume', async () => {
        await runDsh({
            existingSessionId: 'hapi-session-dsh',
            resumeSessionId: 'dsh-session-1',
            startedBy: 'terminal',
            startingMode: 'remote',
            workingDirectory: '/tmp/project'
        })

        expect(harness.session.rpcHandlerManager.registerHandler).toHaveBeenCalledWith(
            RPC_METHODS.HandoffLocal,
            expect.any(Function)
        )
    })

    it('confirms the native id on a fresh launch and drops it after a fallback to a different id', async () => {
        await runDsh({ startedBy: 'terminal', workingDirectory: '/tmp/project' })

        expect(harness.bootstrapSession.mock.calls[0][0]).not.toHaveProperty('requireMetadataFlush')
        expect(metadataAfterConfirmation('d1')).toEqual({
            dshSessionId: 'd1',
            dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' }
        })
        const afterFallback = metadataAfterConfirmation('d2')
        expect(afterFallback.dshSessionId).toBe('d2')
        expect('dshConfirmedNativeId' in afterFallback).toBe(false)
    })

    it('requires and verifies the metadata flush on a confirmed reopen', async () => {
        const prior = {
            path: '/tmp/project',
            host: 'localhost',
            flavor: 'dsh',
            machineId: 'm1',
            dshSessionId: 'd1',
            dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' }
        }
        harness.bootstrapExistingSession.mockResolvedValue({
            api: {},
            session: harness.session,
            sessionInfo: { id: 'hapi-session-dsh', metadata: prior },
            machineId: 'm1'
        })

        await runDsh({ existingSessionId: 'hapi-session-dsh', workingDirectory: '/tmp/project' })

        const options = harness.bootstrapExistingSession.mock.calls[0][0]
        expect(options.requireMetadataFlush(prior)).toBe(true)
        expect(options.requireMetadataFlush({ ...prior, dshConfirmedNativeId: undefined })).toBe(false)

        harness.session.getMetadata.mockReturnValue({ dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' } })
        await expect(runDsh({ existingSessionId: 'hapi-session-dsh', workingDirectory: '/tmp/project' }))
            .rejects.toThrow('retained native-id confirmation')
    })

    it.each([['0', 'm1', 'd1'], ['1', 'other', 'd1'], ['1', 'm1', 'd2']])(
        'rejects an imported DSH reopen with shared profile %s, device %s, resume id %s',
        async (shared, machineId, resumeSessionId) => {
            vi.stubEnv('HAPI_NATIVE_HANDOFF', '1')
            vi.stubEnv('HAPI_DSH_SHARED_PROFILE', shared)
            try {
                harness.bootstrapExistingSession.mockResolvedValue({
                    api: {}, session: harness.session, machineId,
                    sessionInfo: { id: 'hapi-session-dsh', metadata: {
                        path: '/tmp/project', host: 'localhost', flavor: 'dsh', machineId: 'm1',
                        dshImportedAt: 1, dshSessionId: 'd1'
                    } }
                })
                await expect(runDsh({ existingSessionId: 'hapi-session-dsh', workingDirectory: '/tmp/project', resumeSessionId }))
                    .rejects.toThrow('Imported DSH chats require')
            } finally {
                vi.unstubAllEnvs()
            }
        }
    )

    it('re-confirms an unchanged native id on a same-machine DSH reopen', async () => {
        harness.bootstrapExistingSession.mockResolvedValue({
            api: {},
            session: harness.session,
            sessionInfo: {
                id: 'hapi-session-dsh',
                metadata: {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'dsh',
                    machineId: 'm1',
                    dshSessionId: 'd1',
                    dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' }
                }
            },
            machineId: 'm1'
        })
        await runDsh({ existingSessionId: 'hapi-session-dsh', workingDirectory: '/tmp/project' })

        expect(metadataAfterConfirmation('d1')).toEqual({
            dshSessionId: 'd1',
            dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' }
        })
    })

    const ineligibleReopens = [
        ['cross-machine reopen', 'm2', { flavor: 'dsh', machineId: 'm1', dshSessionId: 'd1', dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' } }, 'd1'],
        ['missing prior machine id', 'm1', { flavor: 'dsh', dshSessionId: 'd1', dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' } }, 'd1'],
        ['prior flavor absent', 'm1', { machineId: 'm1', dshSessionId: 'd1', dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' } }, 'd1'],
        ['prior flavor null', 'm1', { flavor: null, machineId: 'm1', dshSessionId: 'd1', dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' } }, 'd1'],
        ['prior flavor is claude', 'm1', { flavor: 'claude', machineId: 'm1', dshSessionId: 'd1', dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' } }, 'd1'],
        ['resume switched to another native id', 'm1', { flavor: 'dsh', machineId: 'm1', dshSessionId: 'd1', dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' } }, 'd2'],
        ['resume fell back to a new native id', 'm1', { flavor: 'dsh', machineId: 'm1', dshSessionId: 'd1', dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' } }, 'd2'],
        ['pre-upgrade row without a confirmation', 'm1', { flavor: 'dsh', machineId: 'm1', dshSessionId: 'd1' }, 'd1'],
        ['second reopen of a previously rejected row', 'm1', { flavor: 'dsh', machineId: 'm1', dshSessionId: 'd2' }, 'd2']
    ] as const

    it.each(ineligibleReopens)('writes the native id without a confirmation for %s', async (_label, machineId, prior, confirmedId) => {
        harness.bootstrapExistingSession.mockResolvedValue({
            api: {},
            session: harness.session,
            sessionInfo: { id: 'hapi-session-dsh', metadata: prior as never },
            machineId
        })
        await runDsh({ existingSessionId: 'hapi-session-dsh', workingDirectory: '/tmp/project' })

        const updated = metadataAfterConfirmation(confirmedId)
        expect(updated.dshSessionId).toBe(confirmedId)
        expect('dshConfirmedNativeId' in updated).toBe(false)
    })
})
