import { useEffect, useRef, useState } from 'react'
import type { DeepSeekForkProgress } from '@hapi/protocol/apiTypes'
import type { ApiClient } from '@/api/client'
import { StoragePlan, useForkStorage } from './StoragePlan'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'

const stages = {
    snapshot: [1, 'Saving the original transcript'],
    indexing: [2, 'Indexing Codex history'],
    catalog: [3, 'Indexing HAPI messages'],
    integrity: [4, 'Verifying the archive'],
    opening: [1, 'Reopening the original'],
    waiting: [1, 'Waiting for the Mac'],
    reading: [2, 'Checking conversation history'],
    copying: [3, 'Creating the Codex copy'],
    verifying: [4, 'Verifying copied turns'],
    syncing: [5, 'Loading the copy in HAPI'],
    complete: [5, 'Opening DeepSeek'],
    failed: [5, 'Unable to finish']
} as const

function ForkMeter({ progress, started }: { progress: DeepSeekForkProgress; started: number }) {
    const [seconds, setSeconds] = useState(() => Math.max(0, Math.floor((Date.now() - started) / 1000)))
    const [lastAdvance, setLastAdvance] = useState(Date.now)
    useEffect(() => { setLastAdvance(Date.now()) }, [progress.phase, progress.done, progress.turns, progress.records])
    useEffect(() => {
        const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000)
        return () => clearInterval(timer)
    }, [started])
    const [step, label] = stages[progress.phase]
    const clock = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
    const total = progress.total
    const checked = progress.turns
    const fraction = total && progress.done != null ? Math.min(1, progress.done / total) : null
    const units = (n: number) => progress.phase === 'catalog' ? n.toLocaleString() :
        progress.phase === 'integrity' ? String(n) : n >= 1048576 ? (n / 1048576).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' MiB' : n.toLocaleString() + ' B'
    const detail = fraction != null && total ? units(progress.done ?? 0) + ' / ' + units(total)
        + (progress.phase === 'catalog' ? ' messages' : progress.phase === 'integrity' ? ' checks' : '')
        : progress.phase === 'waiting' && seconds >= 8
        ? 'Check the Mac for a HAPI folder access prompt. Keep this window open while you allow access.'
        : progress.phase === 'reading' && checked ? checked.toLocaleString() + ' turns checked'
        : progress.phase === 'verifying' && total ? (checked ?? 0).toLocaleString() + ' of ' + total.toLocaleString() + ' turns verified'
        : progress.phase === 'syncing' ? 'Waiting for the new chat to be ready.'
        : total ? total.toLocaleString() + ' turns in the original' : 'Large conversations can take several minutes.'
    const phaseText = fraction == null ? '' : ' · ' + Math.floor(fraction * 100) + '%'
    const now = step - 1 + (fraction ?? 0)
    const quiet = Math.max(0, seconds - Math.floor((lastAdvance - started) / 1000))
    return <div className="mt-3 rounded-xl bg-[var(--app-subtle-bg)] p-3 text-sm">
        <div className="flex items-center justify-between gap-2">
            <span role="status" className="font-medium">{label}{phaseText}</span>
            <span className="shrink-0 tabular-nums text-[var(--app-hint)]">{clock}</span>
        </div>
        <div className="mt-2 flex gap-1" role="progressbar" aria-label="DeepSeek fork progress"
            aria-valuemin={0} aria-valuemax={5} aria-valuenow={now}
            aria-valuetext={`Step ${step} of 5. ${label}${phaseText}`}>
            {[1, 2, 3, 4, 5].map(n => <div key={n} className="h-2 flex-1 overflow-hidden rounded-full bg-slate-400/25">
                <div className={`h-full rounded-full transition-[width] duration-500 ${n < step ? 'bg-emerald-500' : n === step && fraction == null
                    ? 'bg-blue-400 motion-safe:animate-pulse' : 'bg-blue-500'}`}
                    style={{ width: n < step ? '100%' : n === step ? ((fraction ?? 1) * 100) + '%' : '0%' }} />
            </div>)}
        </div>
        <div className="mt-2 text-xs leading-5 text-[var(--app-hint)]">Step {step} of 5 · {detail}</div>
        {!!progress.records && <div className="mt-1 flex items-center gap-1.5 text-xs font-medium tabular-nums">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />{progress.records.toLocaleString()} searchable entries
        </div>}
        {quiet >= 30 && <div className="mt-2 text-xs text-amber-700 dark:text-amber-300">
            No new progress for {quiet}s. Checking the same request. You can minimize this window safely.
        </div>}
    </div>
}

