import { render, screen, fireEvent } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { DshPermissionPicker } from './DshPermissions'
import type { DshPermissionState } from '@hapi/protocol'

const state: DshPermissionState = { revision: 'rev', current: { mode: 'default' }, phase: 'ready', pending: null }
it('requires explicit full access confirmation and can cancel before idle', () => {
    const change = vi.fn().mockResolvedValue(state)
    const view = render(<DshPermissionPicker state={state} onChange={change} disabled={false} />)
    fireEvent.click(screen.getByText('Full YOLO'))
    expect(change).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Confirm full access when idle'))
    expect(change).toHaveBeenCalledWith({ revision: 'rev', policy: { mode: 'yolo' }, confirmFullAccess: true })
    const waiting: DshPermissionState = { ...state, revision: 'next', pending: { mode: 'yolo' }, phase: 'waiting' }
    view.rerender(<DshPermissionPicker key="next" state={waiting} onChange={change} disabled={false} />)
    fireEvent.click(screen.getByText('Cancel change'))
    expect(change).toHaveBeenLastCalledWith({ revision: 'next', policy: null })
})

it('shows a read-only warning on workers without sandbox exception support', () => {
    render(<DshPermissionPicker state={{ ...state, sandboxExceptionsTagged: false }} onChange={vi.fn()} disabled={false} />)
    expect(screen.getByRole('status')).toHaveTextContent('HAPI will ask for every request')
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
})

it('starts custom settings with nothing granted and sends selected categories', async () => {
    const change = vi.fn().mockResolvedValue(state)
    render(<DshPermissionPicker state={state} onChange={change} disabled={false} />)
    fireEvent.click(screen.getByText('Custom'))
    expect(screen.getByLabelText('SSH')).not.toBeChecked()
    fireEvent.click(screen.getByLabelText('Git'))
    fireEvent.click(screen.getByText('Apply now'))
    expect(change).toHaveBeenCalledWith({ revision: 'rev', policy: { mode: 'custom', allow: ['git'] } })
    await screen.findByText('Apply now')
})
