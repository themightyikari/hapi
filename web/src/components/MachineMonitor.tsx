import * as Dialog from '@radix-ui/react-dialog'
import { useEffect, useState } from 'react'
import { formatMachineHealthInline } from '@/lib/machineHealth'
import { useTranslation } from '@/lib/use-translation'
import type { Machine, MachineHealth } from '@/types/api'
import type { MachineFilterItem } from './MachineFilterBar'
import './machineMonitor.css'

function size(n: number) {
    const order = Math.min(5, Math.floor(Math.log2(Math.max(n, 1)) / 10))
    return (n / 1024 ** order).toLocaleString(undefined, { maximumFractionDigits: order >= 4 ? 2 : 1 })
        + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'][order]
}

const time = (at: number) => new Date(at).toLocaleTimeString()

function Activity({ health }: { health: MachineHealth }) {
    const { t } = useTranslation()
    const [minutes, setMinutes] = useState(5)
    const duration = minutes * 60_000
    const start = health.collectedAt - duration
    const points = health.recentUsage?.filter(s => s.at >= start && s.at <= health.collectedAt) ?? []
    if (!points.length) return null
    const series = (['cpu', 'ram'] as const).map(key => {
        const samples = points.flatMap(p => p[key] === undefined ? [] : [{ at: p.at, value: p[key] }])
        const path = samples.map(({ at, value }, i) => {
            const command = i && at - samples[i - 1].at < 50_000 ? 'L' : 'M'
            return command + (at - start) * 480 / duration + ' ' + (100 - value)
        }).join(' ')
        const avg = samples.length ? Math.round(samples.reduce((sum, s) => sum + s.value, 0) / samples.length) + '%' : '—'
        const peak = samples.length ? Math.max(...samples.map(s => s.value)) + '%' : '—'
        return { key, samples, avg, peak, path }
    })
    return <section>
        <div className="mon-line"><h3>{t('monitor.activity')}</h3>
            <div className="mon-tabs">{[5, 15].map(m => <button key={m} type="button" aria-pressed={minutes === m}
                onClick={() => setMinutes(m)}>{m} min</button>)}</div>
        </div>
        <div className="mon-plot">
            <div><span>100%</span><span>50%</span><span>0%</span></div>
            <svg viewBox="0 0 480 100" preserveAspectRatio="none" aria-hidden="true">
                {[0, 25, 50, 75, 100].map(y => <path d={'M0 ' + y + 'h480'} key={y} stroke="var(--track)" />)}
                {series.map(s => <g key={s.key} className={'mon-' + s.key}>
                    <path d={s.path} fill="none" vectorEffect="non-scaling-stroke" stroke="var(--ink)" strokeWidth="2.5" strokeLinejoin="round"/>
                    {s.samples.map(p => <circle key={p.at} cx={(p.at - start) * 480 / duration} cy={100 - p.value} r="2.6" fill="var(--ink)">
                        <title>{time(p.at)} · {s.key.toUpperCase()} {p.value}%</title>
                    </circle>)}
                </g>)}
            </svg>
        </div>
        <div className="mon-line mon-muted"><span>{time(start)}</span><span>{t('monitor.samples')} {points.length}</span><span>{time(health.collectedAt)}</span></div>
        {series.map(s => <div className={'mon-three mon-' + s.key} key={s.key}><b><i/>{s.key.toUpperCase()}</b>
            <span>{t('monitor.avg')} <b>{s.avg}</b></span><span>{t('monitor.peak')} <b>{s.peak}</b></span>
        </div>)}
    </section>
}

type Segment = [string, number, string]
function Capacity({ title, used, total, segments, at }: {
    title: string, used: number, total: number, segments: Segment[], at?: number
}) {
    const { t } = useTranslation()
    return <section>
        <div className="mon-line"><h3>{title}</h3><span>{size(used)} / {size(total)}</span></div>
        <div className="mon-stack">{segments.map(([label, bytes, color]) =>
            <span key={label} className={'mon-' + color} style={{ width: bytes * 100 / total + '%' }} />)}</div>
        <div className="mon-grid">{segments.map(([label, bytes, color]) =>
            <div className={'mon-line mon-' + color} key={label}><span><i/>{label}</span><b>{size(bytes)}</b></div>)}</div>
        {at && <p className="mon-muted">{t('monitor.updated')} {time(at)}</p>}
    </section>
}

function Processor({ h }: { h: MachineHealth }) {
    const { t } = useTranslation()
    const loads = [h.load1m, h.load5m, h.load15m]
    return <section>
        <div className="mon-line"><h3>{t('monitor.processor')}</h3><span>{t('monitor.cores')} {h.cpuCount}</span></div>
        {h.corePercent?.length ? <div className="mon-cores">{h.corePercent.map((n, i) =>
            <div key={i} className={'mon-cpu ' + (n == null ? '' : n >= 90 ? 'mon-critical' : n >= 75 ? 'mon-warn' : '')}>
                <span>#{i + 1}</span><span className="mon-track"><span style={{width: (n ?? 0) + '%'}}/></span><b>{n == null ? '—' : n + '%'}</b>
            </div>)}</div> : null}
        {h.load1m !== undefined && <>
            <p className="mon-muted">{t('monitor.load')}</p>
            <div className="mon-three">{[1, 5, 15].map((m, i) =>
                <span key={m}>{m} min <b>{loads[i]?.toFixed(2) ?? '—'}</b></span>)}</div>
        </>}
    </section>
}

