import { afterEach, describe, expect, it } from 'bun:test'
import type { Machine, Session } from '@hapi/protocol/schemas'
import { Store } from '../store'
import { NativeHandoff } from './nativeHandoff'

const cleanups: (() => void)[] = []
afterEach(() => { for (const close of cleanups.splice(0)) close() })

function lab(flavor = 'codex') {
    const store = new Store(':memory:')
    const metadata = { host: 'local', path: '/lab', name: 'Keep this title', machineId: 'machine',
        hostPid: 42, flavor, codexSessionId: 'native', claudeSessionId: 'native',
        dshSessionId: 'native', dshConfirmedNativeId: { machineId: 'machine', sessionId: 'native' } }
    const stored = store.sessions.getOrCreateSession('lab', metadata, null, 'default')
    const s = { ...stored, metadata, active: true, thinking: false } as unknown as Session
    const machine = { id: 'machine', active: true, namespace: 'default',
        metadata: { host: 'local', nativeHandoff: true, tailnetDevice: 'macbook-pro' } } as Machine
    const events: string[] = []
    const state = { loaded: false, job: false, refuse: false, timeout: false, launchFails: false, duringPrepare: () => {}, duringLaunch: () => {} }
    const hooks = { afterConnect: () => {} }
    const create = () => {
        const manager = new NativeHandoff(store.nativeCheckpoints(), {
            session: (id, ns) => id === s.id && ns === s.namespace ? s : undefined,
            machine: () => machine,
            blocked: () => state.job,
            probe: async (_, request) => {
                const { action } = request as { action: string }
                events.push(action)
                if (action === 'storage') return { sourceBytes: 4500, availableBytes: 190000 }
                if (action === 'prepare') { state.duringPrepare(); return { state: 'ready' } }
                if (action === 'open') {
                    state.duringLaunch()
                    if (machine.metadata?.guidedHandoff) return { state: 'guided' }
                    if (state.launchFails) return { state: 'blocked', reason: 'Launch failed' }
                    state.loaded = true
                }
                return { state: state.loaded ? 'opened' : 'free' }
            },
            release: async (id, t) => {
                expect(id).toBe(s.id)
                expect(t.nativeId).toBe('native')
                events.push('release')
                if (state.timeout) throw new Error('timeout')
                if (!state.refuse) s.active = false
                return { accepted: !state.refuse }
            },
            inactive: async () => !s.active,
            resume: async id => {
                expect(id).toBe(s.id)
                events.push('resume')
                s.active = true
                s.metadata!.hostPid = 84
                hooks.afterConnect()
                return true
            }
        })
        cleanups.unshift(() => manager.stop())
        return manager
    }
    cleanups.push(() => store.close())
    return { s, machine, state, create, h: create(), events, store, hooks }
}

