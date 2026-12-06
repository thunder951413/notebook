import { useEffect, useRef, type ReactNode } from 'react'
import { closeOnEscape } from './dialogKeys'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

function focusableElements(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((el) => {
    if (el.getAttribute('aria-hidden') === 'true') return false
    return el.tabIndex >= 0
  })
}

/**
 * Traps keyboard focus inside a modal container, ensures focus enters the
 * dialog on open so Escape/Tab work immediately, and restores focus to the
 * previously focused element when the dialog closes.
 */
export function useDialogFocus(containerRef: React.RefObject<HTMLElement | null>, active = true) {
  useEffect(() => {
    if (!active) return
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const container = containerRef.current
    if (container && !container.contains(document.activeElement)) {
      const first = focusableElements(container)[0]
      ;(first ?? container).focus()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || !containerRef.current) return
      const items = focusableElements(containerRef.current)
      if (!items.length) {
        event.preventDefault()
        containerRef.current.focus()
        return
      }
      const first = items[0]!
      const last = items[items.length - 1]!
      const activeEl = document.activeElement
      if (event.shiftKey) {
        if (activeEl === first || !containerRef.current.contains(activeEl)) {
          event.preventDefault()
          last.focus()
        }
      } else if (activeEl === last || !containerRef.current.contains(activeEl)) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus()
      }
    }
  }, [active, containerRef])
}

export function ModalDialog({
  label,
  onClose,
  backdropClassName = 'settings-backdrop',
  dialogClassName = 'settings-dialog create-item-dialog',
  role = 'dialog',
  children,
}: {
  label: string
  onClose: () => void
  backdropClassName?: string
  dialogClassName?: string
  role?: 'dialog' | 'alertdialog'
  children: ReactNode
}) {
  const dialogRef = useRef<HTMLElement>(null)
  useDialogFocus(dialogRef, true)
  return (
    <div
      className={backdropClassName}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section
        ref={dialogRef}
        className={dialogClassName}
        role={role}
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        onKeyDown={closeOnEscape(onClose)}
      >
        {children}
      </section>
    </div>
  )
}
