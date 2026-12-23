import { describe, expect, it, vi, afterEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexWriterOpen, deviceName, hasRemoteChild, hasResumeProcess, nativeProbe, WriterEvidence } from './nativeHandoff'
import { gapFile, finishGap, markGap, nativeGap } from '../codex/shared/nativeGap'
import { registerLocalHandoffHandler } from './localHandoff'

afterEach(() => { vi.unstubAllEnvs() })

describe('runner handoff checks', () => {
    it('keeps the DSH writer reserved between turns and matches the exact session', () => {
        const t = { pid: 10, flavor: 'dsh' as const, nativeId: 'test-uuid' }
        expect(hasResumeProcess('42 /bin/hapi dsh-terminal test-uuid /home', t)).toBe(true)
        expect(hasResumeProcess('42 dsh --profile acp --session-id test-uuid -', t)).toBe(true)
        expect(hasResumeProcess('42 dsh --session-id=test-uuid', t)).toBe(true)
        expect(hasResumeProcess('42 /bin/hapi dsh-terminal test-uuid-other', t)).toBe(false)
        expect(hasResumeProcess('42 dsh --session-id other test-uuid', t)).toBe(false)
    })
    it('ignores only the direct Claude SDK child and only during preparation', () => {
        const t = { pid: 10, flavor: 'claude' as const, nativeId: 'uuid' }
        const child = '20 10 /bin/claude --resume uuid --input-format stream-json --output-format stream-json'
        expect(hasResumeProcess(child, t, true)).toBe(false)
        expect(hasResumeProcess(child, t, false)).toBe(true)
        expect(hasResumeProcess(child + '\n21 11 claude --resume uuid', t, true)).toBe(true)
        expect(hasResumeProcess('20 10 claude --resume uuid', t, true)).toBe(true)
        expect(hasResumeProcess(child.replace('20 10', '20 42'), t, true)).toBe(true)
    })
    it('binds transient lock evidence to this release, runner and unchanged lock directory', () => {
        const ev = new WriterEvidence()
        const t = { pid: 1, flavor: 'codex' as const, machineId: 'mac', sessionId: 'h', directory: '/lab', nativeId: 'id' }
        expect(ev.check(t, 'profile', false, undefined)).toBe(false)
        expect(ev.check(t, 'profile', true, true)).toBe(true)
        expect(ev.check(t, 'profile', false, undefined)).toBe(true)
        expect(ev.check({ ...t, pid: 2 }, 'profile', false, undefined)).toBe(false)
        expect(ev.check({ ...t, nativeId: 'other' }, 'profile', false, undefined)).toBe(false)
        expect(ev.check(t, 'replaced', false, undefined)).toBe(false)
        expect(new WriterEvidence().check(t, 'profile', false, undefined)).toBe(false)
        expect(ev.check(t, 'profile', true, false)).toBe(false)
    })
    it('uses only this node’s Tailscale label', () => {
        expect(deviceName('macbook-pro.example.ts.net.')).toBe('macbook-pro')
        expect(deviceName('')).toBeUndefined()
        expect(deviceName('not a host')).toBeUndefined()
    })
    it('recognizes Desktop and Terminal resume arguments for this chat only', () => {
        const t = { pid: 10, flavor: 'claude' as const, nativeId: 'test-uuid' }
        const gui = '42 /Users/test/Library/Application Support/Claude/claude.app/Contents/MacOS/claude --resume=test-uuid'
        expect(hasResumeProcess(gui, t)).toBe(true)
        expect(hasResumeProcess('42 /bin/claude --resume test-uuid', t)).toBe(true)
        expect(hasResumeProcess('42 claude -r test-uuid', t)).toBe(true)
        expect(hasResumeProcess(gui + '-other', t)).toBe(false)
        expect(hasResumeProcess('10 claude --resume test-uuid', t)).toBe(false)
        expect(hasResumeProcess('42 claude --resume other test-uuid', t)).toBe(false)
    })
    it('does not infer an open writer from a missing lock file', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'codex-lock-'))
        try {
            await expect(codexWriterOpen(dir, '00000000-0000-0000-0000-000000000001')).resolves.toBeUndefined()
            await expect(codexWriterOpen(dir, '../other')).rejects.toThrow('Invalid thread')
        } finally { await rm(dir, { recursive: true, force: true }) }
    })
    it('detects nested SSH jobs while ignoring independent SSH streams', () => {
        const ps = '52 51 /usr/bin/ssh\n51 50 /bin/zsh\n90 1 /usr/bin/ssh'
        expect(hasRemoteChild(ps, 50)).toBe(true)
        expect(hasRemoteChild(ps, 70)).toBe(false)
    })
    it('rejects a foreign machine and invalid native ids before launch', async () => {
        const allowed = vi.fn(async () => true)
        const target = { flavor: 'codex', nativeId: 'native', machineId: 'wrong', pid: 42, directory: '/tmp', sessionId: 's' }
        for (const data of [target, { ...target, machineId: 'm', nativeId: '--other' }]) {
            expect((await nativeProbe({ action: 'open', target: data }, 'm', allowed)).state).toBe('blocked')
        }
        expect(allowed).not.toHaveBeenCalled()
    })
    it('refuses release of a busy local worker without calling cleanup', async () => {
        vi.stubEnv('HAPI_NATIVE_HANDOFF', '1')
        const cleanupAndExit = vi.fn(async () => {})
        const handlers = new Map<string, (params: unknown) => unknown>()
        registerLocalHandoffHandler({ registerHandler: (key, handler) => handlers.set(key, handler as (params: unknown) => unknown) },
            { setArchiveReason: vi.fn(), setSessionEndReason: vi.fn(), cleanupAndExit }, () => false)
        expect(await handlers.get('native-handoff-release')!({ flavor: 'claude', nativeId: 'native',
            machineId: 'machine', directory: '/lab', pid: process.pid, sessionId: 's' })).toEqual({ accepted: false })
        expect(cleanupAndExit).not.toHaveBeenCalled()
    })
    it('replays only the missing interval in chronological order and retains a failed checkpoint', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'handoff-gap-'))
        try {
            const file = gapFile(dir, 's', 'thread')
            await markGap(dir, 's', 'thread', 'original')
            await expect(nativeGap(file, async () => ({ data: [], nextCursor: 'repeat' }))).rejects.toThrow('changed')
            const turns = await nativeGap(file, async cursor => cursor
                ? { data: [{ id: 'original' }, { id: 'older' }] }
                : { data: [{ id: 'last' }, { id: 'added' }], nextCursor: 'earlier' })
            expect(turns).toEqual([{ id: 'original' }, { id: 'added' }, { id: 'last' }])
            await finishGap(file)
            expect(await nativeGap(file, vi.fn())).toBeUndefined()
        } finally { await rm(dir, { recursive: true, force: true }) }
    })
})
