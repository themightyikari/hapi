import {
    AssistantRuntimeProvider,
    type ChatModelAdapter,
    useLocalRuntime,
} from '@assistant-ui/react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps, Ref } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { HappyComposer } from './HappyComposer'

vi.mock('@/components/AssistantChat/ComposerButtons', () => ({
    ComposerButtons: (props: {
        expanded: boolean
        onExpandedToggle: () => void
        showSettingsButton: boolean
        settingsButtonRef?: Ref<HTMLButtonElement>
        onSettingsToggle: () => void
    }) => (
        <div>
            <button
                type="button"
                aria-label={props.expanded ? 'Collapse message editor' : 'Expand message editor'}
                onClick={props.onExpandedToggle}
            />
            {props.showSettingsButton ? (
                <button
                    ref={props.settingsButtonRef}
                    type="button"
                    aria-label="Composer settings"
                    onClick={props.onSettingsToggle}
                />
            ) : null}
        </div>
    ),
    UnifiedButton: () => null,
    DictationButton: () => null,
    isComposerPrimaryFillHeight: () => true,
}))

vi.mock('@/hooks/useComposerDraft', () => ({
    useComposerDraft: () => ({ sessionId: undefined, complete: true, restoredAny: false, hasStoredAttachments: false }),
}))
vi.mock('@/hooks/usePlatform', () => ({
    usePlatform: () => ({
        isTelegram: false,
        isTouch: false,
        haptic: {
            impact: () => {},
            notification: () => {},
            selection: () => {},
        },
    }),
}))
vi.mock('@/hooks/usePWAInstall', () => ({
    usePWAInstall: () => ({
        installState: 'idle',
        canInstall: false,
        canInstallIOS: false,
        isStandalone: false,
        isIOS: false,
        promptInstall: async () => false,
        dismissInstall: () => {},
    }),
}))
vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({
        t: (key: string) => key === 'misc.typeAMessage' ? 'Type a message' : key,
    }),
}))

const adapter: ChatModelAdapter = {
    async *run() {},
}

function TestRuntime(props: { withSettings?: boolean; composer?: ComponentProps<typeof HappyComposer> }) {
    const runtime = useLocalRuntime(adapter)
    return (
        <AssistantRuntimeProvider runtime={runtime}>
            <HappyComposer
                agentFlavor={props.withSettings ? 'claude' : undefined}
                onPermissionModeChange={props.withSettings ? () => {} : undefined}
                {...props.composer}
            />
            {props.withSettings ? (
                <button
                    type="button"
                    aria-label="Outside action"
                    onPointerDown={(event) => event.stopPropagation()}
                />
            ) : null}
        </AssistantRuntimeProvider>
    )
}

