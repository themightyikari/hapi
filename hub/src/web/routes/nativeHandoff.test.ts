import { expect, it } from 'bun:test'
import { Hono } from 'hono'
import { RpcRegistry } from '../../socket/rpcRegistry'
import { Store } from '../../store'
import { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createSessionsRoutes } from './sessions'

it('guards a real hub row across REST send, release and competing Reopen', async () => {
    const flag = process.env.HAPI_NATIVE_HANDOFF
    const store = new Store(':memory:')
    process.env.HAPI_NATIVE_HANDOFF = '1'
    const io = { of: () => ({ to: () => ({ emit() {} }) }) }
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
    try {
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
        app.route('/api', createSessionsRoutes(() => engine))
        engine.getOrCreateMachine('mac', { host: 'local', happyCliVersion: 'lab', platform: 'darwin',
            tailnetDevice: 'macbook-pro', nativeHandoff: true }, null, 'default')
        engine.handleMachineAlive({ machineId: 'mac', time: Date.now() })
        const s = engine.getOrCreateSession('native-test', { path: '/lab', host: 'local', flavor: 'codex',
            name: 'Disposable', machineId: 'mac', hostPid: 43, codexSessionId: 'native' }, null, 'default')
        engine.handleSessionAlive({ sid: s.id, time: Date.now() })
        const messages = store.messages
        messages.addMessage(s.id, { role: 'user', content: { type: 'text', text: 'Fixture' } }, 'pending')
        const post = (action: string) => app.request('/api/sessions/' + s.id + '/native-handoff', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action })
        })
        const get = async () => (await app.request('/api/native-handoffs')).json()
        expect(await get()).toMatchObject({ enabled: true, locations: [{ id: s.id, device: 'macbook-pro', phase: 'hapi' }] })
        expect((await post('unknown')).status).toBe(400)
        expect((await post('send')).status).toBe(409)
        messages.markMessagesInvoked(s.id, ['pending'], Date.now())
        // Stub only the device boundary. Use real routes, history, queue queries and session events.
        Object.assign((engine as unknown as { rpcGateway: object }).rpcGateway, {
            nativeProbe: async (_: string, p: { action: string }) => ({
                state: p.action === 'prepare' ? 'ready' : p.action === 'check' ? 'free' : 'opened'
            }),
            nativeRelease: async () => {
                engine.handleSessionEnd({ sid: s.id, time: Date.now() + 1, reason: 'handoff' })
                return { accepted: true }
            }
        })
        const sent = await post('send')
        expect(await sent.json()).toEqual({ ok: true })
        expect(await get()).toMatchObject({ locations: [{ phase: 'opened' }] })
        Object.assign((engine as unknown as { rpcGateway: object }).rpcGateway, {
            nativeProbe: async () => ({ state: 'opened' })
        })
        const held = await post('return')
        expect(held.status).toBe(409)
        expect(await held.json()).toMatchObject({ code: 'native_thread_loaded' })
        expect((await engine.reopenSession(s.id, 'default')).type).toBe('error')
        await expect(engine.sendMessage(s.id, { text: 'Blocked' })).rejects.toThrow('Bring this chat back')
        expect(messages.getAllMessages(s.id)).toHaveLength(1)
    } finally {
        engine.stop()
        store.close()
        if (flag === undefined) delete process.env.HAPI_NATIVE_HANDOFF
        else process.env.HAPI_NATIVE_HANDOFF = flag
    }
})