export function MachineMonitor({ item, machine }: { item: MachineFilterItem, machine: Machine }) {
    const { t } = useTranslation()
    const [now, setNow] = useState(Date.now)
    useEffect(() => {
        const timer = window.setInterval(() => setNow(Date.now()), 15_000)
        return () => window.clearInterval(timer)
    }, [])
    const h = machine.health
    const view = item.healthPresentation
    if (!h || !view) return null
    const diskLabel = t('machine.health.diskInline')
    const disk = view.disk
    const metrics = [...view.metrics, ...(disk ? [{ ...disk, id: 'disk', shortLabel: diskLabel }] : [])]
    const platform = machine.metadata?.platform
    const os = platform === 'darwin' ? 'macOS' : platform === 'win32' ? 'Windows' : platform
    const live = machine.active && Math.abs(now - h.collectedAt) < 65_000
    const state = !machine.active ? t('monitor.offline') : live ? t('monitor.live') : t('monitor.stale')
    const reserved = disk ? Math.max(0, disk.totalBytes - disk.usedBytes - disk.availableBytes) : 0
    const parts: Segment[] = h.memoryAnonymousBytes !== undefined && h.memoryWiredBytes !== undefined && h.memoryCompressedBytes !== undefined
        ? [[t('monitor.app'), h.memoryAnonymousBytes, 'ram'], [t('monitor.wired'), h.memoryWiredBytes, 'blue'],
            [t('monitor.compressed'), h.memoryCompressedBytes, 'pink']]
        : [[t('monitor.used'), h.memoryUsedBytes ?? 0, 'ram']]
    return <Dialog.Root>
        <Dialog.Trigger type="button" className="mon mon-trigger" title={t('monitor.title')}>
            <span className="mon-host"><i data-live={live}/><b className="truncate">{item.label}</b>
                <span>({item.sessionCount})</span>{!live && <small>{state}</small>}
                <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="m7 4 6 6-6 6"/></svg>
            </span>
            <span className="sr-only">{formatMachineHealthInline(view, diskLabel)}</span>
            <span className="mon-bars" aria-hidden="true">{metrics.map(m => <span key={m.id} className={'mon-' + m.id + ' mon-' + m.tone}>
                <span>{m.shortLabel} <b>{m.percent}%</b></span><span className="mon-track"><span style={{width: m.percent + '%'}}/></span>
            </span>)}</span>
        </Dialog.Trigger>
        <Dialog.Portal>
            <Dialog.Overlay className="mon-overlay" />
            <Dialog.Content className="mon mon-sheet">
                <header>
                    <div className="mon-line"><Dialog.Title>{t('monitor.title')}</Dialog.Title>
                        <Dialog.Close type="button" aria-label={t('monitor.close')}>×</Dialog.Close>
                    </div>
                    <Dialog.Description><b>{item.label}</b> · {[os, h.cpuModel, h.architecture].filter(Boolean).join(' · ')}</Dialog.Description>
                    <div className="mon-line mon-muted"><span><i data-live={live}/>{state} · {live ? time(h.collectedAt) : new Date(h.collectedAt).toLocaleString()}</span>
                        {view.uptimeDetail && <span>{t('machine.health.tooltip.uptimeShort')} {view.uptimeDetail}</span>}
                    </div>
                </header>
                <div className="mon-rings">{metrics.map(m =>
                    <div key={m.id} className={'mon-' + m.id + ' mon-' + m.tone}>
                        <svg viewBox="0 0 100 100" aria-hidden="true" fill="none" strokeWidth="7">
                            <circle cx="50" cy="50" r="45" stroke="var(--track)"/>
                            <circle cx="50" cy="50" r="45" stroke="var(--ink)" strokeLinecap="round" pathLength="100"
                                strokeDasharray={m.percent + ' 100'} strokeOpacity={m.percent ? 1 : 0} transform="rotate(-90 50 50)"/>
                        </svg>
                        <b>{m.percent}%</b><span>{m.shortLabel}</span>
                    </div>)}</div>
                <Activity health={h}/>
                {h.memoryTotalBytes && h.memoryUsedBytes !== undefined &&
                    <Capacity title={t('monitor.memory')} total={h.memoryTotalBytes} used={h.memoryUsedBytes}
                        segments={[...parts, [t('monitor.free'), Math.max(0, h.memoryTotalBytes - h.memoryUsedBytes), 'free']]}/>}
                {disk && <Capacity title={t('monitor.storage')} total={disk.totalBytes} used={disk.usedBytes} at={h.diskCollectedAt}
                    segments={[[t('monitor.used'), disk.usedBytes, 'disk mon-' + disk.tone],
                        ...((reserved ? [[t('monitor.reserved'), reserved, 'blue']] : []) as Segment[]),
                        [t('monitor.free'), disk.availableBytes, 'free']]}/>}
                {h.cpuCount && <Processor h={h}/>}
                <footer>{t('machine.health.tooltip.hint')}</footer>
            </Dialog.Content>
        </Dialog.Portal>
    </Dialog.Root>
}
