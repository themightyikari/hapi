import { afterEach, describe, expect, it } from 'vitest'
import { applyAppearanceReset } from './appearanceReset'

const code = 'a'.repeat(64)
const digest = 'ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb'
const link = '/?appearance-update=1#appearance-reset=' + code
afterEach(() => {
    history.replaceState(null, '', '/')
    localStorage.clear()
})

describe('optional appearance reset', () => {
    it('resets only appearance once and consumes the fragment', async () => {
        history.replaceState(null, '', link)
        localStorage.setItem('draft', 'preserve')
        localStorage.setItem('account', 'preserve')
        localStorage.setItem('hapi-appearance', 'light')
        localStorage.setItem('hapi-reading', 'custom')
        localStorage.setItem('hapi-font-scale', '1.3')
        localStorage.setItem('hapi-theme-colors', 'custom')
        localStorage.setItem('hapi-color-theme', 'matrix')
        expect(await applyAppearanceReset(digest)).toBe(true)
        expect(location.hash).toBe('')
        expect(localStorage.getItem('hapi-appearance')).toBe('dark')
        expect(localStorage.length).toBe(4)
        expect(localStorage.getItem('draft')).toBe('preserve')
        expect(localStorage.getItem('account')).toBe('preserve')
        localStorage.setItem('hapi-reading', 'new')
        history.replaceState(null, '', link)
        expect(await applyAppearanceReset(digest)).toBe(false)
        expect(localStorage.getItem('hapi-reading')).toBe('new')
    })
    it('leaves other browsers, ordinary URLs and invalid links alone', async () => {
        localStorage.setItem('hapi-appearance', 'light')
        expect(await applyAppearanceReset(digest)).toBe(false)
        history.replaceState(null, '', link)
        expect(await applyAppearanceReset(undefined)).toBe(false)
        expect(await applyAppearanceReset('invalid')).toBe(false)
        expect(localStorage.getItem('hapi-appearance')).toBe('light')
    })
})