describe('HappyComposer plain-text expansion', () => {
    beforeEach(() => {
        localStorage.clear()
        localStorage.setItem('hapi.composer.richMentions', '0')
    })

    it.each([
        ['claude', 'claude-sonnet-4', 'Accept Edits', 'acceptEdits'],
        ['codex', 'gpt-5', 'Read Only', 'read-only'],
        ['codex', 'DeepSeek-V4.1-Flash-1214', 'Read Only', 'read-only']
    ] as const)('opens the %s approval catalog directly for %s and restores keyboard focus', (agentFlavor, model, label, mode) => {
        const change = vi.fn()
        render(<TestRuntime composer={{ agentFlavor, model, onPermissionModeChange: change, onModelChange: vi.fn() }} />)
        const trigger = screen.getByRole('button', { name: 'Approvals · Default' })
        fireEvent.click(trigger)
        expect(trigger).toHaveAttribute('aria-expanded', 'true')
        expect(screen.queryByText('misc.model')).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Default' })).toHaveAttribute('aria-pressed', 'true')
        fireEvent.keyDown(window, { key: 'Escape' })
        expect(trigger).toHaveFocus()
        expect(change).not.toHaveBeenCalled()
        fireEvent.click(trigger)
        fireEvent.click(screen.getByRole('button', { name: label }))
        expect(change).toHaveBeenCalledExactlyOnceWith(mode)
    })

    it.each([['claude', 'auto', 'plan'], ['codex', 'autoReview', 'default']] as const)(
        'does not cycle into full access in %s', (agentFlavor, permissionMode, next) => {
            const change = vi.fn()
            render(<TestRuntime composer={{ agentFlavor, permissionMode, onPermissionModeChange: change }} />)
            fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Tab', shiftKey: true })
            expect(change).toHaveBeenCalledExactlyOnceWith(next)
        })

    it('distinguishes offline DSH from Codex settings saved for resume', () => {
        const change = vi.fn()
        const composer = { active: false, allowSendWhenInactive: true, onPermissionModeChange: change }
        const view = render(<TestRuntime composer={{ ...composer, agentFlavor: 'dsh', permissionMode: 'default' }} />)
        fireEvent.click(screen.getByRole('button', { name: /Approvals/ }))
        expect(screen.getByText(/Resume this DSH chat/)).toBeInTheDocument()
        expect(screen.queryByText('Safe Yolo')).not.toBeInTheDocument()
        view.rerender(<TestRuntime composer={{ ...composer, agentFlavor: 'codex' }} />)
        expect(screen.getByText(/when this chat resumes/)).toBeInTheDocument()
        fireEvent.click(screen.getByText('Read Only'))
        expect(change).toHaveBeenCalledExactlyOnceWith('read-only')
    })

    it('shows all DSH profiles during work and queues the selected sandbox against the advertised revision', async () => {
        const change = vi.fn()
        render(<TestRuntime composer={{
            active: true, thinking: true, agentFlavor: 'dsh', permissionMode: 'default',
            agentState: { dshPermissions: { revision: 'test1', current: { mode: 'default' }, phase: 'ready', pending: null } },
            onDshPermissionChange: change
        }} />)
        fireEvent.click(screen.getByRole('button', { name: 'Approvals · Default' }))
        for (const name of ['Ask Always', 'Default', 'Read Only', 'Auto Edit', 'Safe YOLO', 'Full YOLO', 'Custom']) {
            expect(screen.getByRole('button', { name })).toBeEnabled()
        }
        fireEvent.click(screen.getByText('Read Only'))
        fireEvent.click(screen.getByText('Apply when idle'))
        expect(change).toHaveBeenCalledWith({ revision: 'test1', policy: { mode: 'read-only' } })
        await screen.findByText('Apply when idle')
    })

    it('offers explicit, reversible DSH approvals without a full-access or keyboard toggle', () => {
        const change = vi.fn()
        const composer = { agentFlavor: 'dsh', onPermissionModeChange: change }
        const view = render(<TestRuntime composer={{ ...composer, permissionMode: 'default' }} />)
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Tab', shiftKey: true })
        expect(change).not.toHaveBeenCalled()
        const open = () => fireEvent.click(screen.getByRole('button', { name: 'Composer settings' }))
        open()
        expect(screen.getByText('misc.dshApprovalHint')).toBeInTheDocument()
        expect(screen.queryByText('Yolo')).not.toBeInTheDocument()
        fireEvent.click(screen.getByText('Safe Yolo'))
        expect(change).toHaveBeenCalledWith('safe-yolo')
        view.rerender(<TestRuntime composer={{ ...composer, permissionMode: 'safe-yolo' }} />)
        open()
        fireEvent.click(screen.getByText('Default'))
        expect(change).toHaveBeenLastCalledWith('default')
    })

    it.each([undefined, 'read-only', 'yolo'] as const)('does not advertise a live DSH switch for %s', (mode) => {
        render(<TestRuntime composer={{ agentFlavor: 'dsh', permissionMode: mode, onPermissionModeChange: vi.fn() }} />)
        fireEvent.click(screen.getByRole('button', { name: /Approvals/ }))
        expect(screen.getByText(/does not offer approval changes/)).toBeInTheDocument()
        expect(screen.queryByText('Safe Yolo')).not.toBeInTheDocument()
    })

    it('preserves draft text and selection across expand and collapse', async () => {
        render(<TestRuntime />)

        const draft = 'A long draft with a selection in the middle that must survive both editor layout changes.'
        const collapsedInput = screen.getByRole('textbox') as HTMLTextAreaElement
        fireEvent.change(collapsedInput, { target: { value: draft } })
        collapsedInput.setSelectionRange(12, 36, 'forward')

        fireEvent.click(screen.getByRole('button', { name: 'Expand message editor' }))

        await waitFor(() => {
            expect(screen.getByRole('button', { name: 'Collapse message editor' })).toBeInTheDocument()
            const expandedInput = screen.getByRole('textbox') as HTMLTextAreaElement
            expect(expandedInput).not.toBe(collapsedInput)
            expect(expandedInput.value).toBe(draft)
            expect(expandedInput.selectionStart).toBe(12)
            expect(expandedInput.selectionEnd).toBe(36)
            expect(expandedInput.selectionDirection).toBe('forward')
            expect(document.activeElement).toBe(expandedInput)
        })

        const expandedInput = screen.getByRole('textbox') as HTMLTextAreaElement
        expandedInput.setSelectionRange(42, 67, 'backward')
        fireEvent.click(screen.getByRole('button', { name: 'Collapse message editor' }))

        await waitFor(() => {
            expect(screen.getByRole('button', { name: 'Expand message editor' })).toBeInTheDocument()
            const nextCollapsedInput = screen.getByRole('textbox') as HTMLTextAreaElement
            expect(nextCollapsedInput).not.toBe(expandedInput)
            expect(nextCollapsedInput.value).toBe(draft)
            expect(nextCollapsedInput.selectionStart).toBe(42)
            expect(nextCollapsedInput.selectionEnd).toBe(67)
            expect(nextCollapsedInput.selectionDirection).toBe('backward')
            expect(document.activeElement).toBe(nextCollapsedInput)
        })
    })

    it('closes settings when clicking outside while preserving inside and trigger interactions', () => {
        render(<TestRuntime withSettings />)

        const settingsButton = screen.getByRole('button', { name: 'Composer settings' })
        fireEvent.click(settingsButton)

        const panelLabel = screen.getByText('misc.permissionMode')
        fireEvent.pointerDown(panelLabel)
        expect(screen.getByText('misc.permissionMode')).toBeInTheDocument()

        fireEvent.pointerDown(settingsButton)
        expect(screen.getByText('misc.permissionMode')).toBeInTheDocument()

        fireEvent.click(settingsButton)
        expect(screen.queryByText('misc.permissionMode')).not.toBeInTheDocument()

        fireEvent.click(settingsButton)
        expect(screen.getByText('misc.permissionMode')).toBeInTheDocument()

        fireEvent.pointerDown(screen.getByRole('textbox'))
        expect(screen.queryByText('misc.permissionMode')).not.toBeInTheDocument()

        fireEvent.click(settingsButton)
        expect(screen.getByText('misc.permissionMode')).toBeInTheDocument()

        fireEvent.pointerDown(screen.getByRole('button', { name: 'Outside action' }))
        expect(screen.queryByText('misc.permissionMode')).not.toBeInTheDocument()
    })
})
