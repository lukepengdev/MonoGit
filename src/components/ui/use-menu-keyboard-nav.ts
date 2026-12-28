import {
  useEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react'

const DEFAULT_MENU_ITEM_SELECTOR = '[role="menuitem"]:not([disabled])'

export function handleMenuRovingKeyDown(
  event: KeyboardEvent | ReactKeyboardEvent,
  container: HTMLElement | null,
  selector = DEFAULT_MENU_ITEM_SELECTOR,
): boolean {
  if (!container) return false
  const items = Array.from(container.querySelectorAll<HTMLElement>(selector))
  if (items.length === 0) return false
  const idx = items.indexOf(document.activeElement as HTMLElement)
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    items[(idx + 1) % items.length]?.focus()
    return true
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault()
    items[(idx - 1 + items.length) % items.length]?.focus()
    return true
  }
  if (event.key === 'Home') {
    event.preventDefault()
    items[0]?.focus()
    return true
  }
  if (event.key === 'End') {
    event.preventDefault()
    items[items.length - 1]?.focus()
    return true
  }
  return false
}

export function useMenuKeyboardNav(
  open: boolean,
  panelRef: RefObject<HTMLElement | null>,
  options?: {
    selector?: string
    capture?: boolean
    onEscape?: () => void
    autoFocusFirst?: boolean
  },
): void {
  const selector = options?.selector ?? DEFAULT_MENU_ITEM_SELECTOR
  const capture = options?.capture ?? false
  const autoFocusFirst = options?.autoFocusFirst ?? true
  const onEscapeRef = useRef(options?.onEscape)
  onEscapeRef.current = options?.onEscape

  useEffect(() => {
    if (!open) return
    const timer = autoFocusFirst
      ? window.setTimeout(() => {
          panelRef.current?.querySelector<HTMLElement>(selector)?.focus()
        }, 0)
      : null

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && onEscapeRef.current) {
        event.preventDefault()
        event.stopPropagation()
        onEscapeRef.current()
        return
      }
      handleMenuRovingKeyDown(event, panelRef.current, selector)
    }

    window.addEventListener('keydown', handleKeyDown, capture)
    return () => {
      if (timer !== null) {
        window.clearTimeout(timer)
      }
      window.removeEventListener('keydown', handleKeyDown, capture)
    }
  }, [open, panelRef, selector, capture, autoFocusFirst])
}
