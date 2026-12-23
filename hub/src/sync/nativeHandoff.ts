import type { Database } from 'bun:sqlite'
import { NativeTarget, NativeResult, NativeStorage, type NativeAction, type NativeLocation } from '@hapi/protocol'
import type { Session, Machine } from '@hapi/protocol/schemas'

type Checkpoint = { target: NativeTarget; phase: NativeLocation['phase']; reason?: string; namespace: string; at: number; guided?: boolean }
type Dependencies = {
    session: (id: string, namespace: string) => Session | undefined
    machine: (id: string) => Machine | undefined
    blocked: (id: string) => boolean
    probe: (id: string, request: unknown) => Promise<unknown>
    release: (id: string, target: NativeTarget) => Promise<unknown>
    inactive: (id: string) => Promise<boolean>
    resume: (id: string, namespace: string) => Promise<boolean>
}

function identity(s: Session) {
    const m = s.metadata
    const nativeId = m?.flavor === 'codex' ? m.codexSessionId : m?.flavor === 'claude'
        ? m.claudeSessionId : m?.dshConfirmedNativeId?.machineId === m?.machineId
            && m?.dshConfirmedNativeId?.sessionId === m?.dshSessionId ? m?.dshSessionId : undefined
    return NativeTarget.safeParse({ machineId: m?.machineId, directory: m?.path,
        nativeId, flavor: m?.flavor, sessionId: s.id, pid: m?.hostPid })
}

export class NativeThreadLoadedError extends Error {}

export class NativeHandoff {
    private readonly checkpoints = new Map<string, Checkpoint>()
    private readonly pending = new Set<string>()
    private timer?: ReturnType<typeof setInterval>

    constructor(private readonly db: Database, private readonly deps: Dependencies) {
        const rows = db.query<{ checkpoint: string }, []>('SELECT checkpoint FROM native_handoff').all()
        for (const row of rows) {
            const c = JSON.parse(row.checkpoint) as Checkpoint
            NativeTarget.parse(c.target)
            if (['releasing', 'returning'].includes(c.phase)) {
                c.phase = 'review'
                c.reason = 'HAPI restarted during handoff. Check ownership before continuing.'
            }
            this.checkpoints.set(c.target.sessionId, c)
        }
        this.timer = setInterval(() => this.tick(), 4000)
        this.timer.unref()
    }

    stop() { clearInterval(this.timer) }

    async storage(id: string, namespace: string) {
        const session = this.deps.session(id, namespace)
        const meta = session?.metadata
        const machine = meta?.machineId ? this.deps.machine(meta.machineId) : undefined
        if (meta?.flavor !== 'codex' || !meta.codexSessionId || !machine?.active ||
            machine.namespace !== namespace || !machine.metadata?.nativeHandoff) return null
        const result = NativeStorage.parse(await this.deps.probe(machine.id, {
            action: 'storage', machineId: machine.id, directory: meta.path, nativeId: meta.codexSessionId
        }))
        const fresh = this.deps.session(id, namespace)?.metadata
        if (fresh?.machineId !== machine.id || fresh.codexSessionId !== meta.codexSessionId) return null
        return result
    }

    private save(c: Checkpoint, phase: Checkpoint['phase'], reason?: string) {
        const id = c.target.sessionId
        const next = { ...c, phase, reason }
        this.db.query('INSERT OR REPLACE INTO native_handoff(id, checkpoint) VALUES (?, ?)').run(id, JSON.stringify(next))
        this.checkpoints.set(id, next)
    }
    private clear(id: string) {
        this.db.query('DELETE FROM native_handoff WHERE id = ?').run(id)
        this.checkpoints.delete(id)
    }

    holds(id: string) {
        const c = this.checkpoints.get(id)
        return this.pending.has(id) || Boolean(c && c.phase !== 'waiting')
    }

    private hasActivity(s: Session) {
        return Boolean(s.thinking || s.derivedToolWork || s.backgroundTaskCount ||
            s.backgroundTasks?.length || Object.keys(s.agentState?.requests ?? {}).length ||
            s.agentState?.dshPermissions?.pending || s.agentState?.steeringActive ||
            s.metadata?.codexResumePending)
    }

