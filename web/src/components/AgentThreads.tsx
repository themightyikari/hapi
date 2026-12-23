import { useMemo, useState } from 'react'
import { isObject, safeStringify } from '@hapi/protocol'
import { buildAgentThreads, isLiveThread, type AgentThread } from '@/chat/agentThreads'
import type { ChatBlock, ToolCallBlock } from '@/chat/types'
import { getCodexAgentPrompt } from '@/components/ToolCard/codexAgents'
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { useTranslation } from '@/lib/use-translation'
import './agentThreads.css'

const prefix = 'session.status.subagent.'

function Circle({ state }: { state?: AgentThread['state'] }) {
    return <i className="agent-circle" data-state={state} aria-hidden="true">
        {state === 'completed' ? '✓' : state === 'error' ? '!' : state === 'stopped' ? '−' : state === 'unknown' ? '?' : null}
    </i>
}

function output(value: unknown): string {
    if (value == null) return ''
    const content = isObject(value) ? value.content : value
    if (Array.isArray(content) && content.length && content.every(item => isObject(item) && typeof item.text === 'string')) {
        return content.map(item => item.text).join('\n\n')
    }
    return safeStringify(value)
}

function ToolEntry({ block }: { block: ToolCallBlock }) {
    const { t } = useTranslation()
    const [open, setOpen] = useState(false)
    return <details className="agent-tool" onToggle={e => setOpen(e.currentTarget.open)}>
        <summary>{block.tool.nativeTitle || block.tool.name} · {t(prefix + (block.tool.state === 'pending' ? 'waiting' : block.tool.state))}</summary>
        {open && <pre>{output(block.tool.input)}{'\n'}{output(block.tool.result)}</pre>}
    </details>
}

function ThreadBody({ thread }: { thread: AgentThread }) {
    const { t, locale } = useTranslation()
    const { block, state, endedAt } = thread
    const prompt = getCodexAgentPrompt(block.tool.input)
    const result = output(thread.result)
    const messages = block.children.filter(child => child.kind === 'agent-text' || child.kind === 'user-text'
        || child.kind === 'cli-output' || child.kind === 'tool-call')
    const last = messages.at(-1)
    return <section className="agent-body" aria-label={thread.title} tabIndex={0}>
        <h3>{thread.title}</h3>
        <div className="agent-meta" role="status">
            <Circle state={state}/>{t(prefix + state)}
            {endedAt != null && <time>{new Date(endedAt).toLocaleString(locale)}</time>}
            {isLiveThread(thread) && thread.detail && <span>{thread.detail}</span>}
        </div>
        {prompt && <><h4>{t(prefix + 'assignment')}</h4><p>{prompt}</p></>}
        {messages.length > 0 && <h4>{t('tool.trace')}</h4>}
        {messages.map(child => child.kind === 'tool-call'
            ? <ToolEntry key={child.id} block={child}/>
            : <p key={child.id} className={child.kind === 'user-text' ? 'agent-instruction' : ''}>{child.text}</p>)}
        {result && !(last?.kind === 'agent-text' && last.text === result)
            && <><h4>{t('tool.result')}</h4><p>{result}</p></>}
        {!messages.length && !result && <p className="agent-meta">{t(prefix + 'noTrace')}</p>}
    </section>
}

type LoadPage = () => Promise<unknown>

export function AgentThreads(props: {
    blocks: readonly ChatBlock[]
    active: boolean
    loadOlder?: LoadPage
    loadNewer?: LoadPage
    loading?: boolean
}) {
    const { t } = useTranslation()
    const [selected, setSelected] = useState<string>()
    const [paging, setPaging] = useState(false)
    const [failed, setFailed] = useState(false)
    const [open, setOpen] = useState(false)
    const threads = useMemo(() => buildAgentThreads(props.blocks, props.active && !props.loadNewer),
        [props.blocks, props.active, props.loadNewer])
    const current = threads.find(item => item.block.id === selected) ?? threads[0]
    const count = threads.filter(isLiveThread).length
    const title = t('session.status.subagents')
    const totals = [threads.length, ...Array.from(new Set(threads.map(item => item.state)))
        .map(state => t(prefix + state) + ' ' + threads.filter(item => item.state === state).length)].join(' · ')
    const summary = title + ' · ' + totals

    async function load(page: LoadPage) {
        setPaging(true)
        setFailed(false)
        try {
            const outcome = await page()
            setFailed(isObject(outcome) && outcome.kind === 'failed')
        } catch {
            setFailed(true)
        } finally {
            setPaging(false)
        }
    }

    return <Dialog open={open} onOpenChange={next => {
        if (next) setSelected(current?.block.id)
        setOpen(next)
    }}>
        <DialogTrigger asChild>
            <button type="button" title={summary} aria-label={summary}>
                <span aria-hidden className="agent-circles">
                    {threads.length ? threads.slice(0, 4).map(thread =>
                        <Circle key={thread.block.id} state={thread.state}/>) : <><Circle/><Circle/><Circle/></>}
                </span>
                {title}{threads.length > 0 && <b className="tabular-nums">{count ? count + '/' : ''}{threads.length}</b>}
            </button>
        </DialogTrigger>
        {open && <DialogContent className="agent-dialog max-w-4xl">
            <DialogTitle className="pr-10">{title}</DialogTitle>
            <DialogDescription aria-live="polite" className="mt-2 pr-8">
                {threads.length ? totals : t(prefix + 'empty')}
            </DialogDescription>
            {(props.loadOlder || props.loadNewer) && <div className="agent-pages">
                {t(prefix + 'scope')}
                {props.loadOlder && <button disabled={paging || props.loading} onClick={() => void load(props.loadOlder!)}>{t('session.outline.loadOlder')}</button>}
                {props.loadNewer && <button disabled={paging || props.loading} onClick={() => void load(props.loadNewer!)}>{t(prefix + 'newer')}</button>}
                {paging && t('loading')}
                {failed && <span role="alert">{t(prefix + 'failure')}</span>}
            </div>}
            {current && <div className="agent-layout">
                <div className="agent-list">
                    {threads.map(thread => <button key={thread.block.id} type="button"
                        aria-pressed={current === thread} onClick={() => setSelected(thread.block.id)}>
                        <Circle state={thread.state}/>
                        <span>{thread.title}<small>{t(prefix + thread.state)}</small></span>
                    </button>)}
                </div>
                <ThreadBody key={current.block.id} thread={current}/>
            </div>}
        </DialogContent>}
    </Dialog>
}
