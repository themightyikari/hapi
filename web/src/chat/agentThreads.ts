import { isObject } from '@hapi/protocol'
import { subagentFromBlock, subagentTitle } from './sessionStatus'
import { isSubagentToolName } from './subagentTool'
import type { ChatBlock, ToolCallBlock } from './types'
import {
    parseCodexListAgentsResult, parseCodexSpawnAgentResult, parseCodexWaitAgentResult,
    parseMaybeJsonObject
} from '@/components/ToolCard/codexAgents'
import { getInputStringAny, truncate } from '@/lib/toolInputUtils'

export type AgentThread = {
    block: ToolCallBlock
    title: string
    detail?: string | null
    state: 'running' | 'waiting' | 'completed' | 'error' | 'stopped' | 'unknown'
    endedAt: number | null
    result: unknown
}

function reportedState(status?: string | null): AgentThread['state'] | undefined {
    switch (status?.toLowerCase()) {
        case 'completed': case 'success': case 'done': return 'completed'
        case 'failed': case 'error': case 'errored': return 'error'
        case 'killed': case 'cancelled': case 'canceled': case 'interrupted': case 'shutdown': return 'stopped'
        case 'running': case 'in_progress': return 'running'
        case 'waiting': case 'pending': return 'waiting'
        default: return undefined
    }
}

export function isLiveThread(thread: AgentThread) {
    return thread.state === 'running' || thread.state === 'waiting'
}

// Use the same reduced blocks as the transcript, before concise mode hides tools.
// A spawn receipt says nothing about the outcome of the work it started.
export function buildAgentThreads(blocks: readonly ChatBlock[], live: boolean): AgentThread[] {
    const tools: ToolCallBlock[] = []
    const notices: Extract<ChatBlock, { kind: 'agent-event' }>[] = []
    function visit(items: readonly ChatBlock[]) {
        for (const item of items) {
            if (item.kind === 'agent-event' && item.taskNotice) notices.push(item)
            if (item.kind !== 'tool-call') continue
            tools.push(item)
            visit(item.children)
        }
    }
    visit(blocks)
    const nativeIds = new Set(tools.filter(b => b.tool.name === 'CodexAgent')
        .map(b => getInputStringAny(b.tool.input, ['agentId', 'agent_id'])).filter(Boolean))
    const threads: AgentThread[] = []
    const launches = new Map<string, AgentThread>()
    const background = new Map<string, AgentThread>()
    for (const block of tools) {
        const { tool } = block
        const name = tool.name.trim().toLowerCase()
        if (name === 'wait_agent' || name === 'list_agents') {
            const updates = name === 'wait_agent' ? parseCodexWaitAgentResult(tool.result)?.statuses
                : parseCodexListAgentsResult(tool.result)
            for (const update of updates ?? []) {
                const thread = launches.get(update.agentId)
                const state = reportedState(update.state)
                if (!thread || !state) continue
                thread.state = state
                if (update.text) thread.result = update.text
                thread.endedAt = isLiveThread(thread) ? null : tool.completedAt
            }
            continue
        }
        const spawn = name === 'spawn_agent' || name === 'spawn_subagent'
        const native = name === 'codexagent'
        if (!native && !spawn && !isSubagentToolName(name) && name !== 'subagent' && name !== 'delegate_task') continue
        const receipt = spawn ? parseCodexSpawnAgentResult(tool.result) : null
        if (receipt?.agentId && nativeIds.has(receipt.agentId)) continue
        const info = subagentFromBlock(block)
        const result = !native ? parseMaybeJsonObject(tool.result) : null
        const status = getInputStringAny(native ? tool.input : result, native ? ['agentStatus'] : ['status'])
        const detached = spawn || status === 'async_launched'
            || (!native && isObject(tool.input) && tool.input.run_in_background === true)
        const reported = reportedState(status)
        let state: AgentThread['state'] = info?.state ?? 'running'
        if (reported === 'stopped') state = 'stopped'
        else if (tool.state === 'error') state = 'error'
        else if (tool.state === 'completed') state = reported ?? (detached ? 'unknown' : 'completed')
        else if (tool.state === 'pending' || reported === 'waiting') state = 'waiting'

        // The shared Codex projection puts the child's final message in
        // summary, while its original assignment is in the collaboration item.
        const collaboration = native && isObject(tool.input) && tool.input.type === 'collabAgentToolCall'
        const prompt = collaboration ? getInputStringAny(tool.input, ['prompt', 'message']) : null
        const finalMessage = collaboration && (state === 'completed' || state === 'error')
            ? getInputStringAny(tool.input, ['summary']) : null
        const thread: AgentThread = {
            block, state, title: prompt ? truncate(prompt, 80) : info?.title ?? subagentTitle(block),
            detail: info?.detail,
            endedAt: state === 'completed' || state === 'error' || state === 'stopped' ? tool.completedAt : null,
            result: detached && state === 'unknown' ? undefined : tool.result ?? finalMessage
        }
        threads.push(thread)
        if (spawn) {
            for (const id of [receipt?.agentId, receipt?.taskName, getInputStringAny(tool.input, ['task_name'])]) {
                if (id) launches.set(id, thread)
            }
        } else if (!native) {
            background.set(tool.id, thread)
            const id = getInputStringAny(result, ['agentId', 'task_id', 'taskId'])
            if (id) background.set(id, thread)
        }
    }
    for (const block of notices) {
        if (!block.taskNotice) continue
        const { toolId, taskId, status, result } = block.taskNotice
        const thread = background.get(toolId ?? '') ?? background.get(taskId ?? '')
        const state = reportedState(status)
        if (!thread || !state) continue
        thread.state = state
        thread.endedAt = isLiveThread(thread) ? null : block.createdAt
        thread.result = result ?? (block.event.type === 'message' ? block.event.message : thread.result)
    }
    if (!live) {
        for (const thread of threads) {
            if (isLiveThread(thread)) thread.state = 'unknown'
        }
    }
    return threads.reverse().sort((a, b) => Number(isLiveThread(b)) - Number(isLiveThread(a)))
}
