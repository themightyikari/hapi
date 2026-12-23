import { execFile } from 'node:child_process'
import type { Stats } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { LocalTranscript, LocalTranscriptMessage } from '@hapi/protocol/localTranscript'
import { resolveExecutable } from '@/agent/agentLaunchCommand'
import { windowsSystemTool } from '@/utils/windowsSystemTools'
import type { CliLocalSessionSource, LocalSessionSourceListItem } from '../types'

const run = promisify(execFile)
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const limit = 16 * 1024 * 1024

export function decodeDsh(raw: string, id: string, file: string, modifiedAt: number, sizeBytes: number): LocalTranscript {
    const first = raw.indexOf('\n')
    const header = JSON.parse(raw.slice(0, first))
    if (!uuid.test(id) || header?.id !== id || typeof header.cwd !== 'string' || !isAbsolute(header.cwd)
        || header.cwd.includes('\0') || header.cwd.trim() !== header.cwd || header.cwd.length > 4096) {
        throw new Error('Unconfirmed DSH project or session')
    }
    let title = ''
    let lastUserMessage: string | undefined
    const messages: LocalTranscriptMessage[] = []
    let previous = -1
    let completed = false
    // Decode one record at a time. Tool results and model reasoning stay local.
    for (let start = first + 1; start < raw.length;) {
        const end = raw.indexOf('\n', start)
        const e = JSON.parse(raw.slice(start, end === -1 ? undefined : end))
        start = end === -1 ? raw.length : end + 1
        // DSH v4 closes a headless session with a bookkeeping record after turn/end.
        // It cannot complete a pending, interrupted or otherwise unknown turn.
        if (e.type === 'session/end-seed' && completed) continue
        completed = e.type === 'turn/end' && e.data?.reason?.kind === 'completed'
        const user = e.type === 'user/message' && e.data?.source?.kind === 'user'
        if (!user && e.type !== 'assistant/message') continue
        if (!Number.isSafeInteger(e.seq) || e.seq <= previous) throw new Error('Invalid DSH sequence')
        previous = e.seq
        const parts = (user ? e.data : e.data.message).content
        const text = parts.filter((p: { type: string }) => p.type === 'text')
            .map((p: { text: unknown }) => {
                if (typeof p.text !== 'string') throw new Error('Invalid DSH text')
                return p.text
            }).join('\n')
        if (!text.trim()) continue
        if (user) {
            title ||= text.trim().slice(0, 100)
            lastUserMessage = text.slice(0, 500)
        }
        if (messages.length >= 10000) throw new Error('DSH history too large')
        const key = 'dsh:' + id + ':' + e.seq
        messages.push({
            id: key, anchor: String(e.seq), createdAt: Number.isFinite(e.time) ? e.time : undefined,
            content: user ? { role: 'user', content: { type: 'text', text }, meta: { sentFrom: 'cli' } }
                : { role: 'agent', content: { type: 'codex', data: { type: 'message', message: text, id: key } }, meta: { sentFrom: 'cli' } }
        })
    }
    if (!completed) throw new Error('DSH turn unfinished')
    if (!title) throw new Error('No DSH user text')
    return { id, flavor: 'dsh', title, cwd: header.cwd, file, modifiedAt, sizeBytes,
        lastUserMessage, messages, messageCount: messages.length }
}

class MissingDependency extends Error {}

async function idle(file: string, lock?: string): Promise<boolean> {
    const options = { timeout: 4000, maxBuffer: 65536, windowsHide: true }
    if (process.platform === 'win32') {
        // FileShare.None rejects any existing writer. No path is interpolated into the script.
        const script = [
            "$ErrorActionPreference = 'Stop'",
            'foreach ($path in @($env:DSH_CHECK_FILE, $env:DSH_CHECK_LOCK)) {',
            '    if ($path) { [IO.File]::Open($path, "Open", "Read", "None").Dispose() }',
            '}',
            'Write-Output idle'
        ].join('\n')
        const { stdout } = await run(windowsSystemTool('powershell'), ['-NoProfile', '-NonInteractive', '-Command', script],
            { ...options, env: { ...process.env, DSH_CHECK_FILE: file, DSH_CHECK_LOCK: lock ?? '' } })
        return stdout.trim() === 'idle'
    }
    const lsof = process.platform === 'darwin' ? '/usr/sbin/lsof' : '/usr/bin/lsof'
    try {
        await run(lsof, ['-n', '-P', '-Fp', '--', file, ...(lock ? [lock] : [])], options)
        return false
    } catch (error) {
        const result = error as { code?: string | number, stdout?: string, stderr?: string }
        if (result.code === 'ENOENT') throw new MissingDependency('DSH history needs lsof on the runner')
        return result.code === 1 && result.stdout === '' && result.stderr === ''
    }
}