    private busy(s: Session) {
        return this.hasActivity(s) || this.deps.blocked(s.id)
    }

    describe(s: Session): NativeLocation | null {
        const m = s.metadata
        const c = this.checkpoints.get(s.id)
        const flavor = c?.target.flavor ?? m?.flavor
        if (flavor !== 'codex' && flavor !== 'claude' && flavor !== 'dsh') return null
        const candidate = this.deps.machine(c?.target.machineId ?? m?.machineId ?? '')
        const machine = candidate?.namespace === s.namespace ? candidate : undefined
        const device = machine?.metadata?.tailnetDevice
        const guided = machine?.metadata?.guidedHandoff === true
        const phase = c?.phase === 'released' && this.pending.has(s.id) ? 'releasing' : c?.phase ?? 'hapi'
        const resume = phase === 'released' && guided && machine?.active && machine.namespace === s.namespace && c?.namespace === s.namespace &&
            c?.guided && c.phase === 'released' && this.equal(c.target, s, false) && !s.active
            ? { directory: c.target.directory,
                command: (flavor === 'codex' ? 'codex resume ' : flavor === 'dsh' ? 'hapi dsh-terminal ' : 'claude --resume ') + c.target.nativeId } : undefined
        const reason = !machine?.active || machine.namespace !== s.namespace ? 'Device offline'
            : !machine.metadata?.nativeHandoff ? 'Enable handoff on the device runner'
            : m?.codexRuntime?.kind === 'attached' || s.agentState?.controlledByUser ? 'Already controlled locally'
            : !c && !s.active ? 'Reopen in HAPI first'
            : !identity(s).success ? 'No confirmed native session' : undefined
        return {
            id: s.id, app: { codex: 'Codex', claude: 'Claude Code', dsh: 'DSH' }[flavor],
            device: device || machine?.metadata?.displayName || machine?.metadata?.host || m?.host || 'Unknown device',
            tailnet: Boolean(device), phase, active: s.active,
            guided, resume,
            deepSeek: m?.deepSeekArchive ? 'archive' : m?.deepSeekSourceThreadId || s.model === 'DeepSeek-V4.1-Flash-1214' ? 'live' : undefined,
            reason: reason ?? c?.reason, busy: Boolean(s.active && this.hasActivity(s))
        }
    }

    private equal(t: NativeTarget, s: Session, requirePid = true) {
        const current = identity(s)
        return current.success && Object.entries(t).every(([key, value]) =>
            (!requirePid && key === 'pid') || current.data[key as keyof NativeTarget] === value)
    }

    tick() {
        for (const [id, c] of this.checkpoints) {
            if (c.phase !== 'waiting' || this.pending.has(id)) continue
            const s = this.deps.session(id, c.namespace)
            if (!s || !s.active || !this.equal(c.target, s) || Date.now() - c.at > 86_400_000) {
                this.clear(id)
                continue
            }
            if (!this.busy(s)) void this.act(id, c.namespace, 'send').catch(() => {
                if (this.checkpoints.get(id)?.phase === 'waiting') this.clear(id)
            })
        }
    }

