import { useState } from 'react'
import {
    DSH_PROFILES, DSH_RULES, dshSandbox,
    type DshPermissionChange, type DshPermissionState, type DshPolicy
} from '@hapi/protocol'

export const dshNames = {
    'read-only': 'Read Only', ask: 'Ask Always', default: 'Default', 'auto-edit': 'Auto Edit',
    'safe-yolo': 'Safe YOLO', yolo: 'Full YOLO', custom: 'Custom'
}
const descriptions = {
    'read-only': 'Use the DSH read-only sandbox and ask for every approval.',
    ask: 'Show every approval request DSH sends to HAPI.',
    default: 'Use normal DSH and HAPI approvals.',
    'auto-edit': 'Approve recognized file writes and edits. Ask for shell commands.',
    'safe-yolo': 'Approve new one-time tool requests, including shell commands, within the current workspace sandbox.',
    yolo: 'Removes DSH sandbox restrictions and approves tool requests automatically. Commands could change files outside this project or access credentials.',
    custom: 'Check what HAPI may approve. Unrecognized tools, complex shell commands and unchecked categories still ask.'
}
const rules = { read: 'File reads & search', edit: 'File writes & edits', bash: 'Basic shell commands', git: 'Git', ssh: 'SSH' }
export type ChangeDshPermissions = (change: DshPermissionChange) => Promise<DshPermissionState>

export function DshPermissionPicker({ state, onChange, disabled }: {
    state: DshPermissionState
    onChange: ChangeDshPermissions
    disabled: boolean
}) {
    const [mode, setMode] = useState(state.current.mode)
    const [allowed, setAllowed] = useState(state.current.allow ?? [])
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState('')
    if (state.sandboxExceptionsTagged === false) {
        return <p role="status" className="px-3 py-2 text-sm">
            This DSH worker cannot identify sandbox exceptions or change approval profiles.
            {state.current.mode === 'yolo' ? ' Full YOLO is active.' : ' HAPI will ask for every request.'}
        </p>
    }
    const restart = dshSandbox(state.current.mode) !== dshSandbox(mode)
    const changed = mode !== state.current.mode || (mode === 'custom' &&
        DSH_RULES.some(k => allowed.includes(k) !== (state.current.allow ?? []).includes(k)))
    const submit = async (policy: DshPolicy | null) => {
        setSaving(true)
        setError('')
        try {
            await onChange({ revision: state.revision, policy, ...(policy?.mode === 'yolo' ? { confirmFullAccess: true } : {}) })
        } catch (e) {
            setError(e instanceof Error ? e.message : 'Permission change failed. Refresh the chat.')
        } finally {
            setSaving(false)
        }
    }
    return (
        <fieldset disabled={disabled || saving || state.phase === 'restarting'} className="space-y-2 px-3 py-3 text-sm">
            <legend className="pt-3 text-xs font-semibold">Permissions · {dshNames[state.current.mode]}</legend>
            {disabled && <p role="status" className="text-xs">Approval changes are paused while chat controls are disabled.</p>}
            {state.pending ? <div role="status" className="space-y-2">
                <p>{state.phase === 'waiting' ? 'Waiting for idle' : 'Restarting DSH'} → {dshNames[state.pending.mode]}</p>
                {state.phase === 'waiting' && <button type="button" className="text-[var(--app-link)]"
                    onClick={() => void submit(null)}>Cancel change</button>}
            </div> : <>
                <div className="grid grid-cols-2 gap-1">
                    {DSH_PROFILES.map(value => <button type="button" key={value}
                        aria-pressed={mode === value} onClick={() => setMode(value)}
                        className={`rounded-lg border px-2 py-2 text-xs font-medium ${mode === value
                            ? 'border-[var(--app-link)] bg-[var(--app-secondary-bg)]'
                            : 'border-[var(--app-divider)]'} ${value === 'yolo' ? 'text-red-500' : ''}`}>
                        {dshNames[value]}
                    </button>)}
                </div>
                <p className="text-xs text-[var(--app-hint)]">{descriptions[mode]}</p>
                {mode !== 'yolo' && <p className="text-xs text-[var(--app-hint)]">Sandbox exceptions always require your approval.</p>}
                {mode === 'custom' && <div>
                    {DSH_RULES.map(key => <label key={key} className="flex items-center gap-2 py-1.5">
                        <input type="checkbox" checked={allowed.includes(key)} onChange={e =>
                            setAllowed(e.target.checked ? [...allowed, key] : allowed.filter(k => k !== key))} />
                        {rules[key]}
                    </label>)}
                    <p className="text-xs text-[var(--app-hint)]">Basic shell covers simple commands like ls, cat and pwd. Git and SSH can modify files or run commands. These rules apply only to requests DSH sends.</p>
                </div>}
                {changed && <>
                    <p className="text-xs">{restart
                        ? 'After queued work finishes, DSH will restart and resume this chat.'
                        : 'Applies to future requests in this chat. Pending requests still need you.'}</p>
                    <button type="button" disabled={saving}
                        className={`w-full rounded-lg py-2 text-sm font-semibold text-white ${mode === 'yolo' ? 'bg-red-700' : 'bg-blue-600'}`}
                        onClick={() => void submit(mode === 'custom' ? { mode, allow: allowed } : { mode })}>
                        {saving ? 'Saving…' : mode === 'yolo' ? 'Confirm full access when idle' : restart ? 'Apply when idle' : 'Apply now'}
                    </button>
                </>}
            </>}
            {(error || state.error) && <p role="alert" className="text-xs text-red-500">{error || state.error}</p>}
        </fieldset>
    )
}
