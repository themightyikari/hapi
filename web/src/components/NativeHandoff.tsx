import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { NativeAction, NativeLocation } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { getSessionTitle } from '@/lib/sessionTitle'
import { queryKeys } from '@/lib/query-keys'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import './transfer.css'
import { Button } from '@/components/ui/button'

export function useLocations(api: ApiClient | null) {
    const result = useQuery({
        queryKey: ['native-handoff', api?.getReadStateScope?.()],
        queryFn: () => api!.nativeLocations(),
        enabled: Boolean(api?.nativeLocations),
        retry: false, staleTime: 2500,
        refetchInterval: q => q.state.data?.enabled ? 5000 : false
    })
    return useMemo(() => new Map(result.data?.locations.map(loc => [loc.id, loc])), [result.data])
}

export const LocationContext = createContext(new Map<string, NativeLocation>())
export function useRowLocation(id: string) { return useContext(LocationContext).get(id) }

export function isAway(loc?: NativeLocation) {
    return Boolean(loc && loc.phase !== 'hapi' && loc.phase !== 'waiting')
}

export function ownerLabel(loc: NativeLocation) {
    switch (loc.phase) {
        case 'hapi': return loc.active ? 'HAPI' : 'Inactive'
        case 'waiting': return 'Waiting for idle'
        case 'releasing': return 'Releasing'
        case 'released': return 'Released'
        case 'opened': return loc.app
        case 'returning': return 'Reconnecting'
        case 'review': return 'Check ownership'
    }
}

export function actionLabel(loc: NativeLocation) {
    if (loc.phase === 'waiting') return 'Cancel handoff'
    if (isAway(loc)) return 'Bring back to HAPI'
    return 'Send back to ' + loc.app
}

