import { useId, useState } from 'react'
import { useFontScale, type FontScale } from '@/hooks/useFontScale'
import { readingDefaults, useReading } from '@/hooks/useReading'
import { useTranslation } from '@/lib/use-translation'

function Slider({ label, compact, value, unit, min, max, step, change }: {
    label: string
    compact?: string
    value: number
    unit: string
    min: number
    max: number
    step: number
    change: (n: number) => void
}) {
    return (
        <div className="reading-slider">
            <span className="reading-label">{label}</span>
            {compact && <span className="reading-compact" aria-hidden="true">{compact}</span>}
            <span className="reading-value">{value}{unit}</span>
            <div className="reading-track">
                <button type="button" aria-label={label + ' −'} disabled={value <= min}
                    onClick={() => change(Math.max(min, value - step))}>−</button>
                <input type="range" aria-label={label} aria-valuetext={value + unit}
                    min={min} max={max} step={step} value={value}
                    style={{ backgroundSize: (value - min) / (max - min) * 100 + '% 4px, 100% 4px' }}
                    onChange={event => change(event.currentTarget.valueAsNumber)} />
                <button type="button" aria-label={label + ' +'} disabled={value >= max}
                    onClick={() => change(Math.min(max, value + step))}>+</button>
            </div>
        </div>
    )
}

export function ReadingControls({ inline = false }: { inline?: boolean }) {
    const { t } = useTranslation()
    const [reading, setReading] = useReading()
    const { fontScale, setFontScale } = useFontScale()
    const [expanded, setExpanded] = useState(false)
    const optionsId = useId()

    const sizes = <>
        <Slider label={t('reading.text')} compact={inline ? t('reading.textShort') : undefined} value={reading.size} unit=" px" min={14} max={26} step={1}
            change={size => setReading({ ...reading, size })} />
        <Slider label={t('reading.scale')} compact={inline ? t('reading.scaleShort') : undefined} value={Math.round(fontScale * 100)} unit="%" min={80} max={130} step={5}
            change={scale => setFontScale((scale / 100) as FontScale)} />
    </>
    const reset = <button type="button" className="reading-reset" onClick={() => {
        setReading(readingDefaults)
        setFontScale(1)
    }}>{t('reading.reset')}</button>
    const options = <>
        <div className="reading-faces" role="group" aria-label={t('reading.font')}>
            {(['sans', 'serif', 'mono'] as const).map(font => (
                <button type="button" key={font} data-face={font} aria-pressed={reading.font === font}
                    onClick={() => setReading({ ...reading, font })}>{t(`reading.${font}`)}</button>
            ))}
        </div>
        <Slider label={t('reading.spacing')} value={reading.spacing} unit="%" min={135} max={200} step={5}
            change={spacing => setReading({ ...reading, spacing })} />
        <div className="reading-width">
            <Slider label={t('reading.width')} value={reading.width} unit=" px" min={600} max={1200} step={20}
                change={width => setReading({ ...reading, width })} />
        </div>
    </>

    if (!inline) return (
        <div className="reading-controls">
            <div className="reading-title"><strong>{t('reading.title')}</strong>{reset}</div>
            {sizes}
            {options}
        </div>
    )

    return (
        <section className="reading-bar" aria-label={t('reading.title')}>
            <div className="reading-strip">
                {sizes}
                <button type="button" className="reading-options-button" aria-expanded={expanded}
                    aria-controls={optionsId} onClick={() => setExpanded(value => !value)}>
                    <span aria-hidden="true">Aa</span>{t('reading.options')}
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
                    </svg>
                </button>
            </div>
            <div className="reading-options" id={optionsId} hidden={!expanded}>
                {options}
                {reset}
            </div>
        </section>
    )
}
