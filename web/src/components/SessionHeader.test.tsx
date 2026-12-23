import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@/types/api'
import type { ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider, useToast } from '@/lib/toast-context'
import { resolveSessionHeaderMachineLabel, SessionHeader } from './SessionHeader'

afterEach(() => {
    cleanup()
    localStorage.clear()
})

function ToastMessages() {
    const { toasts } = useToast()
    return <>{toasts.map((toast) => <div key={toast.id}>{toast.title}: {toast.body}</div>)}</>
}

function baseSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'session-1',
        namespace: 'default',
        seq: 0,
        createdAt: 0,
        updatedAt: 0,
        active: true,
        activeAt: 0,
        metadata: { flavor: 'codex', path: '/repo', host: 'machine' },
        metadataVersion: 0,
        agentState: null,
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: 0,
        model: null,
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        ...overrides
    }
}

function renderHeader(session: Session, extra?: { serviceTier?: string | null; titleSuggestionAvailable?: boolean }) {
    return render(
        <QueryClientProvider client={new QueryClient()}>
            <ToastProvider>
                <I18nProvider>
                    <SessionHeader
                        session={session}
                        serviceTier={extra?.serviceTier}
                        titleSuggestionAvailable={extra?.titleSuggestionAvailable}
                        onBack={vi.fn()}
                        api={null}
                    />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

function renderHeaderWithApi(session: Session, api: ApiClient) {
    return render(
        <QueryClientProvider client={new QueryClient()}>
            <ToastProvider>
                <I18nProvider>
                    <SessionHeader session={session} onBack={vi.fn()} api={api} />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

describe('resolveSessionHeaderMachineLabel', () => {
    it('prefers cached/display labels, then host, then short machine id', () => {
        expect(resolveSessionHeaderMachineLabel(
            baseSession({ metadata: { flavor: 'cursor', path: '/r', host: 'host.local', machineId: 'abc123456789' } }),
            { abc123456789: 'Workstation' }
        )).toBe('Workstation')

        expect(resolveSessionHeaderMachineLabel(
            baseSession({ metadata: { flavor: 'cursor', path: '/r', host: 'host.local', machineId: 'abc123456789' } }),
            {}
        )).toBe('host.local')

        expect(resolveSessionHeaderMachineLabel(
            baseSession({ metadata: { flavor: 'cursor', path: '/r', host: '', machineId: 'abc123456789' } }),
            {}
        )).toBe('abc12345')

        expect(resolveSessionHeaderMachineLabel(
            baseSession({ metadata: { flavor: 'cursor', path: '/r', host: '' } }),
            {}
        )).toBeNull()
    })
})

describe('SessionHeader', () => {
    it('shows only the Font button until opened, then dismisses the controls on Escape', async () => {
        renderHeader(baseSession())
        const font = screen.getByRole('button', { name: 'Font' })
        expect(screen.queryByRole('slider')).toBeNull()
        fireEvent.click(font)
        expect(await screen.findByRole('dialog', { name: 'Reading settings' })).toBeVisible()
        for (const name of ['Chat text', 'Chat list', 'Chat list spacing', 'Interface size', 'Code size', 'Message spacing', 'Line spacing', 'Reading width']) {
            expect(screen.getByRole('slider', { name })).toBeVisible()
        }
        expect(screen.getByRole('button', { name: 'Serif' })).toBeVisible()
        fireEvent.keyDown(document, { key: 'Escape' })
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        expect(screen.queryByRole('slider')).toBeNull()
        expect(font).toHaveAttribute('aria-expanded', 'false')
    })

    it.each(['codex', 'claude', 'dsh'] as const)('offers Reopen directly on inactive %s chats', async flavor => {
        const session = baseSession({ active: false, metadata: { flavor, path: '/repo', host: 'Mac' } })
        const api = {
            getMachines: async () => ({ machines: [] }), getScratchlist: async () => ({ entries: [] }),
            reopenSession: vi.fn().mockResolvedValue({ sessionId: session.id })
        } as unknown as ApiClient
        render(<QueryClientProvider client={new QueryClient()}><ToastProvider><I18nProvider>
            <SessionHeader session={session} onBack={vi.fn()} api={api} canReopen />
        </I18nProvider></ToastProvider></QueryClientProvider>)
        fireEvent.click(screen.getByRole('button', { name: 'Reopen' }))
        await waitFor(() => expect(api.reopenSession).toHaveBeenCalledWith(session.id))
    })
    it.each([true, false])('offers one confirmed action for an older Codex worker (active=%s)', async active => {
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [{ id: 'mac', active: true,
                metadata: { host: 'Mac', capabilities: ['deepseek-fork-v1'] } }] }),
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] }),
            forkToDeepSeek: vi.fn().mockResolvedValue({ sessionId: 'copy' })
        } as unknown as ApiClient
        renderHeaderWithApi(baseSession({ active, metadata: {
            flavor: 'codex', path: '/repo', host: 'Mac', machineId: 'mac', codexSessionId: 'native',
            capabilities: { conversationHistory: { forkCurrent: true, forkAtMessage: true, rewindToMessage: false } }
        } }), api)
        fireEvent.click(screen.getByRole('button', { name: /More/ }))
        fireEvent.click(await screen.findByRole('menuitem', { name: /Fork with DeepSeek/ }))
        expect(api.forkToDeepSeek).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole('button', { name: active ? 'Create fork' : 'Reopen and fork' }))
        await waitFor(() => expect(api.forkToDeepSeek).toHaveBeenCalledWith('session-1', !active, expect.any(Function)))
    })
    it('starts a searchable copy without reopening a closed source and reports measured progress', async () => {
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [{ id: 'mac', active: true,
                metadata: { host: 'Mac', capabilities: ['deepseek-fork-v1','deepseek-archive-v1'] } }] }),
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] }),
            forkToDeepSeek: vi.fn((_id, _reopen, report) => new Promise(() => {
                report({ phase: 'catalog', done: 250, total: 1000, records: 320 })
            }))
        } as unknown as ApiClient
        renderHeaderWithApi(baseSession({ active: false, metadata: {
            flavor: 'codex', path: '/repo', host: 'Mac', machineId: 'mac', codexSessionId: 'native'
        } }), api)
        fireEvent.click(screen.getByRole('button', { name: /More/ }))
        fireEvent.click(await screen.findByRole('menuitem', { name: /Fork with DeepSeek/ }))
        fireEvent.click(screen.getByRole('checkbox', { name: /Searchable archive/ }))
        fireEvent.click(screen.getByRole('button', { name: 'Create archive copy' }))
        expect(api.forkToDeepSeek).toHaveBeenCalledWith('session-1', false, expect.any(Function), true)
        expect(screen.getByRole('progressbar').getAttribute('aria-valuetext')).toContain('25%')
        expect(screen.getByText(/320 searchable entries/)).toBeTruthy()
    })
    it('shows the actual fork phase, count and failure without starting a second copy', async () => {
        let reject!: (error: Error) => void
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] }),
            forkToDeepSeek: vi.fn((_id, _reopen, report) => new Promise((_resolve, fail) => {
                reject = fail
                report({ phase: 'verifying', turns: 12, total: 36 })
            }))
        } as unknown as ApiClient
        renderHeaderWithApi(baseSession({ metadata: {
            flavor: 'codex', path: '/repo', host: 'test', capabilities: { deepSeekFork: true }
        } }), api)
        fireEvent.click(screen.getByRole('button', { name: /More/ }))
        fireEvent.click(screen.getByRole('menuitem', { name: /Fork with DeepSeek/ }))
        fireEvent.click(screen.getByRole('button', { name: 'Create fork' }))
        expect(screen.getByRole('progressbar').getAttribute('aria-valuetext')).toContain('Step 4')
        expect(screen.getByText(/12 of 36 turns verified/)).toBeTruthy()
        fireEvent.click(screen.getAllByRole('button', { name: /Close/ })[0])
        fireEvent.click(screen.getByRole('button', { name: /DeepSeek · Verifying/ }))
        expect(screen.getByText(/12 of 36 turns verified/)).toBeTruthy()
        await act(async () => reject(new Error('Compacted history')))
        expect(screen.queryByRole('progressbar')).toBeNull()
        expect(screen.getByText('Compacted history')).toBeTruthy()
        expect(api.forkToDeepSeek).toHaveBeenCalledTimes(1)
    })
    it('requires confirmation before requesting the separate DeepSeek child', async () => {
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] }),
            forkToDeepSeek: vi.fn().mockResolvedValue({ sessionId: 'copy' })
        } as unknown as ApiClient
        renderHeaderWithApi(baseSession({ active: true, metadata: {
            flavor: 'codex', path: '/repo', host: 'test', capabilities: { deepSeekFork: true }
        } }), api)
        fireEvent.click(screen.getByRole('button', { name: /More/ }))
        fireEvent.click(screen.getByRole('menuitem', { name: /Fork with DeepSeek/ }))
        expect(api.forkToDeepSeek).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole('button', { name: 'Create fork' }))
        await waitFor(() => expect(api.forkToDeepSeek).toHaveBeenCalledWith('session-1', false, expect.any(Function)))
    })
    it('does not offer manual Codex sync while the HAPI session is active', () => {
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] }),
            syncCodexSession: vi.fn()
        } as unknown as ApiClient

        renderHeaderWithApi(baseSession({
            active: true,
            metadata: { flavor: 'codex', path: '/repo', host: 'machine', codexSessionId: 'codex-thread-1' }
        }), api)

        fireEvent.click(screen.getByRole('button', { name: /More/ }))
        expect(screen.queryByRole('menuitem', { name: /Sync Codex/ })).toBeNull()
    })

    it('keeps manual Codex sync available for an inactive imported thread', () => {
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] }),
            syncCodexSession: vi.fn()
        } as unknown as ApiClient

        renderHeaderWithApi(baseSession({
            active: false,
            metadata: { flavor: 'codex', path: '/repo', host: 'machine', codexSessionId: 'codex-thread-1' }
        }), api)

        fireEvent.click(screen.getByRole('button', { name: /More/ }))
        expect(screen.getByRole('menuitem', { name: /Sync session/ })).toBeInTheDocument()
    })

    it('hides title generation when the Hub does not advertise the capability', () => {
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] })
        } as unknown as ApiClient

        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession()}
                            onBack={vi.fn()}
                            api={api}
                            titleSuggestionAvailable={false}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByTitle('More actions'))
        fireEvent.click(screen.getByRole('menuitem', { name: /Rename/ }))

        expect(screen.queryByRole('button', { name: 'Generate' })).not.toBeInTheDocument()
    })

    it('manually syncs an inactive Pi session through its owning machine', async () => {
        const importPiSessions = vi.fn().mockResolvedValue({
            success: true,
            results: [{ piSessionId: 'pi-native-1', hapiSessionId: 'session-1', action: 'updated', appended: 2 }]
        })
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            importPiSessions
        } as unknown as import('@/api/client').ApiClient
        const queryClient = new QueryClient()
        const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined)
        render(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession({
                                active: false,
                                metadata: {
                                    flavor: 'pi',
                                    path: '/repo',
                                    host: 'machine',
                                    machineId: 'machine-1',
                                    piSessionId: 'pi-native-1'
                                }
                            })}
                            onBack={vi.fn()}
                            api={api}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByRole('button', { name: /More/ }))
        fireEvent.click(screen.getByRole('menuitem', { name: /Sync session/ }))

        await waitFor(() => expect(importPiSessions).toHaveBeenCalledWith({
            sessionIds: ['pi-native-1'],
            cwd: '/repo',
            machineId: 'machine-1'
        }))
        expect(invalidateQueries).toHaveBeenCalledTimes(3)
    })

    it('does not offer manual Pi sync while the HAPI session is active', () => {
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            importPiSessions: vi.fn()
        } as unknown as import('@/api/client').ApiClient
        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession({
                                active: true,
                                metadata: { flavor: 'pi', path: '/repo', host: 'machine', machineId: 'machine-1', piSessionId: 'pi-native-1' }
                            })}
                            onBack={vi.fn()}
                            api={api}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByRole('button', { name: /More/ }))
        expect(screen.queryByRole('menuitem', { name: /Sync session/ })).toBeNull()
    })

    it('renders and toggles the agent terminal control', () => {
        const onToggleTerminal = vi.fn()
        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession({ metadata: { flavor: 'agy', path: '/repo', host: 'machine' } })}
                            onBack={vi.fn()}
                            onToggleTerminal={onToggleTerminal}
                            terminalActive
                            api={null}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        const terminal = screen.getByRole('button', { name: 'Terminal' })
        expect(terminal).toHaveAttribute('aria-pressed', 'true')
        terminal.click()
        expect(onToggleTerminal).toHaveBeenCalledOnce()
    })

    it('shows an inherited catalog-default Fast tier', () => {
        renderHeader(baseSession(), { serviceTier: 'priority' })
        expect(screen.getByText('fast')).toBeInTheDocument()
        expect(screen.queryByText('effort default')).not.toBeInTheDocument()
    })

    it('shows Pi ordinary effort as effort metadata', () => {
        localStorage.setItem('hapi-session-header-metadata', JSON.stringify({ showLabels: true }))
        renderHeader(baseSession({
            metadata: { flavor: 'pi', path: '/repo', host: 'machine' },
            modelReasoningEffort: null,
            effort: 'max'
        }))

        expect(screen.getByTestId('session-header-reasoning')).toHaveTextContent('effort max')
    })

    it('uses model reasoning effort for Codex and ordinary effort for Claude', () => {
        localStorage.setItem('hapi-session-header-metadata', JSON.stringify({ showLabels: true }))
        const { rerender } = renderHeader(baseSession({
            modelReasoningEffort: 'xhigh',
            effort: 'max'
        }))

        expect(screen.getByTestId('session-header-reasoning')).toHaveTextContent('effort xhigh')

        rerender(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession({
                                metadata: { flavor: 'claude', path: '/repo', host: 'machine' },
                                modelReasoningEffort: null,
                                effort: 'max'
                            })}
                            onBack={vi.fn()}
                            api={null}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        expect(screen.getByTestId('session-header-reasoning')).toHaveTextContent('effort max')
    })

    it('hides Pi reasoning metadata when the header reasoning setting is disabled', () => {
        localStorage.setItem('hapi-session-header-metadata', JSON.stringify({ reasoning: false }))
        renderHeader(baseSession({
            metadata: { flavor: 'pi', path: '/repo', host: 'machine' },
            effort: 'max'
        }))

        expect(screen.queryByTestId('session-header-reasoning')).not.toBeInTheDocument()
    })

    it('shows machine label and relative last-active age in the meta row', () => {
        const fiveMinutesAgo = Date.now() - 5 * 60_000
        renderHeader(baseSession({
            activeAt: fiveMinutesAgo,
            updatedAt: fiveMinutesAgo,
            metadata: {
                flavor: 'cursor',
                path: '/home/heavygee/coding/hapi',
                host: 'oos-linux',
                machineId: 'machine-deadbeef'
            }
        }))

        expect(screen.getByTestId('session-header-machine')).toHaveTextContent(/oos-linux/)
        expect(screen.getByTestId('session-header-age')).toHaveTextContent(/5m ago|5分钟前/)
    })

    it('shows the project label from the worktree base path separately from its branch', () => {
        renderHeader(baseSession({
            metadata: {
                flavor: 'cursor',
                path: '/home/user/coding/hapi-worktrees/fix-resume',
                host: 'machine',
                worktree: {
                    basePath: '/home/user/coding/hapi',
                    branch: 'fix/resume',
                    name: 'fix-resume',
                    worktreePath: '/home/user/coding/hapi-worktrees/fix-resume'
                }
            }
        }))

        expect(screen.getByTestId('session-header-project')).toHaveTextContent(/^coding\/hapi$/)
        expect(screen.getByText('fix/resume')).toBeInTheDocument()
    })

    it('hides the project label when its display setting is disabled', () => {
        localStorage.setItem('hapi-session-header-metadata', JSON.stringify({ project: false }))
        renderHeader(baseSession({ metadata: { flavor: 'cursor', path: '/home/user/coding/hapi', host: 'machine' } }))

        expect(screen.queryByTestId('session-header-project')).not.toBeInTheDocument()
    })

    it('advances relative age on the minute tick without a session prop change', () => {
        vi.useFakeTimers()
        const now = new Date('2026-07-29T16:00:00.000Z')
        vi.setSystemTime(now)

        try {
            renderHeader(baseSession({
                activeAt: now.getTime() - 30_000,
                updatedAt: now.getTime() - 30_000,
                metadata: { flavor: 'cursor', path: '/r', host: 'host.local' }
            }))

            expect(screen.getByTestId('session-header-age')).toHaveTextContent(/just now|刚刚/)

            act(() => {
                vi.advanceTimersByTime(60_000)
            })

            expect(screen.getByTestId('session-header-age')).toHaveTextContent(/1m ago|1分钟前/)
        } finally {
            vi.useRealTimers()
        }
    })

    it('anchors the action menu to the center of the More actions trigger', () => {
        renderHeader(baseSession())

        const moreButton = screen.getByTitle('More actions')
        const getBoundingClientRect = vi.spyOn(moreButton, 'getBoundingClientRect').mockReturnValue({
            bottom: 64,
            height: 32,
            left: 100,
            right: 132,
            top: 32,
            width: 32,
            x: 100,
            y: 32,
            toJSON: () => ({})
        } as DOMRect)

        try {
            fireEvent.click(moreButton)

            expect(screen.getByRole('menu').parentElement).toHaveStyle({ left: '116px' })
        } finally {
            getBoundingClientRect.mockRestore()
        }
    })

    it('toggles pin state from the header action menu', async () => {
        const setSessionPinMode = vi.fn().mockResolvedValue(undefined)
        const api = {
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] }),
            setSessionPinMode
        } as unknown as ApiClient
        const session: Session = {
            id: 'session-pin',
            namespace: 'default',
            seq: 0,
            createdAt: 0,
            updatedAt: 0,
            active: false,
            activeAt: 0,
            metadata: { flavor: 'codex', path: '/repo', host: 'machine' },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            thinking: false,
            thinkingAt: 0,
            model: null,
            modelReasoningEffort: null,
            effort: null,
            serviceTier: null,
            pinned: false,
            globalPinned: false
        }

        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader session={session} onBack={vi.fn()} api={api} />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByTitle('More actions'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Pin globally' }))

        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('session-pin', 'global'))
    })

    it('shows an error toast when toggling the pin fails', async () => {
        const api = {
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] }),
            setSessionPinMode: vi.fn().mockRejectedValue(new Error('Network unavailable'))
        } as unknown as ApiClient

        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader session={baseSession({ pinned: false })} onBack={vi.fn()} api={api} />
                        <ToastMessages />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByTitle('More actions'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Pin in project' }))

        expect(await screen.findByText('Could not update pin: Network unavailable')).toBeInTheDocument()
    })
})
