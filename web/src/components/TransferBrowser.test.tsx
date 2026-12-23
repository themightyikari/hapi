import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import type { ApiClient } from '@/api/client'
import type { Machine } from '@/types/api'
import { ImportButton, importOne } from './TransferBrowser'
import { StoragePlan } from './StoragePlan'

afterEach(cleanup)
const row = { id: 'thread', title: 'Lighting plan', modifiedAt: 1000, file: 'local', sizeBytes: 2097152 }
function setup() {
    const api = {
        getMachineAgentAvailability: vi.fn(async () => ({ agents: [{ agent: 'codex', available: true }] })),
        getCodexSessions: vi.fn(async (_cwd, machineId) => ({ success: true, machineId,
            sessions: [machineId === 'A' ? row : { ...row, title: 'Second machine' }] })),
        syncCodexSession: vi.fn(async ({ machineId }) => ({ success: true, machineId, hapiSessionIds: ['existing'], sessionIds: [row.id] })),
        getClaudeSessions: vi.fn(async () => ({ success: true, machineId: 'A', sessions: [{ ...row, hapiSessionId: 'known' }] })),
        getDshSessions: vi.fn(async () => ({ success: true, machineId: 'other', sessions: [row] }))
    } as unknown as ApiClient
    const select = vi.fn()
    const machines = ['A','B'].map(id => ({ id, active: true, metadata: { host: 'Lab ' + id } })) as Machine[]
    render(<I18nProvider><QueryClientProvider client={new QueryClient()}>
        <ImportButton api={api} machines={machines} select={select} sessions={[]}/>
    </QueryClientProvider></I18nProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    return { api, select }
}

it('reviews the measured transcript and writes only the selected id on the chosen machine', async () => {
    const { api, select } = setup()
    await screen.findByText('Lighting plan')
    fireEvent.change(screen.getByLabelText('Device'), { target: { value: 'B' } })
    fireEvent.click(await screen.findByText('Second machine'))
    expect(screen.getByText('2 MiB')).toBeTruthy()
    expect(api.syncCodexSession).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Import into HAPI'))
    await waitFor(() => expect(select).toHaveBeenCalledWith('existing'))
    expect(api.syncCodexSession).toHaveBeenCalledWith({ machineId: 'B', sessionIds: ['thread'] })
})
it('opens an existing Claude chat without reimport', async () => {
    const { select } = setup()
    fireEvent.click(screen.getByText('Claude Code'))
    fireEvent.click(await screen.findByText('In HAPI'))
    fireEvent.click(screen.getByText('Open in HAPI'))
    expect(select).toHaveBeenCalledWith('known')
})
it('rejects summaries from an unexpected device', async () => {
    setup()
    fireEvent.click(screen.getByText('DSH'))
    expect((await screen.findByRole('alert')).textContent).toContain('Device changed')
    expect(screen.queryByText('Lighting plan')).toBeNull()
})
it('refuses a changed transcript before sending an import', async () => {
    const { api, select } = setup()
    fireEvent.click(await screen.findByText('Lighting plan'))
    vi.mocked(api.getCodexSessions).mockResolvedValueOnce({ success: true, machineId: 'A', sessions: [{ ...row, modifiedAt: 2000 }] })
    fireEvent.click(screen.getByText('Import into HAPI'))
    expect((await screen.findByRole('alert')).textContent).toContain('History changed')
    expect(api.syncCodexSession).not.toHaveBeenCalled()
    expect(select).not.toHaveBeenCalled()
})
it.each([['A', 'other'], ['B', 'thread']])('rejects an import confirmed for %s and %s', async (machineId, id) => {
    const api = { getCodexSessions: async () => ({ success: true, machineId: 'A', sessions: [row] }),
        syncCodexSession: async () => ({ success: true, machineId, sessionIds: [id], hapiSessionIds: ['bad'] }) } as unknown as ApiClient
    await expect(importOne(api, { app: 'codex', machine: 'A', row })).rejects.toThrow('not confirmed')
})
it('flags low disk space and never represents missing sizes as zero', () => {
    const view = render(<StoragePlan mode="archive" size={2048} free={1200} />)
    expect(screen.getByRole('alert')).toBeTruthy()
    view.rerender(<StoragePlan mode="live" />)
    expect(screen.getByText('Size unknown')).toBeTruthy()
})
