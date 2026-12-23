import * as Popover from '@radix-ui/react-popover'
import { CloseIcon } from '@/components/icons'
import { useFontScale, type FontScale } from '@/hooks/useFontScale'
import { readingDefaults, readingRanges, useReading } from '@/hooks/useReading'
import { useTranslation } from '@/lib/use-translation'

function Slider({ label, value, unit, min, max, step, change }: {
    label: string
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

const presets = {
    compact: { size: 15, code: 13, spacing: 145, gap: 6 },
    balanced: { size: 17, code: 14, spacing: 165, gap: 12 },
    roomy: { size: 20, code: 16, spacing: 180, gap: 20 }
}

export function ReadingControls({ inPopover = false }: { inPopover?: boolean }) {
    const { t } = useTranslation()
    const [reading, setReading] = useReading()
    const { fontScale, setFontScale } = useFontScale()
    return (
        <div className="reading-controls">
            <div className="reading-title">
                <strong>{t('reading.title')}</strong>
                <button type="button" onClick={() => {
                    setReading(readingDefaults)
                    setFontScale(1)
                }}>{t('reading.reset')}</button>
                {inPopover && <Popover.Close aria-label={t('button.close')} className="reading-close">
                    <CloseIcon className="h-4 w-4" />
                </Popover.Close>}
            </div>
            <div className="reading-faces" role="group" aria-label={t('reading.presets')}>
                {(['compact', 'balanced', 'roomy'] as const).map(name => {
                    const p = presets[name]
                    const selected = reading.size === p.size && reading.code === p.code
                        && reading.spacing === p.spacing && reading.gap === p.gap
                    return <button key={name} type="button" aria-pressed={selected}
                        onClick={() => setReading({ ...reading, ...p })}>{t('reading.' + name)}</button>
                })}
            </div>
            <Slider label={t('reading.text')} value={reading.size} unit=" px" {...readingRanges.size}
                change={size => setReading({ ...reading, size })} />
            <Slider label={t('reading.list')} value={reading.list} unit=" px" {...readingRanges.list}
                change={list => setReading({ ...reading, list })} />
            <Slider label={t('reading.listGap')} value={reading.listGap} unit=" px" {...readingRanges.listGap}
                change={listGap => setReading({ ...reading, listGap })} />
            <Slider label={t('reading.scale')} value={Math.round(fontScale * 100)} unit="%" min={50} max={130} step={5}
                change={scale => setFontScale((scale / 100) as FontScale)} />
            <Slider label={t('reading.code')} value={reading.code} unit=" px" {...readingRanges.code}
                change={code => setReading({ ...reading, code })} />
            <div className="reading-faces" role="group" aria-label={t('reading.font')}>
                {(['sans', 'serif', 'mono'] as const).map(font => (
                    <button type="button" key={font} data-face={font} aria-pressed={reading.font === font}
                        onClick={() => setReading({ ...reading, font })}>{t(`reading.${font}`)}</button>
                ))}
            </div>
            <Slider label={t('reading.spacing')} value={reading.spacing} unit="%" {...readingRanges.spacing}
                change={spacing => setReading({ ...reading, spacing })} />
            <Slider label={t('reading.gap')} value={reading.gap} unit=" px" {...readingRanges.gap}
                change={gap => setReading({ ...reading, gap })} />
            <div className="reading-width">
                <Slider label={t('reading.width')} value={reading.width} unit=" px" {...readingRanges.width}
                    change={width => setReading({ ...reading, width })} />
            </div>
        </div>
    )
}

export function ReadingButton() {
    const { t } = useTranslation()
    return (
        <Popover.Root>
            <Popover.Trigger type="button" className="reading-trigger" title={t('reading.title')}>
                <span aria-hidden="true">Aa</span>{t('reading.options')}
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content align="end" collisionPadding={10} sideOffset={8}
                    className="reading-panel" aria-label={t('reading.title')}
                    onOpenAutoFocus={event => {
                        event.preventDefault()
                        const panel = event.currentTarget as HTMLElement
                        panel.querySelector('input')?.focus({ preventScroll: true })
                    }}>
                    <ReadingControls inPopover />
                </Popover.Content>
            </Popover.Portal>
        </Popover.Root>
    )
}