describe('native handoff on disposable HAPI rows', () => {
    it('waits for DSH identity after worker connection and blocks a second return', async () => {
        const { s, h, state, hooks, events } = lab('dsh')
        await h.act(s.id, 'default', 'send')
        state.loaded = false
        hooks.afterConnect = () => { s.metadata!.dshConfirmedNativeId = undefined }
        const returning = h.act(s.id, 'default', 'return')
        await Bun.sleep(15)
        expect(h.holds(s.id)).toBe(true)
        await expect(h.act(s.id, 'default', 'return')).rejects.toThrow('already running')
        s.metadata!.dshConfirmedNativeId = { machineId: 'machine', sessionId: 'native' }
        await returning
        expect(events.filter(e => e === 'resume')).toHaveLength(1)
        expect(h.holds(s.id)).toBe(false)
    })

    it('retains review when the returning DSH client confirms another chat', async () => {
        const { s, h, state, hooks } = lab('dsh')
        await h.act(s.id, 'default', 'send')
        state.loaded = false
        hooks.afterConnect = () => { s.metadata!.dshConfirmedNativeId = { machineId: 'machine', sessionId: 'wrong' } }
        await expect(h.act(s.id, 'default', 'return')).rejects.toThrow('original thread')
        expect(h.holds(s.id)).toBe(true)
        expect(h.describe(s)?.phase).toBe('review')
    })

    it('stops if an approval appears during handoff preparation', async () => {
        const { s, h, state, events } = lab()
        state.duringPrepare = () => { Object.assign(s, { agentState: { requests: { pending: {} } } }) }
        await expect(h.act(s.id, 'default', 'send')).rejects.toThrow('busy')
        expect(events).toEqual(['prepare'])
        expect(s.active).toBe(true)
    })

    it('recovers from a lost runner reply without allowing another writer', async () => {
        const { s, h, state, create } = lab()
        state.duringLaunch = () => { throw new Error('connection lost') }
        await expect(h.act(s.id, 'default', 'send')).rejects.toThrow('connection lost')
        h.stop()
        const restored = create()
        expect(restored.holds(s.id)).toBe(true)
        expect(s.active).toBe(false)
        state.duringLaunch = () => {}
        await restored.act(s.id, 'default', 'return')
        expect(restored.holds(s.id)).toBe(false)
    })
    it('keeps return disabled until launch verification settles across browser reloads', async () => {
        const { h, s, state } = lab('claude')
        let observed: string | undefined
        state.duringLaunch = () => { observed = h.describe(s)?.phase }
        await h.act(s.id, 'default', 'send')
        expect(observed).toBe('releasing')
        expect(h.describe(s)?.phase).toBe('opened')
    })
    for (const [flavor, command] of [['codex', 'codex resume native'], ['claude', 'claude --resume native'], ['dsh', 'hapi dsh-terminal native']]) {
        it('offers a guided ' + flavor + ' command only for a released verified binding', async () => {
            const { h, s, machine } = lab(flavor)
            machine.metadata!.guidedHandoff = true
            expect(h.describe(s)?.resume).toBeUndefined()
            await h.act(s.id, 'default', 'send')
            expect(h.describe(s)?.resume).toEqual({ command, directory: '/lab' })
            machine.active = false
            expect(h.describe(s)?.resume).toBeUndefined()
            machine.active = true
            await h.act(s.id, 'default', 'return')
            expect(h.describe(s)?.resume).toBeUndefined()
        })
    }
    it('measures only the authorized source and never releases a worker during review', async () => {
        const { h, s, events, machine } = lab()
        expect(await h.storage(s.id, 'other')).toBeNull()
        expect(await h.storage(s.id, 'default')).toEqual({ sourceBytes: 4500, availableBytes: 190000 })
        machine.active = false
        expect(await h.storage(s.id, 'default')).toBeNull()
        expect(events).toEqual(['storage'])
    })
    it('does not release DSH while a steering turn or policy change is pending', async () => {
        const { h, s, events } = lab('dsh')
        s.agentState = { steeringActive: true } as Session['agentState']
        await expect(h.act(s.id, 'default', 'send')).rejects.toThrow('Wait')
        s.agentState = { dshPermissions: { pending: { mode: 'default' } } } as Session['agentState']
        await expect(h.act(s.id, 'default', 'send')).rejects.toThrow('Wait')
        expect(events).toEqual([])
    })
    for (const flavor of ['codex', 'claude', 'dsh']) {
        it('returns the original ' + flavor + ' identity after hub restart', async () => {
            const { s, h, state, create, events, store } = lab(flavor)
            expect(h.describe(s)?.device).toBe('macbook-pro')
            await h.act(s.id, 'default', 'send')
            expect(events).toEqual(['prepare', 'release', 'check', 'open'])
            expect(h.holds(s.id)).toBe(true)
            h.stop()
            const next = create()
            expect(next.describe(s)?.phase).toBe('opened')
            await expect(next.act(s.id, 'default', 'return')).rejects.toThrow('Close')
            expect(events).not.toContain('resume')
            state.loaded = false
            await next.act(s.id, 'default', 'return')
            expect(next.holds(s.id)).toBe(false)
            expect(s.active).toBe(true)
            expect(store.sessions.getSession(s.id)?.metadata).toMatchObject({ name: 'Keep this title' })
        })
    }
    it('refuses external desktops, missing confirmations and a different namespace', async () => {
        const { h, s, events } = lab('dsh')
        await expect(h.act(s.id, 'other', 'send')).rejects.toThrow()
        s.metadata!.dshConfirmedNativeId = undefined
        await expect(h.act(s.id, 'default', 'send')).rejects.toThrow()
        const codex = lab()
        Object.assign(codex.s.metadata!, { codexRuntime: { kind: 'attached' } })
        await expect(codex.h.act(codex.s.id, 'default', 'send')).rejects.toThrow()
        expect(events).toEqual([])
        expect(codex.events).toEqual([])
    })
    it('blocks work and rechecks after preflight', async () => {
        const { h, s, state, events } = lab()
        for (const field of ['thinking', 'derivedToolWork', 'backgroundTaskCount', 'agentState']) {
            Object.assign(s, { [field]: field === 'agentState' ? { requests: { req: {} } } : 1 })
            await expect(h.act(s.id, 'default', 'send')).rejects.toThrow('Wait')
            Object.assign(s, { [field]: undefined })
        }
        state.job = true
        await expect(h.act(s.id, 'default', 'send')).rejects.toThrow('Wait')
        state.job = false
        state.duringPrepare = () => { s.thinking = true }
        await expect(h.act(s.id, 'default', 'send')).rejects.toThrow('busy')
        expect(events).toEqual(['prepare'])
        expect(h.holds(s.id)).toBe(false)
    })
    it('defers busy work and never releases a different worker', async () => {
        const { h, s, state, events } = lab()
        state.job = true
        await h.act(s.id, 'default', 'when-idle')
        h.tick()
        expect(events).toEqual([])
        s.metadata!.hostPid = 22
        state.job = false
        h.tick()
        expect(h.describe(s)?.phase).toBe('hapi')
        expect(events).toEqual([])
    })
    it('cancels a request, then executes once when idle', async () => {
        const { h, s, state, events } = lab()
        await h.act(s.id, 'default', 'when-idle')
        await h.act(s.id, 'default', 'cancel')
        h.tick()
        expect(events).toEqual([])
        state.job = true
        await h.act(s.id, 'default', 'when-idle')
        state.job = false
        h.tick(); h.tick()
        await Bun.sleep(15)
        expect(events.filter(v => v === 'release')).toHaveLength(1)
    })
    it('refuses concurrent sends and preserves HAPI on a confirmed refusal', async () => {
        const { h, s, state, events } = lab()
        state.refuse = true
        const first = h.act(s.id, 'default', 'send')
        await expect(h.act(s.id, 'default', 'send')).rejects.toThrow('already running')
        await expect(first).rejects.toThrow('refused')
        expect(events).toEqual(['prepare', 'release'])
        expect(h.holds(s.id)).toBe(false)
    })
    it('holds uncertain outcomes without auto-starting a second writer', async () => {
        const { h, s, state, events } = lab()
        state.timeout = true
        await expect(h.act(s.id, 'default', 'send')).rejects.toThrow('timeout')
        expect(h.describe(s)?.phase).toBe('review')
        expect(h.holds(s.id)).toBe(true)
        expect(events).toEqual(['prepare', 'release'])
    })
    it('keeps the checkpoint and supports retry if native launch fails', async () => {
        const { h, s, state } = lab()
        state.launchFails = true
        await h.act(s.id, 'default', 'send')
        expect(h.describe(s)).toMatchObject({ phase: 'released', reason: 'Launch failed' })
        state.launchFails = false
        await h.act(s.id, 'default', 'open')
        expect(h.describe(s)?.phase).toBe('opened')
    })
})
