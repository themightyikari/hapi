import { expect, it, vi } from 'vitest'
import type { DshPolicy } from '@hapi/protocol'
import { DshPermissions } from './permissions'
import type { DshSession } from './session'
import { AcpSdkBackend } from '@/agent/backends/acp/AcpSdkBackend'
import { AcpMessageHandler } from '@/agent/backends/acp/AcpMessageHandler'

function fixture(saved?: { sessionId: string; policy: DshPolicy }, tagged = true) {
    const session = {
        sessionId: 'test',
        applyDshMode: vi.fn(),
        client: { updateAgentState: vi.fn(), updateMetadata: vi.fn(), getMetadata: () => ({ dshApproval: saved }) }
    }
    const approvals = new DshPermissions(session as unknown as DshSession, 'default', vi.fn())
    approvals.setSandboxExceptionSupport(tagged)
    const set = (policy: DshPolicy) => approvals.request({ revision: approvals.snapshot.revision, policy })
    const request = {
        id: 'request1', toolCallId: 'tool1', sessionId: 'test',
        options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }]
    }
    function call(name: string, command = '') {
        approvals.observe({ type: 'tool_call', name, status: 'in_progress', id: 'tool1', input: { command } })
        return approvals.decision(request)
    }
    return { approvals, set, request, call }
}

it('matches the current DSH tool by id, without interpreting commands as file edits', () => {
    const { approvals, set, request, call } = fixture()
    set({ mode: 'ask' })
    expect(call('Read')).toBe('ask')
    set({ mode: 'auto-edit' })
    expect(call('Edit')).toBe('once')
    expect(approvals.decision({ ...request, toolCallId: 'wrong' })).toBe('ask')
    expect(approvals.decision({ ...request, sessionId: 'wrong' })).toBe('ask')
    expect(approvals.decision({ ...request, options: [] })).toBe('ask')
    expect(call('Bash', 'echo Edit')).toBe('ask')
    expect(call('Write')).toBe('once')
    approvals.endTurn()
    expect(approvals.decision(request)).toBe('ask')
    set({ mode: 'safe-yolo' })
    expect(call('Bash', 'echo ok')).toBe('once')
    set({ mode: 'default' })
    expect(call('Bash')).toBe('default')
})

it('asks on every sandbox exception, even when the matching tool is allowed', () => {
    const { approvals, set, request, call } = fixture()
    for (const mode of ['default', 'ask', 'safe-yolo', 'auto-edit', 'custom'] as const) {
        set(mode === 'custom' ? { mode, allow: ['bash', 'edit'] } : { mode })
        for (const name of ['bash', 'edit']) {
            call(name, 'pwd')
            expect(approvals.decision({ ...request, rawInput: { sandboxException: 'escalation' } })).toBe('ask')
            expect(approvals.decision({ ...request, rawOutput: { sandbox_exception: 'escalation' } })).toBe('ask')
            approvals.observe({ type: 'tool_call', name, status: 'in_progress', id: 'tool1',
                input: { command: 'pwd', sandbox_permissions: 'danger-full-access' } })
            expect(approvals.decision(request)).toBe('ask')
            approvals.endTurn()
            expect(approvals.decision(request)).toBe('ask')
        }
    }
})

it('asks when a worker cannot distinguish a sandbox exception from an ordinary request', () => {
    const { approvals, set, call } = fixture({ sessionId: 'test', policy: { mode: 'auto-edit' } }, false)
    expect(call('Edit')).toBe('ask')
    expect(() => set({ mode: 'safe-yolo' })).toThrow('sandbox exceptions')
    expect(() => approvals.setLegacy('safe-yolo')).toThrow('sandbox exceptions')
})

it('requires confirmed Full YOLO to be applied to this session before allowing a sandbox exception', async () => {
    const { approvals, request, call } = fixture()
    const exception = { ...request, rawInput: { sandboxException: 'escalation' } }
    const change = { revision: approvals.snapshot.revision, policy: { mode: 'yolo' } }
    expect(() => approvals.request(change)).toThrow()
    approvals.request({ ...change, confirmFullAccess: true })
    call('Bash', 'pwd')
    expect(approvals.decision(exception)).toBe('ask')
    await approvals.applyWhenIdle(true, async () => {})
    expect(approvals.decision(exception)).toBe('once')
    expect(approvals.decision({ ...exception, sessionId: 'other' })).toBe('ask')
})

it('scopes custom grants to a single conversation and asks on ambiguous shell calls', () => {
    const { set, call } = fixture()
    set({ mode: 'custom', allow: ['read', 'git'] })
    expect(call('Read')).toBe('once')
    expect(call('Edit')).toBe('ask')
    expect(call('Bash', 'git status')).toBe('once')
    expect(call('Bash', 'ssh box')).toBe('ask')
    expect(call('Bash', 'git status && ssh box')).toBe('ask')
    expect(call('Bash', 'git $(echo status)')).toBe('ask')
    set({ mode: 'custom', allow: ['ssh', 'bash', 'edit'] })
    expect(call('Bash', 'ssh box pwd')).toBe('once')
    expect(call('Bash', 'ls -l')).toBe('once')
    expect(call('Bash', 'git status')).toBe('ask')
    expect(call('Bash', 'sudo ssh box')).toBe('ask')
    expect(call('Other')).toBe('ask')
    expect(fixture().call('Edit')).toBe('default')
})

it('orders DSH tool updates before an id-only ACP permission request on the same tick', async () => {
    const { approvals, set } = fixture()
    set({ mode: 'auto-edit' })
    const backend = new AcpSdkBackend({ command: 'unused', flavor: 'dsh' })
    const internal = backend as unknown as {
        messageHandler: AcpMessageHandler
        handleSessionUpdate(params: unknown): void
        handlePermissionRequest(params: unknown, requestId: number): Promise<unknown>
    }
    internal.messageHandler = new AcpMessageHandler(message => approvals.observe(message), { flavor: 'dsh' })
    backend.onPermissionRequest(request => {
        void backend.respondToPermission(request.sessionId, request, approvals.decision(request) === 'once'
            ? { outcome: 'selected', optionId: 'allow-once' } : { outcome: 'cancelled' })
    })
    internal.handleSessionUpdate({ sessionId: 'test', update: {
        sessionUpdate: 'tool_call', toolCallId: 'call', title: 'Edit', kind: 'other',
        status: 'in_progress', rawInput: { file_path: 'example.txt' }
    } })
    const answer = await internal.handlePermissionRequest({
        sessionId: 'test', toolCall: { toolCallId: 'call' },
        options: [{ optionId: 'allow-once', kind: 'allow_once' }]
    }, 1)
    expect(answer).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
})

it('restores rules only on the same native session', () => {
    const policy: DshPolicy = { mode: 'custom', allow: ['edit'] }
    expect(fixture({ sessionId: 'test', policy }).call('Write')).toBe('once')
    expect(fixture({ sessionId: 'other', policy }).call('Write')).toBe('default')
})
