type ClipboardPort = EventTarget & { clipboardPasteFrom(text: string): void }
type Options = {
  rfb: ClipboardPort
  target: EventTarget
  clipboard?: Pick<Clipboard, 'readText' | 'writeText'>
  isActive: () => boolean
  onText: (text: string) => void
  onStatus: (message: string) => void
}

/** Sync only during an open viewer session; never poll or persist clipboard contents. */
export function bindBrowserClipboard({
  rfb,
  target,
  clipboard,
  isActive,
  onText,
  onStatus,
}: Options) {
  let disposed = false,
    reading = false
  let lastText: string | undefined
  const valid = (value: unknown): value is string =>
    typeof value === 'string' && value.length <= 262144
  const receive = (event: Event) => {
    const text: unknown = (event as CustomEvent<{ text?: unknown }>).detail
      ?.text
    if (disposed || !valid(text)) return
    lastText = text
    onText(text)
    if (!isActive() || !clipboard) {
      onStatus('Remote text received. Use Copy to local.')
      return
    }
    void clipboard
      .writeText(text)
      .then(() => {
        if (!disposed) onStatus('Copied to local clipboard.')
      })
      .catch(() => {
        if (!disposed) onStatus('Remote text received. Use Copy to local.')
      })
  }
  const sendLocal = () => {
    if (disposed || reading || !isActive() || !clipboard) return
    reading = true
    void clipboard
      .readText()
      .then((text) => {
        if (disposed || !isActive() || !valid(text) || text === lastText) return
        rfb.clipboardPasteFrom(text)
        lastText = text
        onText(text)
        onStatus('Local clipboard synced. Paste inside the remote browser.')
      })
      .catch(() => {
        if (!disposed)
          onStatus(
            'Clipboard access unavailable. Paste into the text box and use Send to remote.'
          )
      })
      .finally(() => {
        reading = false
      })
  }
  rfb.addEventListener('clipboard', receive)
  target.addEventListener('pointerdown', sendLocal, true)
  target.addEventListener('focusin', sendLocal, true)
  return () => {
    disposed = true
    rfb.removeEventListener('clipboard', receive)
    target.removeEventListener('pointerdown', sendLocal, true)
    target.removeEventListener('focusin', sendLocal, true)
  }
}
