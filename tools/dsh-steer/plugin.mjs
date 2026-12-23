// Cordis overlay for HAPI-launched DSH ACP workers. Keep the original ACP
// implementation in charge of sessions, permissions, tools and cancellation.
import { createRequire } from 'node:module'
import { isAbsolute, join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'

const runtime = process.env.HAPI_DSH_RUNTIME
if (!runtime || !isAbsolute(runtime)) throw new Error('Set HAPI_DSH_RUNTIME to the DSH runtime directory')
const resolve = createRequire(join(runtime, 'package.json')).resolve
const load = id => import(pathToFileURL(resolve(id)).href)
const acp = await load('@deepseek-ai/dsh-acp')
const { createUserMessage } = await load('@deepseek-ai/dsh-llm')
const { ndJsonStream } = await load('@agentclientprotocol/sdk')
export const { name, Config } = acp
export const inject = [...acp.inject, 'permissionPresets', 'sessionProjections']

export function apply(ctx, config) {
    const io = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))
    const writer = io.writable.getWriter()
    const prompts = new Map()
    const exceptions = new Map()
    ctx.on('session/event', (session, event) => {
        if (event.type === 'approval/asked' && event.data.callId &&
            /^escalate sandbox to /i.test(event.data.reason ?? '')) {
            exceptions.set(JSON.stringify([session.header.id, event.data.callId]), event.data)
        }
        if (event.type === 'turn/end') exceptions.clear()
    })
    let initId
    ctx.on('agent/inbox/claimed', ({ agent, message }) => {
        const turn = prompts.get(agent.session.id)
        if (turn && !turn.agent && message.source?.kind === 'user') turn.agent = agent
    })

    async function admitImages(images, modelId) {
        const route = JSON.parse(modelId)
        if (!Array.isArray(route) || route.length !== 2 || !route.every(v => typeof v === 'string' && v)) return
        const store = ctx.get('attachments')
        const info = await ctx.get('llm').resolveModelInfo(...route, AbortSignal.timeout(3000))
        if (!store || !info.inputModalities?.includes('image')) return
        const batch = images.map(({ type, mimeType, data }) => {
            if (type !== 'image' || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mimeType) ||
                typeof data !== 'string' || !data.length) throw new Error('Invalid inline image')
            const bytes = Buffer.from(data, 'base64')
            if (bytes.toString('base64') !== data) throw new Error('Invalid image encoding')
            return { mediaType: mimeType, data: bytes }
        })
        const refs = await store.saveImages(batch)
        if (refs.length === batch.length && refs.every(Boolean)) {
            return refs.map(attachment => ({ type: 'image', attachment }))
        }
    }

    async function steer(params) {
        const { sessionId, localId, text, images, modelId } = params ?? {}
        const turn = prompts.get(sessionId)
        const agent = turn?.agent
        if (!agent || agent.status !== 'running' || ctx.agents.get(agent.id) !== agent ||
            typeof agent.steer !== 'function' || typeof localId !== 'string' || !localId ||
            typeof text !== 'string' || (!text.trim() && !images?.length)) return { accepted: false }
        if (turn.admissions.has(localId)) return { accepted: true }
        const content = text ? [{ type: 'text', text }] : []
        if (images !== undefined) {
            if (!Array.isArray(images) || !images.length) return { accepted: false }
            // Admission cannot have delivered anything yet. Failure here leaves the whole row queued.
            const blocks = await admitImages(images, modelId).catch(() => undefined)
            if (!blocks || prompts.get(sessionId) !== turn || agent.status !== 'running' ||
                ctx.agents.get(agent.id) !== agent) return { accepted: false }
            content.push(...blocks)
        }
        const message = createUserMessage({ content, source: { kind: 'user' } })
        agent.steer(message)
        turn.admissions.add(localId)
        return { accepted: true }
    }

    const readable = io.readable.pipeThrough(new TransformStream({
        async transform(packet, out) {
            const { method, id, params } = packet
            if (method === '_hapi/permission') {
                if (id == null) return
                let result = { applied: false }
                try {
                    const session = ctx.sessions.get(params.sessionId)
                    const preset = process.env.DSH_PERMISSION_MODE || 'workspace-write'
                    if (session && !prompts.size && preset === params.preset &&
                        ['read-only', 'workspace-write', 'danger-full-access'].includes(preset)) {
                        // DSH replays durable sandbox/mode and approval/policy on
                        // resume. Environment defaults alone only affect new chats.
                        ctx.permissionPresets.set(session, preset)
                        await ctx.sessions.flush(session)
                        const state = ctx.sessionProjections.stateOf(session, 'permissions')
                        const approval = preset === 'danger-full-access' ? 'never' : 'ask'
                        result = { applied: ctx.permissionPresets.current(session) === preset &&
                            state.sandbox === preset && state.approval === approval, preset, approval }
                    }
                } catch {
                    result = { applied: false }
                }
                await writer.write({ jsonrpc: '2.0', id, result })
                return
            }
            if (method === '_hapi/steer') {
                if (id == null) return
                let result
                try {
                    result = await steer(params)
                } catch {
                    result = { uncertain: true }
                }
                await writer.write({ jsonrpc: '2.0', id, result })
                return
            }
            if (method === 'initialize') initId = id
            if (method === 'session/prompt' && !prompts.has(params.sessionId)) {
                prompts.set(params.sessionId, { id, admissions: new Set() })
            }
            if (method === 'session/cancel' || method === 'session/close') prompts.delete(params.sessionId)
            out.enqueue(packet)
        }
    }))
    const writable = new WritableStream({
        write(packet) {
            if (packet.method === 'session/request_permission') {
                const { sessionId, toolCall } = packet.params
                const key = JSON.stringify([sessionId, toolCall.toolCallId])
                const exception = exceptions.get(key)
                if (exception) {
                    exceptions.delete(key)
                    toolCall.title = 'Sandbox exception · ' + exception.toolName
                    toolCall.rawInput = { ...toolCall.rawInput, sandboxException: exception.reason }
                }
            }
            if (!packet.method && packet.id != null) {
                if (packet.id === initId && packet.result?.agentCapabilities) {
                    const caps = packet.result.agentCapabilities
                    caps._meta = { ...caps._meta, hapiDshSteer: 1, hapiDshPermission: 1,
                        hapiDshSteerImages: caps.promptCapabilities?.image === true ? 1 : 0 }
                }
                for (const [session, turn] of prompts) {
                    if (packet.id === turn.id) prompts.delete(session)
                }
            }
            return writer.write(packet)
        },
        close: () => writer.close(),
        abort: reason => writer.abort(reason)
    })
    return acp.apply(ctx, { ...config, stream: { readable, writable } })
}
