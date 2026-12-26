import { describe, expect, it, vi } from 'vitest'
import { bindBrowserClipboard } from './browser-clipboard'

function fixture() {
  const rfb = Object.assign(new EventTarget(), { clipboardPasteFrom: vi.fn() })
  const target = new EventTarget()
  const clipboard = {
    readText: vi.fn().mockResolvedValue('local text'),
    writeText: vi.fn().mockResolvedValue(undefined),
  }
  const onText = vi.fn(),
    onStatus = vi.fn()
  let active = true
  const dispose = bindBrowserClipboard({
    rfb,
    target,
    clipboard,
    isActive: () => active,
    onText,
    onStatus,
  })
  return {
    rfb,
    target,
    clipboard,
    onText,
    onStatus,
    dispose,
    inactive: () => {
      active = false
    },
  }
}
describe('browser clipboard sync', () => {
  it('sends the local clipboard when the remote viewer gains focus', async () => {
    const f = fixture()
    f.target.dispatchEvent(new Event('pointerdown'))
    await vi.waitFor(() =>
      expect(f.rfb.clipboardPasteFrom).toHaveBeenCalledWith('local text')
    )
    f.dispose()
  })
  it('receives copied text and updates both the fallback and local clipboard', async () => {
    const f = fixture()
    f.rfb.dispatchEvent(
      new CustomEvent('clipboard', {
        detail: { text: 'remote text\nsecond line' },
      })
    )
    await vi.waitFor(() =>
      expect(f.clipboard.writeText).toHaveBeenCalledWith(
        'remote text\nsecond line'
      )
    )
    expect(f.onText).toHaveBeenCalledWith('remote text\nsecond line')
    f.dispose()
  })
  it('keeps remote text available when system clipboard permission is denied', async () => {
    const f = fixture()
    f.clipboard.writeText.mockRejectedValue(new Error('denied'))
    f.rfb.dispatchEvent(
      new CustomEvent('clipboard', { detail: { text: 'copy manually' } })
    )
    await vi.waitFor(() =>
      expect(f.onStatus).toHaveBeenCalledWith(
        expect.stringContaining('Copy to local')
      )
    )
    expect(f.onText).toHaveBeenCalledWith('copy manually')
    f.dispose()
  })
  it('ignores malformed and oversized events and stops all syncing after cleanup', async () => {
    const f = fixture()
    for (const text of [42, 'x'.repeat(262145)])
      f.rfb.dispatchEvent(new CustomEvent('clipboard', { detail: { text } }))
    expect(f.clipboard.writeText).not.toHaveBeenCalled()
    f.dispose()
    f.target.dispatchEvent(new Event('pointerdown'))
    f.rfb.dispatchEvent(
      new CustomEvent('clipboard', { detail: { text: 'closed' } })
    )
    expect(f.clipboard.readText).not.toHaveBeenCalled()
    expect(f.onText).not.toHaveBeenCalled()
  })
  it('does not send clipboard data while the viewer is inactive or after a pending read is disposed', async () => {
    const f = fixture()
    let resolve!: (text: string) => void
    f.clipboard.readText.mockImplementation(
      () =>
        new Promise<string>((done) => {
          resolve = done
        })
    )
    f.target.dispatchEvent(new Event('pointerdown'))
    f.dispose()
    resolve('pending')
    await Promise.resolve()
    expect(f.rfb.clipboardPasteFrom).not.toHaveBeenCalled()
    const other = fixture()
    other.inactive()
    other.target.dispatchEvent(new Event('pointerdown'))
    expect(other.clipboard.readText).not.toHaveBeenCalled()
    other.dispose()
  })
})
