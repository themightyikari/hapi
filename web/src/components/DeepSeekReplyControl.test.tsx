import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { DeepSeekReplyControl } from './DeepSeekReplyControl'

afterEach(cleanup)
it('shows the running request and saves a new limit for the correct chat', async () => {
    const deepSeekReply = vi.fn(async (id: string, tokens?: number) => ({
        tokens: tokens ?? 32768, progress: { phase: 'waiting', elapsed: 65, tokens: 32768 },
        lanes: { active: 2, limit: 3, queued: 1, connections: 2, waiting: 0, warming: false }
    }))
    const client = new QueryClient()
    render(<QueryClientProvider client={client}>
        <DeepSeekReplyControl api={{ deepSeekReply } as unknown as ApiClient} id="fixture" busy />
    </QueryClientProvider>)
    await screen.findByText(/Waiting for Spark · 1:05/)
    await screen.findByText(/HAPI lanes 2\/3 · 1 queued/)
    const picker = screen.getByRole('combobox', { name: /Reply limit/ }) as HTMLSelectElement
    expect(picker.value).toBe('32768')
    expect(Array.from(picker.options, option => option.text)).toEqual(['8K', '16K', '32K', '64K', '128K'])
    fireEvent.change(picker, { target: { value: '131072' } })
    await waitFor(() => expect(deepSeekReply).toHaveBeenCalledWith('fixture', 131072))
    await screen.findByText(/New limit on next request/)
    expect(picker.value).toBe('131072')
    client.clear()
})