export function LocationBadge({ loc }: { loc?: NativeLocation }) {
    if (!loc) return null
    return <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-[var(--app-hint)]">
        <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${isAway(loc) ? 'bg-amber-500' : loc.active ? 'bg-emerald-500' : 'bg-current opacity-50'}`} />
        <span className="truncate">{ownerLabel(loc)} · {loc.device}</span>
    </span>
}

export async function waitForCodexReturn(attempt: () => Promise<unknown>, signal: AbortSignal,
    waiting: () => void, interval = 5000) {
    const deadline = Date.now() + 120_000
    while (!signal.aborted) {
        try { return await attempt() }
        catch (error) {
            if ((error as { code?: string } | null)?.code !== 'native_thread_loaded') throw error
            if (signal.aborted) return
            if (Date.now() + interval > deadline) break
            waiting()
            await new Promise<void>(resolve => {
                const done = () => {
                    clearTimeout(timer)
                    signal.removeEventListener('abort', done)
                    resolve()
                }
                const timer = setTimeout(done, interval)
                signal.addEventListener('abort', done, { once: true })
            })
        }
        if (Date.now() >= deadline && !signal.aborted) break
    }
    if (!signal.aborted) throw new Error('Codex still has the thread open. Close it on the Mac and try again.')
    return undefined
}

function Controls({ api, loc }: { api: ApiClient; loc: NativeLocation }) {
    const cache = useQueryClient()
    const controller = useRef<AbortController | null>(null)
    const [waiting, setWaiting] = useState(false)
    const [copied, setCopied] = useState('')
    const [closed, setClosed] = useState(false)
    useEffect(() => { setClosed(false); setCopied('') }, [loc.phase, loc.resume?.command])
    useEffect(() => () => controller.current?.abort(), [loc.id])
    const change = useMutation({
        mutationFn: async (action: NativeAction) => {
            const attempt = () => api.nativeHandoff(loc.id, action)
            if (action !== 'return' || loc.app !== 'Codex') return attempt()
            const current = new AbortController()
            controller.current = current
            try {
                return await waitForCodexReturn(attempt, current.signal, () => setWaiting(true))
            } finally {
                controller.current = null
                setWaiting(false)
            }
        },
        onSettled: async () => {
            await Promise.all([['native-handoff'], queryKeys.sessions, queryKeys.session(loc.id)]
                .map(queryKey => cache.invalidateQueries({ queryKey })))
        }
    })
    const action = (name: NativeAction, label: string, disabled = false, primary = false) =>
        <Button disabled={change.isPending || disabled} variant={primary ? 'default' : 'outline'}
            onClick={() => change.mutate(name)}>{label}</Button>
    const busy = change.isPending || ['releasing', 'returning'].includes(loc.phase)
    return <section className="mt-4 space-y-4">
        <div className="rounded-xl border border-[var(--app-divider)] p-4">
            <div className="text-xs text-[var(--app-hint)]">{loc.tailnet ? 'Tailscale device' : 'Runner device'}</div>
            <div className="break-words font-semibold">{loc.app} · {loc.device}</div>
            <div className="mt-3"><LocationBadge loc={loc} /></div>
        </div>
        <div className="tx-note">
            <strong>Same thread · No transcript copy</strong>
            <p>{loc.app === 'Codex' ? 'HAPI checks the latest saved turn before releasing the thread. Codex continues that native history. Separate forks stay separate.'
                : loc.app === 'Claude Code' ? 'Claude Code resumes in Terminal with the original transcript. HAPI checks for new messages when you return.'
                : 'DSH resumes in Terminal with the same profile. HAPI checks the saved text before showing new replies. Attachments and tool events remain in DSH.'}</p>
            <p>Files stay in the project. HAPI-only labels, approvals and unsent drafts stay here.</p>
            {loc.deepSeek && <p>DeepSeek 1214 uses Codex with a custom provider. The native profile needs that provider.
                {loc.deepSeek === 'archive' ? ' Search tools and the source archive stay with HAPI.' : ''} This returns the fork, never the parent.</p>}
        </div>
        {loc.resume && <div className="tx-file">
            <strong>Run on {loc.device} in this folder</strong>
            <span>{loc.resume.directory}</span><code>{loc.resume.command}</code>
            <Button variant="outline" onClick={async () => {
                try { await navigator.clipboard.writeText(loc.resume!.command); setCopied('Copied') }
                catch { setCopied('Select the command above to copy') }
            }}>{copied || 'Copy command'}</Button>
        </div>}
        <div className="text-sm text-[var(--app-hint)]" aria-live="polite">
            {waiting ? 'Waiting for Codex to release this thread. Keep this dialog open for up to two minutes.'
                : busy ? 'Checking the chat and its device…' : loc.reason || (loc.phase === 'waiting'
                ? 'HAPI will try once the chat and its jobs are idle. This request expires after 24 hours.'
                : loc.guided ? isAway(loc) ? 'Finish work and close the native client before bringing it back. HAPI will check the device again.'
                    : 'After HAPI releases the chat, copy its resume command into a terminal on the original device.'
                : isAway(loc) && loc.app === 'Codex' ? 'Close the thread on the Mac. Codex can keep it loaded after you leave. Bring back to HAPI will wait up to two minutes for release.'
                : isAway(loc) ? 'Finish work and close the thread on the device before bringing it back. HAPI keeps this transcript.'
                : 'Open the original conversation on this device. HAPI keeps your history and pauses input until you bring it back.')}
        </div>
        {change.isError && <p role="alert" className="text-sm text-red-500">{change.error.message}</p>}
        <div className="flex flex-col gap-2">
            {loc.phase === 'hapi' && <>
                {action('send', actionLabel(loc), Boolean(loc.reason || loc.busy), true)}
                {action('when-idle', 'Send back when finished', Boolean(loc.reason))}
            </>}
            {loc.phase === 'waiting' && action('cancel', 'Cancel handoff')}
            {waiting && <Button variant="outline" onClick={() => controller.current?.abort()}>Stop waiting</Button>}
            {!waiting && isAway(loc) && <>
                {loc.guided && <label className="text-sm"><input type="checkbox" checked={closed}
                    onChange={e => setClosed(e.target.checked)}/> I closed the native client</label>}
                {action('return', 'Bring back to HAPI', busy || (!!loc.guided && !closed), true)}
                {action('check', 'Check ownership', busy)}
                {loc.phase === 'released' && !loc.resume && action('open', loc.guided ? 'Get resume command' : 'Open in ' + loc.app, busy)}
            </>}
        </div>
    </section>
}

export function HandoffDialog({ api, loc, title, close }: {
    api: ApiClient | null; loc?: NativeLocation; title: string; close: () => void
}) {
    if (!api || !loc) return null
    return <Dialog open onOpenChange={open => { if (!open) close() }}>
        <DialogContent className="tx max-w-md">
            <DialogHeader><DialogTitle className="break-words pr-7">{title}</DialogTitle></DialogHeader>
            <Controls api={api} loc={loc} key={loc.id} />
        </DialogContent>
    </Dialog>
}

export function DeviceBoard({ api, sessions }: { api: ApiClient | null; sessions: SessionSummary[] }) {
    const locations = useContext(LocationContext)
    const [open, setOpen] = useState(false)
    const [id, select] = useState('')
    const [filter, setFilter] = useState('')
    const selected = sessions.find(s => s.id === id)
    if (!locations.size || !api) return null
    const away = [...locations.values()].filter(isAway).length
    return <>
        <button type="button" className="tx-tool"
            onClick={() => setOpen(true)}>
            <span>Chat devices</span>{away > 0 && <span className="tx-count" title="Away from HAPI">{away}</span>}
        </button>
        <Dialog open={open} onOpenChange={setOpen}>
            <DialogContent className="max-w-lg">
                <DialogHeader><DialogTitle>Chat devices</DialogTitle></DialogHeader>
                <input type="search" value={filter} onChange={e => setFilter(e.target.value)}
                    aria-label="Filter chats or devices" placeholder="Find a chat, device or app"
                    className="w-full rounded-lg bg-[var(--app-subtle-bg)] p-2 text-sm" />
                <div className="max-h-[58dvh] overflow-y-auto">
                    {sessions.map(s => {
                        const loc = locations.get(s.id)
                        const title = getSessionTitle(s)
                        if (!loc || ![title, loc.app, loc.device, ownerLabel(loc)].join(' ').toLowerCase().includes(filter.toLowerCase())) return null
                        return <button type="button" key={s.id} className="flex w-full items-center justify-between gap-3 rounded-lg p-3 text-left hover:bg-[var(--app-subtle-bg)]"
                            onClick={() => { select(s.id); setOpen(false) }}>
                            <span className="min-w-0"><span className="block truncate text-sm font-medium">{title}</span>
                                <LocationBadge loc={loc} /></span>
                            <span className="shrink-0 text-xs text-[var(--app-link)]">{loc.app} →</span>
                        </button>
                    })}
                </div>
            </DialogContent>
        </Dialog>
        {selected && <HandoffDialog api={api} loc={locations.get(id)} title={getSessionTitle(selected)} close={() => { select(''); setOpen(true) }} />}
    </>
}
