import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { Machine, SessionSummary, CodexLocalSessionSummary, ClaudeLocalSessionSummary } from '@/types/api'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { queryKeys } from '@/lib/query-keys'
import { useAgentAvailability } from '@/hooks/queries/useAgentAvailability'
import { StoragePlan, bytes } from './StoragePlan'
import './transfer.css'

const providers = { codex: 'Codex', claude: 'Claude Code', dsh: 'DSH' } as const
type Provider = keyof typeof providers
type Row = (CodexLocalSessionSummary | ClaudeLocalSessionSummary) & { hapiSessionId?: string }
type Props = { api: ApiClient, machines: Machine[], sessions: SessionSummary[], select: (id: string) => void }
type Pick = { machine: string, app: Provider, row: Row }
const label = (m: Machine) => m.metadata?.tailnetDevice || m.metadata?.displayName || m.metadata?.host || m.id

export async function importOne(api: ApiClient, { app, machine, row }: Pick) {
    const fresh = (await discover(api, machine, app)).find(s => s.id === row.id)
    if (!fresh || fresh.cwd !== row.cwd || fresh.file !== row.file ||
        fresh.modifiedAt !== row.modifiedAt || fresh.sizeBytes !== row.sizeBytes) {
        throw new Error('History changed during review. Go back and select the chat again.')
    }
    if (fresh.hapiSessionId) return fresh.hapiSessionId
    const payload = { machineId: machine, sessionIds: [row.id] }
    if (app === 'codex') {
        const r = await api.syncCodexSession(payload)
        if (!r.success || r.machineId !== machine || r.hapiSessionIds?.length !== 1 || !r.hapiSessionIds[0] ||
            r.sessionIds?.length !== 1 || r.sessionIds[0] !== row.id) {
            throw new Error(r.error || 'Import not confirmed. Refresh the list before retrying.')
        }
        return r.hapiSessionIds[0]
    }
    const r = app === 'claude' ? await api.importClaudeSessions(payload) : await api.importDshSession(machine, row.id)
    const result = r.results?.[0]
    if (!r.success || r.machineId !== machine || r.results?.length !== 1 || !result?.hapiSessionId || result.error ||
        ('dshSessionId' in result ? result.dshSessionId : result.claudeSessionId) !== row.id) {
        throw new Error(result?.error?.message || r.error || 'Import not confirmed. Refresh the list before retrying.')
    }
    return result.hapiSessionId
}

async function discover(api: ApiClient, machine: string, app: Provider): Promise<Row[]> {
    const r = app === 'codex' ? await api.getCodexSessions(null, machine)
        : app === 'claude' ? await api.getClaudeSessions(null, machine) : await api.getDshSessions(machine)
    if (!r.success) throw new Error(r.error)
    if (r.machineId !== machine) throw new Error('Device changed during discovery. Select the device again.')
    return r.sessions
}

export function ImportButton(props: Props) {
    const [open, setOpen] = useState(false)
    const [busy, setBusy] = useState(false)
    return <Dialog open={open} onOpenChange={value => { if (!busy) setOpen(value) }}>
        <button className="tx-tool" type="button" onClick={() => setOpen(true)}>
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 3v12m-5-5 5 5 5-5M4 15v4q0 2 2 2h12q2 0 2-2v-4"/>
            </svg>Import
        </button>
        {open && <Browser {...props} pending={setBusy} close={() => setOpen(false)} />}
    </Dialog>
}

