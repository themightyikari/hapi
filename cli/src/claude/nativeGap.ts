import { readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { ApiSessionClient } from '@/api/apiSession'
import { configuration } from '@/configuration'
import { gapFile, markGap } from '@/codex/shared/nativeGap'
import { readNativeChain } from './conversationHistory'
import { RawJSONLinesSchema } from './types'

const directory = () => join(configuration.happyHomeDir, 'claude-handoffs')

function messages(cwd: string, id: string) {
    return readNativeChain(cwd, id).filter(e => e.type === 'user' || e.type === 'assistant')
}

export async function checkpointClaude(sid: string, cwd: string, id: string) {
    const last = messages(cwd, id).at(-1)?.uuid
    if (typeof last !== 'string') return false
    await markGap(directory(), sid, id, last)
    return true
}

// Only project new native transcript entries. They are history, never work for the agent.
export async function replayClaude(session: Pick<ApiSessionClient, 'sessionId' | 'sendClaudeSessionMessage' | 'flush'>,
    cwd: string, id: string) {
    const file = gapFile(directory(), session.sessionId, id)
    const anchor = await readFile(file, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error
        return undefined
    })
    if (anchor === undefined) return
    const rows = messages(cwd, id)
    const boundary = rows.findIndex(e => e.uuid === anchor)
    if (boundary < 0) throw new Error('Claude transcript changed since handoff. Check the native conversation.')
    const tail = rows.slice(boundary + 1).map(row => RawJSONLinesSchema.parse(row))
    for (const row of tail) session.sendClaudeSessionMessage(row, 'claude-native-' + row.uuid)
    if (tail.length && !await session.flush({ timeoutMs: 15000 })) throw new Error('Could not confirm Claude history replay')
    await unlink(file)
}