function unchanged(a?: Stats, b?: Stats): boolean {
    if (!a || !b) return a === b
    return a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino
        && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
}

async function lockInfo(path: string) {
    return lstat(path).catch(error => {
        if (error.code === 'ENOENT') return undefined
        throw error
    })
}

async function decompress(zstd: string, file: string, before: Stats) {
    // Never give the decompressor an unbounded or replaceable file path.
    const handle = await open(file, 'r')
    const input = Buffer.alloc(before.size)
    try {
        if (!unchanged(before, await handle.stat()) || (await handle.read(input)).bytesRead !== input.length) {
            throw new Error('DSH history changed')
        }
    } finally {
        await handle.close()
    }
    return new Promise<Buffer>((resolve, reject) => {
        const child = execFile(zstd, ['-qdc', '-M16MB'], {
            encoding: 'buffer', maxBuffer: limit, timeout: 10000, windowsHide: true
        }, (error, stdout) => error ? reject(error) : resolve(stdout))
        child.stdin!.on('error', reject).end(input)
    })
}

export const dshLocalSessionSource: CliLocalSessionSource = {
    flavor: 'dsh',
    list: ({ sessionIds }) => readDshRows(sessionIds, false)
}

// Only called by the verified DSH worker while it owns the session lock.
// Discovery and import always take the unlocked path, including on retries.
export async function ownedDshTranscript(id: string, cwd: string) {
    const rows = await readDshRows([id], true)
    const row = rows[0]
    if (rows.length !== 1 || !row || !('messages' in row) || row.id !== id ||
        !row.cwd || await realpath(cwd) !== await realpath(row.cwd)) {
        throw new Error('Cannot confirm a stable, completed DSH transcript for this project.')
    }
    return row.messages
}

async function readDshRows(sessionIds: string[] | null, owned: boolean) {
    if (process.env.HAPI_NATIVE_HANDOFF !== '1' || process.env.HAPI_DSH_SHARED_PROFILE !== '1') {
        throw new Error('DSH history needs a verified shared CLI and ACP profile')
    }
    if (sessionIds && (sessionIds.length !== 1 || !uuid.test(sessionIds[0]))) return []
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    if (!isAbsolute(home)) throw new Error('DSH_HOME must be absolute')
    const base = join(await realpath(home).catch(() => home), 'sessions')
    const root = await lstat(base).catch(error => {
        if (error.code !== 'ENOENT') throw new Error('Cannot read the DSH sessions directory')
    })
    if (!root) return []
    if (!root.isDirectory()) throw new Error('Invalid DSH sessions directory')
    const candidates = new Map<string, { file: string, lock: string, before: Stats }>()
    const seen = new Set<string>()
    for (const parent of await readdir(base, { withFileTypes: true })) {
        if (!parent.isDirectory()) continue
        const dir = join(base, parent.name)
        for (const entry of await readdir(dir, { withFileTypes: true })) {
            const id = entry.name
            if (!entry.isDirectory() || !uuid.test(id) || (sessionIds && !sessionIds.includes(id))) continue
            if (seen.has(id)) { candidates.delete(id); continue }
            seen.add(id)
            const folder = join(dir, id)
            const file = join(folder, 'session.v4.jsonl.zstd')
            const before = await lstat(file).catch(() => null)
            if (!before?.isFile() || before.size === 0 || before.size > limit) continue
            candidates.set(id, { file, lock: join(folder, 'session.lock'), before })
        }
    }
    if (!candidates.size) return []
    const zstd = resolveExecutable(process.platform === 'win32' ? 'zstd.exe' : 'zstd')
    if (!zstd || !isAbsolute(zstd)) throw new MissingDependency('DSH history needs zstd on the runner')
    const items: LocalSessionSourceListItem[] = []
    const newest = [...candidates].sort((a, b) => b[1].before.mtimeMs - a[1].before.mtimeMs)
    for (const [id, { file, lock, before }] of newest.slice(0, 200)) {
        try {
            const marker = await lockInfo(lock)
            if ((marker && !marker.isFile()) || await realpath(file) !== file) continue
            if (!owned && sessionIds && !await idle(file, marker && lock)) continue
            const data = await decompress(zstd, file, before)
            const raw = new TextDecoder('utf-8', { fatal: true }).decode(data)
            const { messages, ...summary } = decodeDsh(raw, id, file, before.mtimeMs, data.length)
            if (!owned && !await idle(file, marker && lock)) continue
            if (!unchanged(before, await lstat(file)) || !unchanged(marker, await lockInfo(lock))
                || await realpath(file) !== file) continue
            items.push(sessionIds ? { ...summary, messages } : summary)
        } catch (error) {
            if (error instanceof MissingDependency) throw error
            // Busy, incompatible or incomplete histories cannot be imported.
        }
    }
    return items
}