function Browser({ api, machines, sessions, select, pending, close }: Props & {
    pending: (busy: boolean) => void, close: () => void
}) {
    const cache = useQueryClient()
    const [device, choose] = useState(() => machines.find(m => m.active)?.id ?? '')
    const [app, switchTo] = useState<Provider>('codex')
    const [filter, search] = useState('')
    const [picked, pick] = useState<Row | null>(null)
    const machine = machines.find(m => m.id === device)
    const online = !!machine?.active
    const apps = useAgentAvailability({ api, machineId: device, enabled: online && !!api.getMachineAgentAvailability })
    const history = useQuery({
        queryKey: ['transfer-browser', api.getReadStateScope?.(), device, app],
        enabled: online && !picked, retry: false, refetchOnWindowFocus: false,
        queryFn: () => discover(api, device, app)
    })
    const existing = (row: Row) => row.hapiSessionId ?? sessions.find(s => s.metadata?.machineId === device
        && s.metadata?.flavor === app && s.metadata.agentSessionId === row.id)?.id
    const rows = history.data?.filter(row => [row.title, row.cwd, row.id, row.lastUserMessage]
        .some(field => field?.toLowerCase().includes(filter.toLowerCase().trim())))
    const visit = (id: string) => { close(); select(id) }
    const change = useMutation({
        mutationFn: (selection: Pick) => importOne(api, selection),
        onMutate: () => pending(true),
        onSuccess: async id => {
            await cache.invalidateQueries({ queryKey: queryKeys.sessions })
            visit(id)
        },
        onSettled: () => {
            pending(false)
            void cache.invalidateQueries({ queryKey: ['transfer-browser'] })
        }
    })
    const availability = apps.agents.find(a => a.agent === app)
    const setTarget = (next: Provider, target: string) => {
        if (change.isPending) return
        choose(target); switchTo(next); pick(null); search(''); change.reset()
    }
    const known = picked && existing(picked)
    return <DialogContent className="tx tx-browser" closeButtonClassName={change.isPending ? 'hidden' : undefined}>
        <DialogHeader>
            <DialogTitle>{picked ? (known ? 'Already in HAPI' : 'Import from ' + providers[app]) : 'Import a conversation'}</DialogTitle>
            <DialogDescription>{picked ? providers[app] + '  →  HAPI  ·  ' + (machine ? label(machine) : 'Offline')
                : 'Browse history on a connected device. Choose one chat to review.'}</DialogDescription>
        </DialogHeader>
        {picked ? <>
            <div className="tx-file"><strong>{picked.title}</strong><span>{picked.cwd}</span><code>{picked.id}</code></div>
            {!known && <StoragePlan mode="import" size={picked.sizeBytes}/>}
            {!known && <p className="tx-note">{machine?.metadata?.nativeHandoff
                ? machine.metadata.guidedHandoff ? 'Send back provides a terminal command for this device.'
                    : 'Send back opens Codex Desktop or a native terminal on the Mac.'
                : 'This runner can import history. Send back requires a handoff-enabled runner on the same device.'}</p>}
            <p>{known ? 'Open the existing HAPI conversation to keep one history. If the native app owns it, use Bring back to HAPI there.'
                : 'Finish any work in ' + providers[app] + ' and close this thread first. HAPI will import its history. Reopen the chat in HAPI to continue on the same device.'}</p>
            {!known && <p className="tx-note">{app === 'dsh' ? 'Text messages only. Tool events and attachments stay in DSH. A shared profile and the original native ID are required.'
                : 'Project files stay on this device. Messages, attachments and tool output shown in HAPI depend on what the original app saved.'}</p>}
            {change.isError && <p role="alert">{change.error.message}</p>}
            {!online && <p role="alert">The original device is offline. No other machine will be used.</p>}
            <div className="tx-actions">
                <button disabled={change.isPending} onClick={() => { pick(null); change.reset() }}>Back</button>
                <button className="tx-primary" disabled={!online || change.isPending}
                    onClick={() => known ? visit(known) : change.mutate({ row: picked, app, machine: device })}>
                    {known ? 'Open in HAPI' : change.isPending ? 'Importing…' : 'Import into HAPI'}
                </button>
            </div>
        </> : <>
            <div className="tx-device">
                <select aria-label="Device" value={device} onChange={e => setTarget(app, e.target.value)}>
                    {!machine && <option value={device}>Choose a device</option>}
                    {machines.map(m => <option value={m.id} key={m.id}>{label(m)} · {m.active ? 'Online' : 'Offline'}</option>)}
                </select>
                <button disabled={!online || history.isFetching} onClick={() => { apps.refetch(); void history.refetch() }}>Refresh</button>
            </div>
            <div className="tx-tabs">{(Object.keys(providers) as Provider[]).map(key => {
                const entry = apps.agents.find(a => a.agent === key)
                const status = !online ? 'Offline' : apps.isLoading ? 'Checking…' : !entry ? 'Unknown'
                    : entry.available ? 'Installed' : entry.reason === 'invalid_configuration' ? 'Check setup' : 'Not found'
                return <button key={key} type="button" aria-pressed={app === key} onClick={() => setTarget(key, device)}>
                    {providers[key]}<span><i data-ok={online && entry?.available}/>{status}</span>
                </button>
            })}</div>
            {!online ? <p>Connect the HAPI runner on the device that holds your chat. Tailscale alone cannot read its history.</p> : <>
                {apps.error && <p className="tx-note">App check unavailable. {apps.upgradeRequired ? 'Update the runner.' : 'Saved history may still be visible.'}</p>}
                {availability?.available === false && <p className="tx-note">The runner cannot launch this app. Check its installation and PATH before resuming.</p>}
                {app === 'dsh' && <p className="tx-note">Shared-profile DSH v4 only. Shows completed, unlocked UUID chats among the newest 200. Limit 16 MiB compressed and decoded, 10,000 text messages.</p>}
                <input type="search" placeholder="Search title, folder or session ID" aria-label="Find history" value={filter} onChange={e => search(e.target.value)}/>
                {history.isFetching ? <p role="status">Reading {providers[app]} history…</p> : history.isError ? <p role="alert">{history.error.message}</p>
                    : !rows?.length ? <p>{filter ? 'No matches. Try a different title or folder.' : 'No eligible history in the runner’s accessible folders.'}</p>
                    : <div className="tx-list">{rows.map(row => <button type="button" key={row.id} onClick={() => pick(row)}>
                        <span><strong>{row.title || row.id}</strong><small>{row.cwd || 'Unknown folder'}</small></span>
                        <span><b>{existing(row) ? 'In HAPI' : bytes(row.sizeBytes)}</b><small>{new Date(row.modifiedAt).toLocaleDateString()}</small></span>
                    </button>)}</div>}
            </>}
        </>}
    </DialogContent>
}
