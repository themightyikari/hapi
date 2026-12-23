import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { deepSeekReplyLimits, type DeepSeekReplySettings } from '@hapi/protocol/apiTypes'
import type { Hono } from 'hono'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { requireSessionFromParam, requireSyncEngine } from './guards'

const limit = z.union([z.literal(8192), z.literal(16384), z.literal(32768), z.literal(65536), z.literal(131072)])
const settings = z.object({ tokens: limit }).strict()
const progress = z.object({
    phase: z.enum(['waiting', 'generating']), started: z.number(), updated: z.number(), tokens: limit
})

const count = z.number().int().nonnegative()
const lanes = z.object({
    updated: count, active: count.max(3), limit: count.min(1).max(3), queued: count,
    connections: count, waiting: count, warming: z.boolean()
})

async function readOptional(path: string) {
    try {
        return JSON.parse(await readFile(path, 'utf8')) as unknown
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
    }
}

export function registerDeepSeekReplies(app: Hono<WebAppEnv>, engine: () => SyncEngine | null, home: () => string) {
    app.on(['GET', 'PUT'], '/sessions/:id/deepseek-reply', async c => {
        const sync = requireSyncEngine(c, engine)
        if (sync instanceof Response) return sync
        const access = requireSessionFromParam(c, sync)
        if (access instanceof Response) return access
        const { metadata, model } = access.session
        const id = metadata?.codexSessionId
        if (metadata?.flavor !== 'codex' || model !== 'DeepSeek-V4.1-Flash-1214'
            || !id || !z.string().uuid().safeParse(id).success) {
            return c.json({ error: 'Requires a DeepSeek Codex chat' }, 409)
        }
        const root = join(home(), 'deepseek1214')
        const folder = join(root, 'replies')
        const file = join(folder, id + '.json')
        c.header('Cache-Control', 'no-store')
        try {
            let tokens: DeepSeekReplySettings['tokens']
            if (c.req.method === 'PUT') {
                const body = settings.safeParse(await c.req.json().catch(() => null))
                if (!body.success) return c.json({ error: 'Invalid reply limit', choices: deepSeekReplyLimits }, 400)
                await mkdir(folder, { recursive: true, mode: 0o700 })
                const temp = file + '.' + crypto.randomUUID()
                await writeFile(temp, JSON.stringify(body.data), { mode: 0o600, flag: 'wx' })
                await rename(temp, file)
                tokens = body.data.tokens
            } else {
                const stored = await readOptional(file)
                tokens = stored === undefined ? 32768 : settings.parse(stored).tokens
            }
            const status = progress.safeParse(await readOptional(join(root, 'progress', id + '.json')))
            const now = Date.now()
            const active = status.success && now - status.data.updated < 20_000 ? {
                phase: status.data.phase, tokens: status.data.tokens,
                elapsed: Math.max(0, Math.floor((now - status.data.started) / 1000))
            } : null
            const sample = lanes.safeParse(await readOptional(join(root, 'lanes.json')).catch(() => undefined))
            const meter = sample.success && Math.abs(Date.now() - sample.data.updated) < 20_000
                ? sample.data : undefined
            return c.json({
                tokens, progress: active,
                lanes: meter && {
                    active: meter.active, limit: meter.limit, queued: meter.queued,
                    connections: meter.connections, waiting: meter.waiting, warming: meter.warming
                }
            } satisfies DeepSeekReplySettings)
        } catch {
            return c.json({ error: 'Could not load or save this chat’s reply limit.' }, 500)
        }
    })
}
