import { randomUUID } from 'node:crypto'
import {
    DshPermissionChangeSchema, dshLaunchMode, dshSandbox, isDshSandboxException,
    type DSH_RULES, type DshPermissionState, type DshPolicy
} from '@hapi/protocol'
import type { AgentMessage, PermissionRequest } from '@/agent/types'
import type { DshSession } from './session'

type Rule = typeof DSH_RULES[number]
type Call = { name: string; input: unknown }

export function classifyDshTool(call: Call): Rule | undefined {
    switch (call.name.toLowerCase()) {
        case 'edit': case 'write': case 'multiedit': case 'apply_patch': case 'write_file': case 'edit_file':
            return 'edit'
        case 'read': case 'read_file': case 'glob': case 'grep': case 'ls':
            return 'read'
        case 'ssh': return 'ssh'
        case 'git': return 'git'
        case 'bash': case 'shell': case 'exec_command': {
            const input = call.input
            if (!input || typeof input !== 'object' || !('command' in input) || typeof input.command !== 'string') return
            const command = input.command.trim()
            // Only classify a single plain invocation. A shell can hide another
            // executable behind wrappers, substitutions or pipelines.
            if (!/^[a-zA-Z0-9_./:@%+,=-]+(?:[ \t]+[a-zA-Z0-9_./:@%+,=-]+)*$/.test(command)) return
            const [program] = command.split(/[ \t]+/)
            if (program === 'git' || program === 'ssh') return program
            // A bounded shortlist, never a claim that arbitrary shell code is safe.
            return ['pwd', 'ls', 'cat', 'head', 'tail', 'wc', 'echo', 'date', 'whoami', 'which', 'uname'].includes(program)
                ? 'bash' : undefined
        }
    }
    return undefined
}

export class DshPermissions {
    private state: DshPermissionState
    private readonly calls = new Map<string, Call>()
    private readonly pinned = process.env.DSH_PERMISSION_MODE
    constructor(private readonly session: DshSession, launch: string | undefined, private readonly wake: () => void) {
        const mode = launch === 'yolo' || launch === 'read-only' || launch === 'safe-yolo' ? launch : 'default'
        const saved = session.client.getMetadata?.()?.dshApproval
        const current: DshPolicy = saved && saved.sessionId === session.sessionId && dshLaunchMode(saved.policy.mode) === mode
            ? saved.policy : { mode }
        this.state = { revision: randomUUID(), current, pending: null, phase: 'ready' }
    }

    get snapshot() { return this.state }
    get hasTools() { return this.calls.size > 0 }
    observe(message: AgentMessage) {
        if (message.type === 'tool_call') {
            if (message.status === 'completed' || message.status === 'failed') this.calls.delete(message.id)
            else this.calls.set(message.id, { name: message.title ?? message.name, input: message.input })
        }
        if (message.type === 'tool_result') this.calls.delete(message.id)
    }
    endTurn() { this.calls.clear() }
    setSandboxExceptionSupport(tagged: boolean) {
        if (this.state.sandboxExceptionsTagged !== tagged) this.update({ sandboxExceptionsTagged: tagged })
    }
    requiresOneShot(request: PermissionRequest) {
        return !this.state.sandboxExceptionsTagged ||
            isDshSandboxException(this.calls.get(request.toolCallId)?.input) ||
            isDshSandboxException(request.rawInput, request.title) || isDshSandboxException(request.rawOutput)
    }

    decision(request: PermissionRequest): 'ask' | 'once' | 'default' {
        const policy = this.state.current
        if (policy.mode === 'ask' || policy.mode === 'read-only') return 'ask'
        if (!this.session.sessionId || request.sessionId !== this.session.sessionId ||
            !request.options.some(o => o.kind === 'allow_once')) return 'ask'
        if (policy.mode === 'yolo') return 'once'
        // Stock DSH can send the same id-only event for an ordinary tool and
        // its sandbox escalation. Only the extension disambiguates the two.
        if (this.requiresOneShot(request)) return 'ask'
        // Official DSH supplies just an id in request_permission. Its matching
        // tool_call is sent first, with a tool name and parsed arguments.
        const call = this.calls.get(request.toolCallId)
        if (!call || (request.title && request.title !== call.name)) return 'ask'
        if (!call.input || typeof call.input !== 'object') return 'ask'
        if (policy.mode === 'default') return 'default'
        if (policy.mode === 'safe-yolo') return 'once'
        const rule = classifyDshTool(call)
        if (!rule) return 'ask'
        return (policy.mode === 'auto-edit' ? rule === 'edit' : policy.allow?.includes(rule)) ? 'once' : 'ask'
    }

    publish() {
        const snapshot = this.state
        this.session.client.updateAgentState(s => ({ ...s, dshPermissions: snapshot }))
    }
    private update(changes: Partial<DshPermissionState>) {
        this.state = { ...this.state, error: undefined, ...changes, revision: randomUUID() }
        this.publish()
    }
    private commit(policy: DshPolicy) {
        const sessionId = this.session.sessionId
        if (!sessionId) throw new Error('DSH session unavailable')
        this.session.applyDshMode(dshLaunchMode(policy.mode))
        this.session.client.updateMetadata(m => ({ ...m, dshApproval: { sessionId, policy } }))
        this.update({ current: policy, pending: null, phase: 'ready' })
    }
    setLegacy(mode: 'default' | 'safe-yolo') {
        if (!this.state.sandboxExceptionsTagged) throw new Error('This DSH worker cannot identify sandbox exceptions.')
        if (this.state.phase !== 'ready' || dshSandbox(this.state.current.mode) !== 'workspace-write') {
            throw new Error('Use DSH permission settings to change this preset')
        }
        this.commit({ mode })
    }

    request(payload: unknown) {
        const { revision, policy } = DshPermissionChangeSchema.parse(payload)
        if (revision !== this.state.revision || this.state.phase === 'restarting') {
            throw new Error('Permission settings changed. Refresh the chat.')
        }
        if (!policy) {
            this.update({ pending: null, phase: 'ready' })
        } else if (!this.state.sandboxExceptionsTagged) {
            throw new Error('This DSH worker cannot identify sandbox exceptions.')
        } else if (dshSandbox(policy.mode) === dshSandbox(this.state.current.mode)) {
            this.commit(policy)
        } else {
            if (this.pinned) throw new Error('This machine has a fixed DSH sandbox preset.')
            this.update({ pending: policy, phase: 'waiting' })
            this.wake()
        }
        return this.state
    }

    async applyWhenIdle(canResume: boolean, restart: (mode: string) => Promise<void>) {
        const target = this.state.pending
        if (!target || this.state.phase !== 'waiting') return
        if (!canResume || !this.session.sessionId) {
            this.update({ pending: null, phase: 'failed', error: 'Native resume unavailable. The worker was left running.' })
            return
        }
        this.update({ phase: 'restarting' })
        try {
            await restart(dshLaunchMode(target.mode))
        } catch {
            try {
                await restart(dshLaunchMode(this.state.current.mode))
                this.update({ phase: 'failed', pending: null, error: 'Could not switch. Restored the previous worker settings.' })
            } catch {
                this.update({ phase: 'failed', pending: null, error: 'Could not resume the original chat. No fresh chat was created.' })
            }
            return
        }
        this.commit(target)
    }
}
