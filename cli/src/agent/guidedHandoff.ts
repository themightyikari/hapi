import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { NativeTarget } from '@hapi/protocol'
import { windowsSystemTool } from '@/utils/windowsSystemTools'

const run = promisify(execFile)
type Row = { pid: number; parent: number; name: string; matches: boolean }

// Reduce to process identities and a match bit. Never send command lines to the hub.
async function snapshot(id: string): Promise<Row[]> {
    const opts = { timeout: 5000, maxBuffer: 8_000_000, windowsHide: true }
    if (process.platform === 'win32') {
        const script = [
            '$ErrorActionPreference="Stop"',
            '$rows = Get-CimInstance Win32_Process | ForEach-Object {',
            ' [pscustomobject]@{pid=[int]$_.ProcessId;parent=[int]$_.ParentProcessId;name=$_.Name;matches=([string]$_.CommandLine).Contains($env:HAPI_CHECK_THREAD)}',
            '}',
            'ConvertTo-Json -InputObject @($rows) -Compress'
        ].join('\n')
        const { stdout } = await run(windowsSystemTool('powershell'), ['-NoProfile','-NonInteractive','-Command',script],
            { ...opts, env: { ...process.env, HAPI_CHECK_THREAD: id } })
        return JSON.parse(stdout)
    }
    const { stdout } = await run('/bin/ps', ['-axww', '-o', 'pid=,ppid=,comm=,args='], opts)
    return stdout.trim().split('\n').map(line => {
        const [pid, parent, name] = line.trim().split(/\s+/, 3)
        return { pid: Number(pid), parent: Number(parent), name, matches: line.includes(id) }
    })
}

export function ownershipIssue(rows: Row[], t: NativeTarget, preparing: boolean) {
    if (!rows.length || rows.some(r => !Number.isInteger(r.pid) || !Number.isInteger(r.parent) || !r.name)) {
        return 'Cannot establish device ownership.'
    }
    if (rows.some(r => r.pid === t.pid) !== preparing) return 'HAPI worker identity changed. Check ownership again.'
    const owned = new Set<number>(preparing ? [t.pid] : [])
    for (let n = -1; n !== owned.size;) {
        n = owned.size
        for (const row of rows) if (owned.has(row.parent)) owned.add(row.pid)
    }
    for (const r of rows) {
        const name = r.name.toLowerCase().replace(/\.exe$/, '')
        if (owned.has(r.pid)) {
            if (/^(?:ssh|sftp|scp|rsync|mosh|python[\d.]*|torchrun|mpirun|srun)$/.test(name)) {
                return 'Dependent SSH or compute process detected.'
            }
        } else if (r.matches || name === t.flavor || (t.flavor === 'dsh' && name.includes('deepseek'))) {
            return 'Another client may own the thread. Finish work and close the native client before continuing.'
        }
    }
    return undefined
}

export async function guidedIssue(target: NativeTarget, preparing: boolean) {
    return ownershipIssue(await snapshot(target.nativeId), target, preparing)
}
