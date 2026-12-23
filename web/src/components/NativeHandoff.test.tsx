import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { NativeLocation } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { DeviceBoard, LocationContext, HandoffDialog, waitForCodexReturn } from './NativeHandoff'

afterEach(cleanup)

const loc: NativeLocation = { id: 's', app: 'Codex', device: 'macbook-pro', tailnet: true, phase: 'hapi', active: true, busy: false }

function setup(location: NativeLocation, board = false) {
    const api = { nativeHandoff: vi.fn(async () => ({ ok: true })) } as unknown as ApiClient
    const client = new QueryClient()
    render(<I18nProvider><QueryClientProvider client={client}><LocationContext.Provider value={new Map([['s', location]])}>
        {board ? <DeviceBoard api={api} sessions={[{ id: 's', metadata: { name: 'Example' } } as SessionSummary]} />
            : <HandoffDialog title="Example" api={api} loc={location} close={vi.fn()} />}
    </LocationContext.Provider></QueryClientProvider></I18nProvider>)
    return api
}

describe('devices and handoff', () => {
    it('requires closure confirmation before returning a guided session', async () => {
        const api = setup({ ...loc, active: false, guided: true, phase: 'released', resume: {
            command: 'codex resume thread', directory: '/lab'
        } })
        expect(screen.getByText('codex resume thread')).toBeTruthy()
        const back = screen.getByRole('button', { name: 'Bring back to HAPI' })
        fireEvent.click(back)
        expect(api.nativeHandoff).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole('checkbox'))
        fireEvent.click(back)
        await waitFor(() => expect(api.nativeHandoff).toHaveBeenCalledWith('s', 'return'))
    })
    it('shows the native app and Tailscale machine before confirming', async () => {
        const api = setup(loc, true)
        fireEvent.click(screen.getByText('Chat devices'))
        fireEvent.click(screen.getByText('Example'))
        expect(screen.getByText('Codex · macbook-pro')).toBeTruthy()
        expect(api.nativeHandoff).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole('button', { name: 'Send back to Codex' }))
        await waitFor(() => expect(api.nativeHandoff).toHaveBeenCalledWith('s', 'send'))
    })
    it('only lets a busy user defer release', async () => {
        const api = setup({ ...loc, busy: true })
        expect(screen.getByRole('button', { name: 'Send back to Codex' }).hasAttribute('disabled')).toBe(true)
        fireEvent.click(screen.getByText('Send back when finished'))
        await waitFor(() => expect(api.nativeHandoff).toHaveBeenCalledWith('s', 'when-idle'))
    })
    it('waits for a loaded thread and stops on cancellation or a different failure', async () => {
        const held = { code: 'native_thread_loaded' }
        const control = new AbortController()
        const attempt = vi.fn().mockRejectedValueOnce(held).mockResolvedValueOnce('returned')
        await expect(waitForCodexReturn(attempt, control.signal, vi.fn(), 1)).resolves.toBe('returned')
        expect(attempt).toHaveBeenCalledTimes(2)
        const lost = vi.fn().mockRejectedValue(new Error('Device offline'))
        await expect(waitForCodexReturn(lost, control.signal, vi.fn(), 1)).rejects.toThrow('offline')
        expect(lost).toHaveBeenCalledTimes(1)
        const blocked = vi.fn().mockRejectedValue(held)
        await waitForCodexReturn(blocked, control.signal, () => queueMicrotask(() => control.abort()), 1000)
        expect(blocked).toHaveBeenCalledTimes(1)
    })
    it('uses the same session when returning from the device', async () => {
        const api = setup({ ...loc, active: false, phase: 'opened' })
        fireEvent.click(screen.getByRole('button', { name: 'Bring back to HAPI' }))
        await waitFor(() => expect(api.nativeHandoff).toHaveBeenCalledWith('s', 'return'))
    })
})