    async act(id: string, namespace: string, action: NativeAction) {
        const get = () => this.deps.session(id, namespace)
        const s = get()
        if (!s || this.pending.has(id)) throw new Error('Session unavailable or handoff already running.')
        const old = this.checkpoints.get(id)
        if (action === 'cancel' && old?.phase === 'waiting') { this.clear(id); return }
        const location = this.describe(s)
        const machine = this.deps.machine(old?.target.machineId ?? s.metadata?.machineId ?? '')
        if (!machine?.active || !machine.metadata?.nativeHandoff || machine.namespace !== namespace) {
            throw new Error('The original device is unavailable.')
        }
        const sending = action === 'send' || action === 'when-idle'
        if (!location || (sending && location.reason)) throw new Error(location?.reason ?? 'Unsupported session')
        const parsed = identity(s)
        if (!parsed.success) throw new Error('Missing native identity.')
        const c: Checkpoint = old ?? { target: parsed.data, namespace, at: Date.now(), phase: 'waiting' }
        const t = c.target
        if (!this.equal(t, s, sending) || namespace !== c.namespace) throw new Error('The session identity changed.')
        if (sending && (!s.active || old && old.phase !== 'waiting')) throw new Error('Handoff already started.')
        if (action === 'when-idle') { this.save(c, 'waiting'); return }
        if (!sending && (!old || old.phase === 'waiting' || action === 'cancel')) throw new Error('No handoff to manage.')
        if (this.busy(s)) throw new Error('Wait for turns, approvals, queued input and jobs to finish.')
        const probe = async (op: 'prepare' | 'open' | 'check') =>
            NativeResult.parse(await this.deps.probe(t.machineId, { action: op, target: t }))
        this.pending.add(id)
        try {
            if (sending) {
                const ready = await probe('prepare')
                if (ready.state !== 'ready') throw new Error(ready.reason ?? 'The native app is not ready.')
                const fresh = get()
                if (!fresh?.active || !this.equal(t, fresh) || this.busy(fresh)) throw new Error('Session changed or became busy.')
                this.save(c, 'releasing')
                const released = await this.deps.release(id, t) as { accepted?: boolean }
                if (!released?.accepted) { this.clear(id); throw new Error('Worker refused to release. Check native activity.') }
                if (!await this.deps.inactive(id)) throw new Error('Waiting for the old worker to exit.')
                this.save(c, 'released')
            }
            const now = get()
            if (!now || !this.equal(t, now, false)) throw new Error('The native thread changed.')
            if (now.active) {
                if (action === 'check' && old?.phase === 'review') {
                    const check = NativeResult.parse(await this.deps.probe(t.machineId, { action: 'prepare', target: parsed.data }))
                    if (check.state === 'ready') { this.clear(id); return }
                }
                throw new Error('A HAPI worker is still connected. Check again.')
            }
            if (this.busy(now)) throw new Error('Pending work detected. Check again.')
            const status = await probe('check')
            if (action === 'return') {
                if (status.state !== 'free') {
                    if (status.state === 'opened') {
                        this.save(c, 'opened')
                        throw new NativeThreadLoadedError('Close the native chat on the device first.')
                    }
                    throw new Error(status.reason ?? 'Close the native chat on the device first.')
                }
                const fresh = get()
                if (!fresh || fresh.active || !this.equal(t, fresh, false) || this.busy(fresh)) throw new Error('The session changed.')
                this.save(c, 'returning')
                const ok = await this.deps.resume(id, namespace)
                let final = get()
                // DSH connects the worker before ACP resumes and verifies its native ID.
                // Keep the return locked during that interval. Never accept a different binding.
                for (let i = 0; ok && t.flavor === 'dsh' && i < 100 && final?.active; i++) {
                    const m = final.metadata
                    if (m?.flavor !== 'dsh' || m.machineId !== t.machineId || m.path !== t.directory
                        || m.dshSessionId !== t.nativeId || m.dshConfirmedNativeId) break
                    await new Promise(resolve => setTimeout(resolve, 100))
                    final = get()
                }
                if (!ok || !final?.active || !this.equal(t, final, false)) throw new Error('Could not verify the original thread. Check ownership.')
                this.clear(id)
                return
            }
            const result = status.state === 'free' && action !== 'check' ? await probe('open') : status
            this.save({ ...c, guided: result.state === 'guided' || (result.state === 'free' && c.guided) },
                result.state === 'opened' ? 'opened' : 'released', result.reason)
        } catch (e) {
            const phase = this.checkpoints.get(id)?.phase
            if (phase === 'releasing' || phase === 'returning') this.save(c, 'review', 'Ownership unconfirmed. Check again.')
            throw e
        } finally { this.pending.delete(id) }
    }
}