export function DeepSeekForkDialog({ api, source, direct, disabled, close, openChild, archiveAvailable }: {
    api: ApiClient
    source: { id: string; reopen: boolean }
    archiveAvailable?: boolean
    direct: boolean
    disabled: boolean
    close: () => void
    openChild?: (id: string) => void | Promise<void>
}) {
    const [progress, setProgress] = useState<DeepSeekForkProgress | null>(null)
    const pending = api.pendingDeepSeek?.(source.id)
    const measurement = useForkStorage(api, source.id, !!pending || !!progress)
    const storage = measurement.data
    const low = storage?.availableBytes != null && storage.availableBytes <= storage.sourceBytes
    const [archive, setArchive] = useState(pending?.archive ?? false)
    const [minimized, setMinimized] = useState(false)
    const [failure, setFailure] = useState<string>()
    // Minimizing unmounts the confirmation that owns the original promise.
    const wasMinimized = useRef(false)
    const started = useRef(0)
    const active = useRef(true)
    useEffect(() => { active.current = true; return () => { active.current = false } }, [])
    if (minimized && progress) return <button type="button" onClick={() => {
        setMinimized(false)
    }} className="fixed bottom-5 right-4 z-50 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] px-4 py-3 text-sm shadow-lg">
        <span className="mr-2 inline-block h-2 w-2 rounded-full bg-blue-500 motion-safe:animate-pulse" />
        DeepSeek · {stages[progress.phase][1]}
    </button>
    return <ConfirmDialog isOpen allowDismissWhilePending keepOpenAfterConfirm
        title={progress ? (archive ? 'Building searchable archive' : 'Creating DeepSeek copy') : 'Fork with DeepSeek 1214?'}
        description={failure || (progress ? 'Close to minimize. After a refresh, choose Fork with DeepSeek again and tap View progress.'
            : archive ? 'Save a verified Mac snapshot. DeepSeek starts read-only with recent excerpts and can search older text and tool results. The original stays unchanged. Retrieved context goes to the Spark when you chat.'
            : (source.reopen ? 'HAPI will reopen the original and leave it open. '
            : direct ? 'Your original stays open. ' : 'Your original stays open. The copy starts in read-only mode. ')
            + 'The copy shares project files. Sending it a message sends the conversation and tool context to your Spark.')}
        optionsContent={!pending && <div className="tx-fork">
            <button type="button" aria-pressed={!archive} onClick={() => setArchive(false)}>
                <b>Live fork</b><span>Continue a new Codex thread with DeepSeek. Turn IDs are checked. Long or compacted context may exceed the model limit.</span>
            </button>
            {archiveAvailable && <button type="button" role="checkbox" aria-checked={archive} onClick={() => setArchive(!archive)}>
                <b>Searchable archive</b><span>Read-only start. Older material is retrieved on demand. Images stay in the snapshot.</span>
            </button>}
            <StoragePlan mode={archive ? 'archive' : 'live'} size={storage?.sourceBytes} free={storage?.availableBytes} loading={measurement.isFetching}/>
            <p>Both copies share project files. New messages stay on the fork and never merge into the original thread.</p>
        </div>}
        confirmLabel={pending ? 'View progress' : archive ? 'Create archive copy' : source.reopen ? 'Reopen and fork' : 'Create fork'}
        confirmingLabel="Forking…"
        pendingContent={progress && <ForkMeter progress={progress} started={started.current} />}
        isPending={!!progress} isConfirmDisabled={!pending && (disabled || measurement.isFetching || low)}
        onClose={() => {
            if (!started.current) return close()
            wasMinimized.current = true
            setMinimized(true)
        }}
        onConfirm={async () => {
            if (started.current) return
            started.current = pending?.start ?? Date.now()
            setFailure(undefined)
            setProgress({ phase: archive ? 'waiting' : source.reopen ? 'opening' : direct ? 'reading' : 'waiting' })
            try {
                const child = archive ? await api.forkToDeepSeek(source.id, false, setProgress, true)
                    : await api.forkToDeepSeek(source.id, source.reopen, setProgress)
                if (active.current) {
                    close()
                    await openChild?.(child.sessionId)
                }
            } catch (error) {
                if (!wasMinimized.current) throw error
                setFailure(error instanceof Error ? error.message : 'Unable to confirm the fork. Check your chat list.')
            } finally {
                wasMinimized.current = false
                setMinimized(false)
                setProgress(null)
                started.current = 0
            }
        }} />
}
