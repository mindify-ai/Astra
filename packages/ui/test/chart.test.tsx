// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { formatAmount, MAX_CHART_SERIES, niceTicks, SeriesChart } from '../src'

afterEach(cleanup)

const x = [0, 1, 2, 3]
const series = [
  { name: 'S', values: [990, 700, 300, 7.27498] },
  { name: 'I', values: [10, 250, 479.975, 10] },
]

describe('series chart', () => {
  it('picks round ticks and formats amounts', () => {
    expect(niceTicks(0, 990)).toEqual([0, 200, 400, 600, 800])
    expect(niceTicks(0, 990, 4, true)).toEqual([0, 200, 400, 600, 800, 1000])
    expect(niceTicks(0, 60, 5)).toEqual([0, 10, 20, 30, 40, 50, 60])
    expect(niceTicks(-3, 45, 4, true)).toEqual([-10, 0, 10, 20, 30, 40, 50])
    expect(niceTicks(0, 0.0005)).toEqual([0, 0.0001, 0.0002, 0.0003, 0.0004, 0.0005])
    expect(niceTicks(3, 3)).toEqual([3])
    expect(formatAmount(479.975)).toBe('479.98')
    expect(formatAmount(1200000, true)).toBe('1.2M')
    expect(formatAmount(-2)).toBe('−2')
  })

  it('draws one line per series, each with its own style, and names them', () => {
    const { container } = render(<SeriesChart x={x} series={series} label="models/sir.sim.csv" />)
    const plot = screen.getByRole('img')
    expect(plot.getAttribute('aria-label')).toContain('models/sir.sim.csv: S, I over time 0 to 3')
    const lines = [...container.querySelectorAll('svg[role="img"] path')]
    expect(lines).toHaveLength(2)
    expect(lines[0]?.getAttribute('d')?.startsWith('M44.0 ')).toBe(true)
    expect(lines[0]?.getAttribute('stroke-dasharray')).toBeNull()
    expect(lines[1]?.getAttribute('stroke-dasharray')).toBe('7 4')
    // The readout names every series and starts on the last point.
    const readout = container.querySelector('dl') as HTMLElement
    expect(readout.textContent).toBe('Time3S7.275I10')
  })

  it('moves the readout with the arrow keys and back to the end with Escape', () => {
    const { container } = render(<SeriesChart x={x} series={series} label="run" />)
    const plot = screen.getByRole('img')
    const readout = within(container.querySelector('dl') as HTMLElement)
    fireEvent.keyDown(plot, { key: 'ArrowLeft' })
    expect(readout.getByText('479.98')).toBeTruthy()
    expect(container.querySelectorAll('circle')).toHaveLength(2)
    fireEvent.keyDown(plot, { key: 'Home' })
    expect(readout.getByText('990')).toBeTruthy()
    fireEvent.keyDown(plot, { key: 'Escape' })
    expect(readout.getByText('7.275')).toBeTruthy()
    expect(container.querySelectorAll('circle')).toHaveLength(0)
  })

  it('draws at most six series and counts the rest', () => {
    const many = Array.from({ length: MAX_CHART_SERIES + 2 }, (_, i) => ({
      name: `s${i}`,
      values: [i, i + 1],
    }))
    const { container } = render(<SeriesChart x={[0, 1]} series={many} label="run" />)
    expect(container.querySelectorAll('svg[role="img"] path')).toHaveLength(MAX_CHART_SERIES)
    expect(screen.getByText('+2 more in the file')).toBeTruthy()
  })

  it('draws nothing for less than two points', () => {
    const { container } = render(<SeriesChart x={[0]} series={[{ name: 'A', values: [1] }]} label="run" />)
    expect(container.firstChild).toBeNull()
  })
})
