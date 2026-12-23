import { useQuery } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import './transfer.css'

export function bytes(n?: number) {
    if (n == null || n < 0 || !Number.isFinite(n)) return 'Size unknown'
    const scale = Math.min(4, Math.floor(Math.log2(Math.max(1, n)) / 10))
    return (n / 1024 ** scale).toLocaleString(undefined, { maximumFractionDigits: scale ? 2 : 0 })
        + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][scale]
}

export function useForkStorage(api: ApiClient, sessionId: string, pending: boolean) {
    return useQuery({
        queryKey: ['fork-size', api.getReadStateScope?.(), sessionId],
        queryFn: async () => (await api.transferStorage(sessionId)).storage,
        enabled: !pending && !!api.transferStorage,
        staleTime: 0, retry: false, refetchOnWindowFocus: false
    })
}

export function StoragePlan({ mode, size, free, loading }: {
    mode: 'import' | 'archive' | 'live', size?: number, free?: number, loading?: boolean
}) {
    const low = mode !== 'import' && free != null && size != null && free <= size
    return <div className="tx-storage" aria-live="polite">
        <div><span>{mode === 'archive' ? 'Snapshot before indexing' : 'Source transcript'}</span>
            <b>{loading ? 'Measuring…' : bytes(size)}</b></div>
        {free != null && <div><span>Free on Codex volume</span><b>{bytes(free)}</b></div>}
        {!loading && <p>{size == null ? 'The runner could not measure this transcript. Check free space before continuing.'
            : mode === 'archive' ? 'Allow at least ' + bytes(size) + ' for the snapshot, plus variable space for the search index and HAPI history.'
            : mode === 'live' ? 'Plan for roughly ' + bytes(size) + ' for a native copy, plus HAPI history. Compaction can change the size.'
            : 'Allow roughly ' + bytes(size) + ' on the hub for a transcript copy. Filtering, compression and indexes change actual usage.'}</p>}
        {low && <p role="alert">Less than one transcript copy fits on the source volume. Free up space before forking.</p>}
    </div>
}
