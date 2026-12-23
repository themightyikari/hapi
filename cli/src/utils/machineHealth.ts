import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { statfs } from 'node:fs/promises'
import { availableParallelism, cpus, freemem, homedir, loadavg, platform, totalmem, uptime } from 'node:os'
import type { MachineHealth } from '@hapi/protocol/types'
import { MachineHealthSchema } from '@hapi/protocol/schemas'

type CpuTimesSnapshot = {
    idle: number
    total: number
}

let previousCores: CpuTimesSnapshot[] = []
let recentUsage: NonNullable<MachineHealth['recentUsage']> = []

function sumCpuTimes(cores: CpuTimesSnapshot[]): CpuTimesSnapshot {
    return cores.reduce((a, b) => ({ idle: a.idle + b.idle, total: a.total + b.total }), { idle: 0, total: 0 })
}

function computeCpuPercent(current: CpuTimesSnapshot, previous: CpuTimesSnapshot): number | undefined {
    const idleDelta = current.idle - previous.idle
    const totalDelta = current.total - previous.total
    if (totalDelta <= 0) {
        return undefined
    }

    const usage = 1 - idleDelta / totalDelta
    return Math.max(0, Math.min(100, Math.round(usage * 100)))
}

function parseMeminfoKbValue(meminfo: string, key: string): number | undefined {
    for (const line of meminfo.split('\n')) {
        if (!line.startsWith(`${key}:`)) {
            continue
        }
        const kb = Number(line.split(/\s+/)[1])
        return Number.isFinite(kb) ? kb * 1024 : undefined
    }
    return undefined
}

/** Linux pressure percent: (MemTotal - MemAvailable) / MemTotal. Testable without /proc. */
export function readLinuxMemoryUsedPercent(meminfo: string): number | undefined {
    const total = parseMeminfoKbValue(meminfo, 'MemTotal')
    if (!total || total <= 0) {
        return undefined
    }

    const available = parseMeminfoKbValue(meminfo, 'MemAvailable')
    if (available !== undefined) {
        return Math.max(0, Math.min(100, Math.round(((total - available) / total) * 100)))
    }

    // Pre-3.14 kernels: approximate available as free + reclaimable cache.
    const free = parseMeminfoKbValue(meminfo, 'MemFree')
    if (free === undefined) {
        return undefined
    }
    const buffers = parseMeminfoKbValue(meminfo, 'Buffers') ?? 0
    const cached = parseMeminfoKbValue(meminfo, 'Cached') ?? 0
    const approxAvailable = free + buffers + cached
    return Math.max(0, Math.min(100, Math.round(((total - approxAvailable) / total) * 100)))
}

function parseVmStatPagesValue(vmStat: string, label: string): number | undefined {
    for (const line of vmStat.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed.startsWith(`${label}:`)) {
            continue
        }
        const match = trimmed.match(/(\d+)\.?\s*$/)
        if (!match) {
            return undefined
        }
        const pages = Number(match[1])
        return Number.isFinite(pages) ? pages : undefined
    }
    return undefined
}

function parseVmStatPageSize(vmStat: string): number | undefined {
    const match = vmStat.match(/page size of (\d+) bytes/)
    if (!match) {
        return undefined
    }
    const size = Number(match[1])
    return Number.isFinite(size) && size > 0 ? size : undefined
}

/**
 * Darwin used-memory percent, matching Activity Monitor's "Memory Used" figure:
 * App Memory + Wired + Compressed. It sums the anonymous (non-file-backed) resident
 * pages, the wired-down pages, and the pages occupied by the compressor — the
 * genuinely-occupied memory. Free and reclaimable file cache (inactive/speculative
 * file-backed pages) are simply not part of that sum.
 *
 * os.freemem() (total - free) instead counts reclaimable file cache as used, which is why
 * the pre-fix path reported a stuck ~99% "High pressure" on macOS. Summing occupied pages
 * keeps parity with the Linux branch, whose total - MemAvailable likewise treats reclaimable
 * cache as available and anonymous/wired memory as used. The three fields were validated on a
 * real Mac mini against `top`'s wired/compressor byte figures.
 *
 * Any unparseable required field — including the page-size header — returns undefined so the
 * caller falls back to os.freemem() rather than reporting a wrong-but-plausible percent.
 */
export function readDarwinMemoryUsedPercent(vmStat: string, totalBytes: number): number | undefined {
    return readDarwinMemory(vmStat, totalBytes)?.memoryPercent
}

export function readDarwinMemory(vmStat: string, totalBytes: number) {
    if (!totalBytes || totalBytes <= 0) {
        return undefined
    }

    const pageSize = parseVmStatPageSize(vmStat)
    const anonymous = parseVmStatPagesValue(vmStat, 'Anonymous pages')
    const wired = parseVmStatPagesValue(vmStat, 'Pages wired down')
    const compressor = parseVmStatPagesValue(vmStat, 'Pages occupied by compressor')
    if (pageSize === undefined || anonymous === undefined || wired === undefined || compressor === undefined) {
        return undefined
    }

    const used = (anonymous + wired + compressor) * pageSize
    return {
        memoryAnonymousBytes: anonymous * pageSize,
        memoryWiredBytes: wired * pageSize,
        memoryCompressedBytes: compressor * pageSize,
        memoryUsedBytes: Math.min(totalBytes, used),
        memoryPercent: Math.max(0, Math.min(100, Math.round((used / totalBytes) * 100)))
    }
}

