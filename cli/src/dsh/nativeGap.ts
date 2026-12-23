import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ApiSessionClient } from '@/api/apiSession'
import { configuration } from '@/configuration'
import { gapFile, markGap, finishGap } from '../codex/shared/nativeGap'
import { ownedDshTranscript } from '../modules/common/localSessions/sources/dsh'
import type { LocalTranscriptMessage } from '@hapi/protocol/localTranscript'

const directory = () => join(configuration.happyHomeDir, 'dsh-handoffs')

function checkpoint(rows: LocalTranscriptMessage[]) {
    return rows.length + ':' + createHash('sha256').update(JSON.stringify(rows)).digest('hex')
}

export async function checkpointDsh(sid: string, cwd: string, id: string) {
    const rows = await ownedDshTranscript(id, cwd)
    await markGap(directory(), sid, id, checkpoint(rows))
}

type Output = Pick<ApiSessionClient, 'sessionId' | 'sendUserMessage' | 'sendAgentMessage' | 'flush'>

export async function replayDsh(session: Output, cwd: string, id: string) {
    const file = gapFile(directory(), session.sessionId, id)
    const saved = await readFile(file, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error
        return undefined
    })
    if (saved === undefined) return
    const rows = await ownedDshTranscript(id, cwd)
    const count = Number(saved.split(':')[0])
    if (!Number.isSafeInteger(count) || count <= 0 || count > rows.length || checkpoint(rows.slice(0, count)) !== saved) {
        throw new Error('The DSH transcript changed since release. Review the original session.')
    }
    // Stable IDs and CLI origin keep historic user messages out of the work queue.
    for (const { id: localId, content } of rows.slice(count)) {
        if (content.role === 'user') session.sendUserMessage(content.content.text, undefined, localId)
        else session.sendAgentMessage(content.content.data, localId)
    }
    if (!await session.flush({ timeoutMs: 15000 })) throw new Error('Could not confirm DSH transcript replay')
    await finishGap(file)
}
