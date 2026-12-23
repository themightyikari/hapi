import { deepSeekReplyLimits, type DeepSeekReplyLimit } from '@hapi/protocol/apiTypes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'

export function DeepSeekReplyControl({ api, id, busy }: { api: ApiClient; id: string; busy: boolean }) {
    const client = useQueryClient()
    const queryKey = ['deepseek-reply', id]
    const save = useMutation({
        mutationFn: (tokens: DeepSeekReplyLimit) => api.deepSeekReply(id, tokens),
        onMutate: () => client.cancelQueries({ queryKey }),
        onSuccess: value => client.setQueryData(queryKey, value)
    })
    const state = useQuery({
        queryKey,
        queryFn: ({ signal }) => api.deepSeekReply(id, undefined, signal),
        enabled: !save.isPending,
        refetchInterval: query => busy || query.state.data?.progress ? 3000 : 15000,
        retry: 1
    })
    const status = state.data?.progress
    const lanes = state.isError ? undefined : state.data?.lanes
    const time = status && Math.floor(status.elapsed / 60) + ':' + String(status.elapsed % 60).padStart(2, '0')
    const selected = save.isPending ? save.variables : state.data?.tokens
    return <div className="mx-auto flex w-full max-w-content flex-wrap items-center gap-x-3 gap-y-1 px-3 pb-2 text-xs text-[var(--app-hint)]">
        <label className="inline-flex shrink-0 items-center gap-2">Reply limit
            <select className="min-h-8 rounded-lg border border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-2 font-medium text-[var(--app-fg)]"
                disabled={!state.data || save.isPending} value={selected ?? ''}
                onChange={e => save.mutate(Number(e.target.value) as DeepSeekReplyLimit)}>
                {!selected && <option value="">…</option>}
                {deepSeekReplyLimits.map(n => <option key={n} value={n}>{n / 1024}K</option>)}
            </select>
        </label>
        {lanes && <span className="inline-flex items-center gap-1.5 tabular-nums"
            title={`HAPI requests across all chats · Spark reports ${lanes.connections} connections, including idle ones`}>
            <span aria-hidden="true" className="inline-flex gap-1">
                {Array.from({ length: lanes.limit }, (_, i) =>
                    <span key={i} className={`size-2 rounded-full ${i < lanes.active
                        ? 'bg-[var(--app-link)]' : 'border border-current opacity-60'}`} />)}
            </span>
            HAPI lanes {lanes.active}/{lanes.limit}
            {lanes.warming && ' · Warming up'}
            {lanes.queued > 0 && ` · ${lanes.queued} queued`}
            {lanes.waiting > 0 && ` · ${lanes.waiting} waiting on Spark`}
        </span>}
        {save.isError || state.isError
            ? <button className="underline" onClick={() => { save.reset(); void state.refetch() }}>
                {save.isError ? 'Couldn’t save. Reload setting' : 'Limit unavailable. Retry'}
            </button>
            : <span role="status" className="tabular-nums">
                {save.isPending ? 'Saving…' : status
                    ? (status.phase === 'waiting' ? 'Waiting for Spark' : 'Generating') + ' · ' + time
                        + (selected !== status.tokens ? ' · New limit on next request' : '')
                    : save.isSuccess ? 'Saved for this chat' : 'Max tokens per reply'}
            </span>}
    </div>
}