function computeMemory(total: number): Partial<MachineHealth> {
    if (total <= 0) return {}
    if (platform() === 'linux') {
        try {
            const meminfo = readFileSync('/proc/meminfo', 'utf8')
            const fromProc = readLinuxMemoryUsedPercent(meminfo)
            if (fromProc !== undefined) {
                const available = parseMeminfoKbValue(meminfo, 'MemAvailable')
                return { memoryPercent: fromProc, memoryUsedBytes: available === undefined
                    ? undefined : Math.max(0, total - available) }
            }
        } catch {
            // fall through to os.freemem()
        }
    }

    if (platform() === 'darwin') {
        try {
            const vmStat = execSync('vm_stat', { encoding: 'utf8', timeout: 1000 })
            const fromVmStat = readDarwinMemory(vmStat, total)
            if (fromVmStat !== undefined) {
                return fromVmStat
            }
        } catch {
            // fall through to os.freemem()
        }
    }

    const used = Math.max(0, total - freemem())
    return { memoryUsedBytes: used, memoryPercent: Math.min(100, Math.round((used / total) * 100)) }
}

function isUnixLikeLoadPlatform(): boolean {
    return platform() !== 'win32'
}

function computeUptimeSeconds(): number | undefined {
    const seconds = uptime()
    if (!Number.isFinite(seconds) || seconds < 0) {
        return undefined
    }
    return Math.floor(seconds)
}

type DiskUsage = { diskTotalBytes: number; diskUsedBytes: number; diskAvailableBytes: number }

/** `df`-style numbers from statfs block counts. Testable without a filesystem. */
export function diskUsageFromStatfs(stats: { bsize: number; blocks: number; bfree: number; bavail: number }): DiskUsage | undefined {
    const { bsize, blocks, bfree, bavail } = stats
    if (![bsize, blocks, bfree, bavail].every((value) => Number.isFinite(value) && value >= 0) || bsize <= 0 || blocks <= 0) {
        return undefined
    }
    return {
        diskTotalBytes: blocks * bsize,
        diskUsedBytes: Math.max(0, blocks - bfree) * bsize,
        diskAvailableBytes: Math.min(bavail, blocks) * bsize,
    }
}

/** A disk reading older than this is dropped rather than reported as current. */
const DISK_USAGE_MAX_AGE_MS = 10 * 60 * 1000

let latestDiskUsage: { value: DiskUsage; at: number } | null = null
let diskUsageRefresh: Promise<void> | null = null

/**
 * Re-read storage on the filesystem holding the runner user's home directory —
 * where workspaces normally land. Asynchronous with at most one lookup in
 * flight, so a hung (e.g. network) home mount never blocks the heartbeat.
 */
export function refreshDiskUsage(): Promise<void> {
    if (diskUsageRefresh) return diskUsageRefresh
    diskUsageRefresh = (async () => {
        try {
            const stats = await statfs(homedir())
            const value = diskUsageFromStatfs({
                bsize: Number(stats.bsize),
                blocks: Number(stats.blocks),
                bfree: Number(stats.bfree),
                bavail: Number(stats.bavail),
            })
            latestDiskUsage = value ? { value, at: Date.now() } : null
        } catch {
            latestDiskUsage = null
        } finally {
            diskUsageRefresh = null
        }
    })()
    return diskUsageRefresh
}

/** Latest completed reading (omitted until one exists); kicks off the next one. */
function computeDiskUsage(): DiskUsage | undefined {
    void refreshDiskUsage()
    if (!latestDiskUsage || Date.now() - latestDiskUsage.at > DISK_USAGE_MAX_AGE_MS) {
        return undefined
    }
    return latestDiskUsage.value
}

export function collectMachineHealth(now: number = Date.now()): MachineHealth {
    const cpuCount = availableParallelism()
    const memoryTotalBytes = totalmem()
    const memory = computeMemory(memoryTotalBytes)
    const uptimeSeconds = computeUptimeSeconds()
    const [load1m, load5m, load15m] = isUnixLikeLoadPlatform() ? loadavg() : []
    const disk = computeDiskUsage()

    const processors = cpus()
    const cores = processors.map(({ times: t }) => ({
        idle: t.idle, total: t.user + t.sys + t.nice + t.irq + t.idle
    }))
    const comparable = cores.length > 0 && previousCores.length === cores.length
    const cpuPercent = comparable ? computeCpuPercent(sumCpuTimes(cores), sumCpuTimes(previousCores)) : undefined
    const corePercent = comparable && cores.length <= 256
        ? cores.map((core, i) => computeCpuPercent(core, previousCores[i]) ?? null) : undefined
    previousCores = cores
    // Bound history to 15 minutes at the runner's existing 20-second heartbeat.
    recentUsage = recentUsage.filter(s => s.at >= now - 900_000 && s.at < now - 1000).slice(-45)
    recentUsage.push({ at: now, cpu: cpuPercent, ram: memory.memoryPercent })

    const health = {
        collectedAt: now,
        cpuCount,
        ...(load1m !== undefined ? { load1m, load5m, load15m } : {}),
        cpuModel: processors[0]?.model?.trim().slice(0, 128),
        architecture: process.arch,
        corePercent,
        recentUsage,
        ...(cpuPercent !== undefined ? { cpuPercent } : {}),
        ...(memoryTotalBytes > 0 ? { memoryTotalBytes } : {}),
        ...memory,
        ...(disk ? { diskCollectedAt: latestDiskUsage?.at } : {}),
        ...(uptimeSeconds !== undefined ? { uptimeSeconds } : {}),
        ...(disk ?? {})
    }

    const parsed = MachineHealthSchema.safeParse(health)
    if (!parsed.success) {
        return { collectedAt: now }
    }
    return parsed.data
}

/** Test helper */
export function resetMachineHealthSamplerForTests(): void {
    previousCores = []
    recentUsage = []
    latestDiskUsage = null
    diskUsageRefresh = null
}
