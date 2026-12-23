import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { access, readdir, realpath, stat, statfs, lstat } from 'node:fs/promises'
import { constants, existsSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { NativeProbe, NativeStorageRequest, type NativeResult, type NativeTarget } from '@hapi/protocol'

// Inspect only the runner's own rollouts. Never accept a filename from the browser.
export async function inspectCodexStorage(raw: unknown, machineId: string, allowed: (directory: string) => Promise<boolean>) {
    const request = NativeStorageRequest.parse(raw)
    if (request.machineId !== machineId || !await allowed(request.directory) || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(request.nativeId)) {
        throw new Error('Invalid Codex source')
    }
    const home = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')
    const matches: string[] = []
    async function visit(dir: string, depth: number) {
        if (depth > 5) return
        const entries = await readdir(dir, { withFileTypes: true }).catch(e => {
            if (e.code === 'ENOENT') return []
            throw e
        })
        for (const entry of entries) {
            const path = join(dir, entry.name)
            if (entry.isDirectory()) await visit(path, depth + 1)
            else if (entry.isFile() && entry.name.endsWith(request.nativeId + '.jsonl')) matches.push(path)
        }
    }
    for (const folder of ['sessions', 'archived_sessions']) await visit(join(home, folder), 0)
    if (matches.length !== 1) throw new Error('Cannot identify a unique Codex rollout')
    const file = await lstat(matches[0])
    if (!file.isFile()) throw new Error('Invalid Codex rollout')
    const disk = await statfs(matches[0]).catch(() => undefined)
    return { sourceBytes: file.size, availableBytes: disk && disk.bavail * disk.bsize }
}

const run = promisify(execFile)
const applications = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'

export function deviceName(dns?: string) {
    const label = dns?.trim().split('.')[0]
    return label && /^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$/.test(label) ? label : undefined
}

export function tailnetDevice() {
    const explicit = deviceName(process.env.HAPI_TAILSCALE_DEVICE)
    if (explicit) return explicit
    try {
        const exe = process.platform === 'darwin' && existsSync(applications) ? applications : 'tailscale'
        const data = execFileSync(exe, ['status', '--json', '--peers=false'],
            { timeout: 1800, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
        return deviceName(JSON.parse(data).Self?.DNSName)
    } catch { return undefined }
}

const blocked = (reason: string): NativeResult => ({ state: 'blocked', reason })

// Only the local runner can select an executable. No shell command or app path is accepted over RPC.
async function terminalBinary(flavor: 'claude' | 'dsh') {
    const paths = [join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin']
    for (const dir of paths) {
        const path = join(dir, flavor)
        if (await access(path, constants.X_OK).then(() => true, () => false)) return path
    }
    throw new Error('Missing native CLI')
}

async function claudeTranscript(id: string) {
    const base = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')
    for (const entry of await readdir(base, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const file = await stat(join(base, entry.name, id + '.jsonl')).catch(() => null)
        if (file?.isFile() && file.size) return true
    }
    return false
}

// Desktop can use its bundled stdio server while a separate daemon answers RPCs.
// The persistent lock file alone means nothing. Look for an open writer descriptor.
export async function codexWriterOpen(home: string, id: string): Promise<boolean | undefined> {
    if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw new Error('Invalid thread')
    const file = join(home, 'thread-writer-locks', id + '.lock')
    const info = await stat(file).catch(e => {
        if (e.code !== 'ENOENT') throw e
        return null
    })
    if (!info) return undefined
    if (!info.isFile() || info.uid !== process.getuid?.() || await realpath(file) !== file) throw new Error('Invalid writer file')
    try {
        const { stdout } = await run('/usr/sbin/lsof', ['-n', '-P', '-Fp', file], { timeout: 3000 })
        if (!/^p\d+$/m.test(stdout)) throw new Error('Unconfirmed writer status')
        return true
    } catch (e) {
        const result = e as { code?: number; stdout?: string; stderr?: string }
        if (result.code !== 1 || result.stdout !== '' || result.stderr !== '') throw e
        const after = await stat(file)
        if (after.ino !== info.ino || after.dev !== info.dev) throw new Error('Changed writer file')
        return false
    }
}

// Newer Codex builds unlink a thread lock when the last writer exits.
// Accept an absent file only for a handoff where this runner observed the
// lock in use before release, in the same profile and lock directory.
export class WriterEvidence {
    private readonly observed = new Map<string, string>()
    check(t: NativeTarget, profile: string, preparing: boolean, writer: boolean | undefined) {
        const key = JSON.stringify([profile, t.machineId, t.pid, t.nativeId, t.directory])
        if (preparing) {
            this.observed.delete(t.sessionId)
            if (writer === true) this.observed.set(t.sessionId, key)
        }
        return this.observed.get(t.sessionId) === key
    }
}
const evidence = new WriterEvidence()

async function lockProfile(home: string) {
    const dir = join(home, 'thread-writer-locks')
    const info = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
    })
    if (!info) return undefined
    if (!info.isDirectory() || info.uid !== process.getuid?.() || await realpath(dir) !== dir) {
        throw new Error('Unexpected lock directory')
    }
    return JSON.stringify([home, info.dev, info.ino, info.birthtimeMs])
}

async function desktopLoaded(t: NativeTarget, preparing: boolean) {
    const { codexHome } = await import('@/codex/shared/registry')
    const { validateAttachedEndpoint, loadedThreadIds } = await import('@/codex/shared/attached')
    const { CodexAppServerClient } = await import('@/codex/codexAppServerClient')
    const home = await realpath(codexHome())
    // Before release the HAPI worker itself can hold the writer lock.
    const writer = await codexWriterOpen(home, t.nativeId)
    if (!preparing && writer) return true
    const socketPath = join(home, 'app-server-control', 'app-server-control.sock')
    const endpoint = existsSync(socketPath) ? await validateAttachedEndpoint('unix://' + socketPath) : undefined
    const profile = await lockProfile(home)
    const witnessed = profile !== undefined && evidence.check(t, profile, preparing, writer)
    if (!endpoint && writer === undefined && !witnessed) throw new Error('No ownership evidence')
    const client = new CodexAppServerClient({ endpoint, cwd: t.directory })
    try {
        client.setServerRequestHandler(() => {})
        await client.connect()
        const info = await client.initialize({ clientInfo: { name: 'hapi_handoff', version: '1' },
            capabilities: { experimentalApi: true } })
        if (!info.codexHome || await realpath(String(info.codexHome)) !== home) throw new Error('Unexpected home')
        for await (const id of loadedThreadIds(client)) if (id === t.nativeId) return true
        const read = await client.request<{ thread: { id: string; cwd: string } }>('thread/read',
            { threadId: t.nativeId, includeTurns: false })
        if (read.thread.id !== t.nativeId || await realpath(read.thread.cwd) !== await realpath(t.directory)) {
            throw new Error('Unknown thread')
        }
        if (preparing) return false
        const finalWriter = await codexWriterOpen(home, t.nativeId)
        if (finalWriter === undefined && (writer !== undefined || (!endpoint && !witnessed))) throw new Error('Writer file disappeared')
        if (!endpoint && profile !== await lockProfile(home)) throw new Error('Lock directory changed')
        return finalWriter === true
    } finally { await client.disconnect() }
}

export function hasRemoteChild(rows: string, parent: number) {
    const children = new Set([parent])
    const processes = rows.trim().split('\n').map(line => line.trim().split(/\s+/, 3))
    for (let size = -1; size !== children.size;) {
        size = children.size
        for (const [pid, ppid, name] of processes) {
            if (!children.has(Number(ppid))) continue
            if (/(^|\/)(ssh|scp|sftp|rsync|mosh|python[0-9.]*|torchrun|mpirun|srun)$/.test(name)) return true
            children.add(Number(pid))
        }
    }
    return false
}

export function hasResumeProcess(stdout: string, t: Pick<NativeTarget, 'pid' | 'nativeId' | 'flavor'>, preparing = false) {
    return stdout.split('\n').some(line => {
        const parts = line.trim().split(/\s+/)
        if (t.flavor === 'dsh' && Number(parts[0]) !== t.pid && parts.some((p, i) =>
            ((p === 'dsh-terminal' || p === '--session-id') && parts[i + 1] === t.nativeId)
            || p === '--session-id=' + t.nativeId)) return true
        const resume = parts.some((p, i) => (p === '--resume' && parts[i + 1] === t.nativeId)
            || p === '--resume=' + t.nativeId || (p === '-r' && parts[i + 1] === t.nativeId))
        // The Claude SDK starts its own direct child with --resume. Only that
        // streaming child is expected, and only while HAPI is still the owner.
        const sdk = preparing && t.flavor === 'claude' && Number(parts[1]) === t.pid
            && parts.some((p, i) => p === '--input-format' && parts[i + 1] === 'stream-json')
            && parts.some((p, i) => p === '--output-format' && parts[i + 1] === 'stream-json')
        return !sdk && Number(parts[0]) !== t.pid && resume
            && parts.some(p => p === t.flavor || p.endsWith('/' + t.flavor))
    })
}

async function terminalLoaded(t: NativeTarget, preparing: boolean) {
    const { stdout } = await run('/bin/ps', ['-axww', '-o', 'pid=,ppid=,command='], { maxBuffer: 8_000_000 })
    return hasResumeProcess(stdout, t, preparing)
}

async function openApp(t: NativeTarget) {
    if (t.flavor === 'codex') {
        await run('/usr/bin/open', ['codex://threads/' + encodeURIComponent(t.nativeId)], { timeout: 4000 })
        return
    }
    const binary = await terminalBinary(t.flavor)
    let args = [binary, '--resume', t.nativeId]
    if (t.flavor === 'dsh') {
        const { terminalProfile } = await import('../dsh/terminal')
        const { home, runtime } = await terminalProfile()
        args = [process.execPath, 'dsh-terminal', t.nativeId, home, runtime, binary]
    }
    // Pass data as argv, never interpolate it into AppleScript. Use the exact original cwd.
    const script = `on run argv
        set cmd to "cd -- " & quoted form of (item 1 of argv) & " && exec"
        repeat with i from 2 to count of argv
            set cmd to cmd & " " & quoted form of (item i of argv)
        end repeat
        tell application "Terminal"
            do script cmd
            activate
        end tell
    end run`
    await run('/usr/bin/osascript', ['-e', script, '--', t.directory, ...args], { timeout: 5000 })
}

export async function nativeProbe(raw: unknown, machineId: string, allowed: (directory: string) => Promise<boolean>): Promise<NativeResult> {
    const parsed = NativeProbe.safeParse(raw)
    if (!parsed.success || parsed.data.target.machineId !== machineId || process.env.HAPI_NATIVE_HANDOFF !== '1'
        || !['darwin', 'win32', 'linux'].includes(process.platform)) return blocked('This runner does not support native handoff.')
    const { target: t, action } = parsed.data
    try {
        if (!await allowed(t.directory) || !isAbsolute(t.directory) || /[\x00-\x1f]/.test(t.directory)
            || !(await stat(t.directory)).isDirectory()) return blocked('Project folder unavailable or outside runner roots.')
        if (t.flavor !== 'dsh' && !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(t.nativeId)) {
            return blocked('Unrecognized native thread ID.')
        }
        if (t.flavor === 'dsh' && process.env.HAPI_DSH_SHARED_PROFILE !== '1') {
            return blocked('Verify a shared persistent DSH CLI and ACP profile on the device first.')
        }
        if (t.flavor === 'dsh' && action !== 'check') {
            const { terminalProfile } = await import('../dsh/terminal')
            try { await terminalProfile() }
            catch { return blocked('DSH needs the ACP profile and headless runtime. Check HAPI_DSH_RUNTIME on this device.') }
        }
        if (process.platform !== 'darwin') {
            const { getAgentAvailability } = await import('./agentAvailability')
            if (!getAgentAvailability(t.flavor).available) return blocked('The native app is unavailable to the runner.')
            if (t.flavor === 'codex') {
                await inspectCodexStorage({ action: 'storage', machineId, directory: t.directory, nativeId: t.nativeId }, machineId, allowed)
            }
            if (t.flavor === 'claude' && !await claudeTranscript(t.nativeId)) return blocked('No saved Claude transcript.')
            if (t.flavor === 'dsh' && action !== 'prepare') {
                const { dshLocalSessionSource } = await import('@/modules/common/localSessions/sources/dsh')
                const rows = await dshLocalSessionSource.list({ cwd: t.directory, sessionIds: [t.nativeId] })
                if (rows.length !== 1 || !rows[0].cwd || await realpath(rows[0].cwd) !== await realpath(t.directory)) {
                    return blocked('The DSH transcript is open, incomplete or unavailable.')
                }
            }
            const { guidedIssue } = await import('./guidedHandoff')
            const issue = await guidedIssue(t, action === 'prepare')
            if (issue) return blocked(issue)
            return { state: action === 'prepare' ? 'ready' : action === 'check' ? 'free' : 'guided' }
        }
        if (t.flavor !== 'codex') await terminalBinary(t.flavor)
        if (t.flavor === 'claude' && !await claudeTranscript(t.nativeId)) return blocked('No saved Claude transcript.')
        if (action === 'prepare') {
            const { stdout } = await run('/bin/ps', ['-axo', 'pid=,ppid=,comm='])
            if (hasRemoteChild(stdout, t.pid)) return blocked('Dependent SSH or compute process detected.')
        } else {
            for (let attempt = 0; attempt < 30; attempt++) {
                try { process.kill(t.pid, 0) }
                catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') break; throw e }
                if (attempt === 29) return blocked('The old HAPI worker has not exited. Check again.')
                await delay(100)
            }
        }
        const loaded = () => t.flavor === 'codex' ? desktopLoaded(t, action === 'prepare') : terminalLoaded(t, action === 'prepare')
        if (await loaded()) return action === 'prepare' ? blocked('The native chat is already open.') : { state: 'opened' }
        if (action === 'prepare') return { state: 'ready' }
        if (action === 'check') return { state: 'free' }
        await openApp(t)
        for (let tries = 0; tries < 5; tries++) {
            await delay(600)
            if (await loaded()) return { state: 'opened' }
        }
        return { state: 'pending', reason: 'Launch requested. Check the original thread on the device before continuing.' }
    } catch {
        if (process.platform !== 'darwin') return blocked('Cannot verify the project, transcript or native processes on the original device.')
        return blocked(t.flavor === 'codex' ? 'Cannot confirm the thread with the local Codex desktop daemon.'
            : 'Check the native CLI, project folder and Terminal permissions on the device.')
    }
}
