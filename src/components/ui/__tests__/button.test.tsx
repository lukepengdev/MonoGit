import { RefreshCw } from 'lucide-react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Button } from '../button'

function countSvgElements(html: string): number {
  return html.match(/<svg\b/g)?.length ?? 0
}

describe('Button loading state', () => {
  it('renders only the child icon for icon-sm and icon buttons when not loading', () => {
    for (const size of ['icon-sm', 'icon'] as const) {
      const html = renderToStaticMarkup(
        <Button variant="secondary" size={size} aria-label="刷新" isLoading={false}>
          <RefreshCw data-testid="refresh-icon" className="h-3.5 w-3.5" strokeWidth={1.65} />
        </Button>,
      )

      expect(countSvgElements(html)).toBe(1)
      expect(html).toContain('data-testid="refresh-icon"')
      expect(html).not.toContain('animate-spin')
      expect(html).not.toContain('aria-busy')
    }
  })

  it('replaces child icon with a single centered spinner for icon-sm and icon buttons when loading', () => {
    for (const size of ['icon-sm', 'icon'] as const) {
      const html = renderToStaticMarkup(
        <Button variant="secondary" size={size} aria-label="刷新" isLoading>
          <RefreshCw data-testid="refresh-icon" className="h-3.5 w-3.5" strokeWidth={1.65} />
        </Button>,
      )

      expect(countSvgElements(html)).toBe(1)
      expect(html).toContain('animate-spin')
      expect(html).toContain('aria-busy="true"')
      expect(html).toContain('aria-disabled="true"')
      expect(html).toContain('stroke-width="1.65"')
      expect(html).not.toContain('data-testid="refresh-icon"')
      expect(html).not.toContain('lucide-refresh-cw')
    }
  })

  it('replaces leftIcon while keeping label text for text buttons, and supports loadingText', () => {
    for (const size of ['sm', 'md'] as const) {
      const loadingWithChildrenHtml = renderToStaticMarkup(
        <Button
          variant="secondary"
          size={size}
          isLoading
          leftIcon={
            <RefreshCw data-testid="left-refresh-icon" className="h-3.5 w-3.5" strokeWidth={1.65} />
          }
        >
          刷新
        </Button>,
      )

      expect(countSvgElements(loadingWithChildrenHtml)).toBe(1)
      expect(loadingWithChildrenHtml).toContain('animate-spin')
      expect(loadingWithChildrenHtml).toContain('刷新')
      expect(loadingWithChildrenHtml).not.toContain('data-testid="left-refresh-icon"')

      const loadingWithTextHtml = renderToStaticMarkup(
        <Button
          variant="secondary"
          size={size}
          isLoading
          loadingText="刷新中..."
          leftIcon={
            <RefreshCw data-testid="left-refresh-icon" className="h-3.5 w-3.5" strokeWidth={1.65} />
          }
        >
          刷新
        </Button>,
      )

      expect(countSvgElements(loadingWithTextHtml)).toBe(1)
      expect(loadingWithTextHtml).toContain('animate-spin')
      expect(loadingWithTextHtml).toContain('刷新中...')
      expect(loadingWithTextHtml).not.toContain('>刷新<')
      expect(loadingWithTextHtml).not.toContain('data-testid="left-refresh-icon"')
    }
  })
})
