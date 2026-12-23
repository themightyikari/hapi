import { expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import type { WebAppEnv } from '../middleware/auth'
import type { SyncEngine } from '../../sync/syncEngine'
import { registerDeepSeekReplies } from './deepSeekReplies'

it('isolates limits per thread, validates choices and requires namespace access', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hapi-limits-'))
    try {
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', 'alpha'); await next() })
        const sync = {
            resolveSessionAccess: (id: string, ns: string) => id === 'hidden' || ns !== 'alpha'
                ? { ok: false, reason: 'access-denied' }
                : { ok: true, sessionId: id, session: {
                    metadata: { codexSessionId: id, flavor: 'codex' }, model: 'DeepSeek-V4.1-Flash-1214'
                } }
        } as unknown as SyncEngine
        registerDeepSeekReplies(app, () => sync, () => root)
        const path = (id: string) => '/sessions/' + id + '/deepseek-reply'
        const a = path(crypto.randomUUID())
        const b = path(crypto.randomUUID())
        const save = (tokens: number) => app.request(a, { method: 'PUT', body: JSON.stringify({ tokens }) })
        expect((await app.request(path('hidden'))).status).toBe(403)
        expect((await app.request(path('invalid'))).status).toBe(409)
        expect((await save(12345)).status).toBe(400)
        for (const n of [8192, 16384, 32768, 65536, 131072]) {
            expect((await save(n)).status).toBe(200)
            expect(await (await app.request(a)).json()).toEqual({ tokens: n, progress: null })
        }
        const idle = { tokens: 32768, progress: null }
        expect(await (await app.request(b)).json()).toEqual(idle)
        const file = join(root, 'deepseek1214', 'lanes.json')
        const lanes = { active: 2, limit: 3, queued: 1, connections: 2, waiting: 0, warming: false }
        await writeFile(file, JSON.stringify({ ...lanes, updated: Date.now(), private: 'do not return' }))
        expect(await (await app.request(b)).json()).toEqual({ ...idle, lanes })
        for (const data of ['{', JSON.stringify({ ...lanes, updated: Date.now() - 30000 }),
            JSON.stringify({ ...lanes, active: -1, updated: Date.now() })]) {
            await writeFile(file, data)
            expect(await (await app.request(b)).json()).toEqual(idle)
        }
    } finally {
        await rm(root, { recursive: true, force: true })
    }
})
