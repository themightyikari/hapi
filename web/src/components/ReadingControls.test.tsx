import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { initializeReading } from '@/hooks/useReading'
import { ReadingControls } from './ReadingControls'

vi.mock('@/lib/use-translation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

describe('Reading controls', () => {
    const style = document.documentElement.style
    beforeEach(() => {
        cleanup()
        localStorage.clear()
        initializeReading()
    })

    it('applies presets independently of app scale, typeface and reading width', () => {
        const view = render(<ReadingControls />)
        const click = (name: string) => fireEvent.click(screen.getByRole('button', { name: 'reading.' + name }))
        click('scale +')
        click('serif')
        click('width +')
        click('roomy')
        expect(style.getPropertyValue('--reading-size')).toBe('20')
        expect(style.getPropertyValue('--reading-code')).toBe('16px')
        expect(style.getPropertyValue('--reading-gap')).toBe('20px')
        expect(style.getPropertyValue('--app-font-scale')).toBe('1.05')
        expect(style.getPropertyValue('--reading-font')).toContain('Georgia')
        expect(style.getPropertyValue('--reading-width')).toBe('840px')
        click('code +')
        click('gap +')
        view.unmount()
        initializeReading()
        render(<ReadingControls />)
        expect(style.getPropertyValue('--reading-code')).toBe('17px')
        expect(style.getPropertyValue('--reading-gap')).toBe('21px')
        expect(screen.getByRole('button', { name: 'reading.roomy' })).toHaveAttribute('aria-pressed', 'false')
        click('reset')
        expect(style.getPropertyValue('--reading-code')).toBe('14px')
        expect(style.getPropertyValue('--reading-gap')).toBe('12px')
    })

    it('keeps chat size independent from the rest of the interface and restores the selections', () => {
        const first = render(<ReadingControls />)
        fireEvent.change(screen.getByRole('slider', { name: 'reading.text' }), { target: { value: '23' } })
        fireEvent.change(screen.getByRole('slider', { name: 'reading.scale' }), { target: { value: '115' } })
        fireEvent.click(screen.getByRole('button', { name: 'reading.mono' }))
        fireEvent.click(screen.getByRole('button', { name: 'reading.width +' }))
        first.unmount()
        initializeReading()
        render(<ReadingControls />)
        expect(style.getPropertyValue('--reading-size')).toBe('23')
        expect(style.getPropertyValue('--reading-width')).toBe('840px')
        expect(style.getPropertyValue('--app-font-scale')).toBe('1.15')
        expect(screen.getByRole('button', { name: 'reading.mono' })).toHaveAttribute('aria-pressed', 'true')
        fireEvent.click(screen.getByRole('button', { name: 'reading.reset' }))
        expect(style.getPropertyValue('--reading-size')).toBe('17')
        expect(style.getPropertyValue('--app-font-scale')).toBe('1')
        expect(localStorage.getItem('hapi-reading')).toBeNull()
    })

    it('applies other tabs’ changes and rejects invalid saved values', () => {
        render(<ReadingControls />)
        act(() => { window.dispatchEvent(new StorageEvent('storage', {
            key: 'hapi-reading', newValue: JSON.stringify({ size: 300, spacing: 180, font: 'unknown' })
        })) })
        expect(style.getPropertyValue('--reading-spacing')).toBe('1.8')
        expect(style.getPropertyValue('--reading-size')).toBe('17')
        expect(screen.getByRole('button', { name: 'reading.sans' })).toHaveAttribute('aria-pressed', 'true')
    })
})
