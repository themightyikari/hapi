import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildAgentThreads } from '@/chat/agentThreads'
import { reduceTimeline } from '@/chat/reducerTimeline'
import type { TracedMessage } from '@/chat/tracer'
import type { ToolCallBlock } from '@/chat/types'
import { en } from '@/lib/locales'
import { I18nContext } from '@/lib/i18n-context'
import { AgentThreads } from './AgentThreads'

afterEach(cleanup)

function tool(id: string, name: string, state: ToolCallBlock['tool']['state'], input = {}, result?: unknown): ToolCallBlock {
    return { id, kind: 'tool-call', createdAt: 100, localId: null, children: [],
        tool: { id, name, state, input, result, createdAt: 100, startedAt: 100,
            completedAt: state === 'completed' ? 500 : null, description: null, execStartedAt: null, execCompletedAt: null } }
}

function reduce(messages: TracedMessage[]) {
    return reduceTimeline(messages, { permissionsById: new Map(), groups: new Map(), consumedGroupIds: new Set(),
        titleChangesByToolUseId: new Map(), emittedTitleChangeToolUseIds: new Set() }).blocks
}

function view(props: Parameters<typeof AgentThreads>[0]) {
    return <I18nContext.Provider value={{ locale: 'en', setLocale: vi.fn(), t: key => (en as Record<string, string>)[key] ?? key }}>
        <AgentThreads {...props}/>
    </I18nContext.Provider>
}

describe('chat subagents', () => {
    it('opens on an empty archived chat and can fetch previous pages without sending messages', async () => {
        const loadOlder = vi.fn().mockResolvedValue({ kind: 'failed' })
        render(view({ blocks: [], active: false, loadOlder }))
        fireEvent.click(screen.getByRole('button', { name: /Subagents/ }))
        expect(screen.getByText(/No subagents/)).toBeTruthy()
        fireEvent.click(screen.getByText('Load earlier'))
        expect(await screen.findByRole('alert')).toBeTruthy()
        expect(loadOlder).toHaveBeenCalledWith()
    })

    it('tracks live Codex and DeepSeek child events through completion without switching the open thread', () => {
        const event = (id: string, content: { type: string } & Record<string, unknown>): TracedMessage => ({
            id, localId: null, createdAt: 1_700_000_000_000, role: 'event', isSidechain: false,
            content: { cardId: 'card', agentId: 'child', ...content }
        })
        const events = [
            event('a', { type: 'agent-run-start', summary: 'Inspect API', input: { message: 'Review all routes' } }),
            event('b', { type: 'agent-run-trace', message: { type: 'message', message: 'I found two routes.' } })
        ]
        const other = tool('other', 'Agent', 'running', { description: 'Another job' })
        const { rerender } = render(view({ blocks: [other, ...reduce(events)], active: true }))
        fireEvent.click(screen.getByRole('button', { name: /Subagents/ }))
        expect(screen.getByText('Review all routes')).toBeTruthy()
        expect(screen.getByText('I found two routes.')).toBeTruthy()
        events.push(event('c', { type: 'agent-run-update', status: 'completed', result: 'Routes checked.' }))
        rerender(view({ blocks: [other, ...reduce(events)], active: true }))
        const body = within(screen.getByRole('region', { name: 'Inspect API' }))
        expect(body.getByText('Routes checked.')).toBeTruthy()
        expect(body.getByRole('status').textContent).toContain('Finished')
        expect(body.getByRole('time')).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: /Another job/ }))
        expect(screen.queryByText('Routes checked.')).toBeNull()
    })

    it('shows the entire projected collaboration response even when no individual child trace is delivered', () => {
        const summary = 'Verified. '.repeat(50).trim()
        const blocks = reduce([{ id: 'update', localId: null, role: 'event', createdAt: 100, isSidechain: false,
            content: { type: 'agent-run-update', agentId: 'agent', status: 'completed', summary,
                input: { type: 'collabAgentToolCall', prompt: 'Check the build' } } }])
        expect(buildAgentThreads(blocks, false)).toMatchObject([{ title: 'Check the build', state: 'completed', result: summary }])
    })

    it('keeps the Claude background receipt separate from its completion notification', () => {
        const launch = tool('call', 'Task', 'completed', { run_in_background: true }, { status: 'async_launched', agentId: 'task' })
        expect(buildAgentThreads([launch], true)[0]).toMatchObject({ state: 'unknown', endedAt: null })
        const notice = reduce([{ id: 'notice', localId: null, createdAt: 800, role: 'agent', isSidechain: true,
            content: [{ type: 'sidechain', uuid: 'n', prompt: '<task-notification><task-id>task</task-id><status>completed</status><summary>Done</summary><result>Verified</result></task-notification>' }]
        } as TracedMessage])
        expect(buildAgentThreads([launch, ...notice], false)[0]).toMatchObject({ state: 'completed', endedAt: 800, result: 'Verified' })
    })

    it('distinguishes raw spawns from wait results and deduplicates native agent records', () => {
        const spawn = tool('s', 'spawn_agent', 'completed', { message: 'Run tests' }, { agent_id: 'x' })
        const wait = tool('w', 'wait_agent', 'completed', {}, { status: { x: { completed: 'Passed' } } })
        const native = tool('n', 'CodexAgent', 'completed', { agentId: 'x' }, 'Passed')
        expect(buildAgentThreads([spawn], true)[0].state).toBe('unknown')
        expect(buildAgentThreads([spawn, wait], true)).toMatchObject([{ state: 'completed', result: 'Passed' }])
        expect(buildAgentThreads([spawn, wait, native], true)).toHaveLength(1)
    })

    it('tracks nested calls and keeps ordinary commands and stale runs out of live counts', () => {
        const parent = tool('parent', 'Agent:review', 'completed')
        parent.children = [tool('1', 'Subagent', 'pending'), tool('2', 'Task', 'error'), tool('3', 'Bash', 'running')]
        expect(buildAgentThreads([parent], true).map(t => t.state)).toEqual(['waiting', 'error', 'completed'])
        expect(buildAgentThreads([parent], false).map(t => t.state)).toEqual(['error', 'unknown', 'completed'])
    })
})
