import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, open, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalTranscriptSchema } from '@hapi/protocol/localTranscript'
import { resolveExecutable } from '@/agent/agentLaunchCommand'
import { decodeDsh, dshLocalSessionSource } from './dsh'

const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const cwd = join(tmpdir(), 'dsh-workspace')
const header = { id, cwd }
const user = { type: 'user/message', seq: 1, time: 100, data: {
    source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }, { type: 'image', data: 'private' }]
} }
const agent = { type: 'assistant/message', seq: 4, time: 120, data: {
    message: { content: [{ type: 'reasoning', text: 'private' }, { type: 'text', text: 'world' }] }
} }
const done = { type: 'turn/end', data: { reason: { kind: 'completed' } } }
const rows = [header, { type: 'turn/start' }, user, { type: 'tool/result', data: 'private' }, agent, done]
const lines = (records: unknown[]) => records.map(record => JSON.stringify(record)).join('\n') + '\n'
const decode = (records: unknown[]) => decodeDsh(lines(records), id, 'synthetic', 123, 456)
const fetchTranscript = () => dshLocalSessionSource.list({ cwd: null, sessionIds: [id] })

describe('DSH v4 history', () => {
    afterEach(() => vi.unstubAllEnvs())

    it('accepts native end-seed after a completed turn only', () => {
        const footer = { type: 'session/end-seed', seq: 6, data: {} }
        expect(decode([...rows, footer]).messages).toEqual(decode(rows).messages)
        for (const last of [{ type: 'turn/start' }, { type: 'turn/end', data: { reason: { kind: 'cancelled' } } },
            { type: 'unknown' }]) {
            expect(() => decode([...rows, last, footer])).toThrow('unfinished')
        }
    })

    it('retains stable HAPI ids, timestamps and visible text only', () => {
        const result = LocalTranscriptSchema.parse(decode(rows))
        expect(result).toMatchObject({ id, cwd, flavor: 'dsh', title: 'hello', lastUserMessage: 'hello', messageCount: 2 })
        expect(result.messages.map(m => [m.id, m.createdAt])).toEqual([
            ['dsh:' + id + ':1', 100], ['dsh:' + id + ':4', 120]
        ])
        expect(JSON.stringify(result)).toContain('world')
        expect(JSON.stringify(result)).not.toContain('private')
    })

    it('rejects ambiguous, corrupted or unfinished history including new events after a completed turn', () => {
        for (const records of [
            [{ ...header, id: 'another' }, user, done],
            [{ id, cwd: 'relative' }, user, done],
            [header, user, user, done],
            [header, agent, user, done],
            [header, user, { type: 'turn/end', data: { reason: { kind: 'cancelled' } } }],
            [...rows, { type: 'turn/start' }],
            [...rows, { ...user, seq: 7 }]
        ]) expect(() => decode(records)).toThrow()
    })

    it('requires both explicit profile gates before reading the store', async () => {
        vi.stubEnv('DSH_HOME', 'relative')
        for (const [handoff, profile] of [['1', '0'], ['0', '1']]) {
            vi.stubEnv('HAPI_NATIVE_HANDOFF', handoff)
            vi.stubEnv('HAPI_DSH_SHARED_PROFILE', profile)
            await expect(fetchTranscript()).rejects.toThrow('verified shared')
        }
    })
})

const zstd = resolveExecutable(process.platform === 'win32' ? 'zstd.exe' : 'zstd')
describe.runIf(!!zstd && (process.platform === 'win32' ||
    !!resolveExecutable(process.platform === 'darwin' ? '/usr/sbin/lsof' : '/usr/bin/lsof')))('DSH compressed store', () => {
    let home: string
    let folder: string
    let file: string
    const compress = (input: string) => execFileSync(zstd!, ['-qc'], { input, windowsHide: true })
    beforeEach(async () => {
        home = await mkdtemp(join(tmpdir(), 'hapi dsh-'))
        folder = join(home, 'sessions', 'project', id)
        await mkdir(folder, { recursive: true })
        vi.stubEnv('DSH_HOME', home)
        vi.stubEnv('HAPI_NATIVE_HANDOFF', '1')
        vi.stubEnv('HAPI_DSH_SHARED_PROFILE', '1')
        file = join(folder, 'session.v4.jsonl.zstd')
        await writeFile(file, Buffer.concat([compress(lines(rows.slice(0, 3))), compress(lines(rows.slice(3)))]))
    })
    afterEach(async () => {
        vi.unstubAllEnvs()
        await rm(home, { recursive: true, force: true })
    })

    it('lists summaries, reads only the requested id and rejects duplicated project ids', async () => {
        const list = await dshLocalSessionSource.list({ cwd: null, sessionIds: null })
        expect(list).toHaveLength(1)
        expect(list[0]).not.toHaveProperty('messages')
        expect(await fetchTranscript()).toMatchObject([{ id, messages: [{ anchor: '1' }, { anchor: '4' }] }])
        expect(await dshLocalSessionSource.list({ cwd: null, sessionIds: [id, id] })).toEqual([])
        await mkdir(join(home, 'sessions', 'other-project', id), { recursive: true })
        expect(await fetchTranscript()).toEqual([])
    }, 20000)

    it('blocks open locks or transcripts, accepts a released stable lock, and rejects concurrent edits', async () => {
        const lock = join(folder, 'session.lock')
        await writeFile(lock, '')
        for (const path of [lock, file]) {
            const handle = await open(path, 'r+')
            try {
                expect(await fetchTranscript()).toEqual([])
            } finally {
                await handle.close()
            }
        }
        expect(await fetchTranscript()).toHaveLength(1)
        const decode = TextDecoder.prototype.decode
        const spy = vi.spyOn(TextDecoder.prototype, 'decode').mockImplementation(function (this: TextDecoder, input, options) {
            const text = decode.call(this, input, options)
            if (text.startsWith(JSON.stringify(header))) writeFileSync(lock, 'changed')
            return text
        })
        try {
            expect(await fetchTranscript()).toEqual([])
        } finally {
            spy.mockRestore()
        }
    }, 25000)

    it('rejects corrupt tails and enforces both input and decoded limits', async () => {
        const frame = compress(lines(rows))
        await writeFile(file, Buffer.concat([frame, frame.subarray(0, 4)]))
        expect(await fetchTranscript()).toEqual([])
        await writeFile(file, compress(lines([header, user, { type: 'tool/result', data: 'x'.repeat(16 * 1024 * 1024) }, done])))
        expect(await fetchTranscript()).toEqual([])
        await truncate(file, 16 * 1024 * 1024 + 1)
        expect(await fetchTranscript()).toEqual([])
    }, 20000)
})
