import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jpegSource, observeThumbnail } from './thumbnail'

const thumbnail = vi.hoisted(() => vi.fn())
vi.mock('@/api', () => ({ api: { thumbnail } }))

const header = '\xff\xd8\xff\xe0'
const end = '\xff\xd9'
const sample = btoa(header + 'image' + end)

describe('thumbnail data URLs', () => {
  it('accepts canonical base64 JPEG bytes through 64 KiB only', () => {
    const bytes = header + 'x'.repeat(65536 - header.length - end.length) + end
    expect(jpegSource(btoa(bytes))).toBe(`data:image/jpeg;base64,${btoa(bytes)}`)
    for (const invalid of [undefined, {}, '', sample + '\n', `data:image/jpeg;base64,${sample}`, 'https://example.org',
      btoa('<svg/>'), btoa('GIF89a'), btoa(header + 'no end'), btoa('wrong' + end), btoa(bytes.slice(0, -2) + 'x' + end)]) {
      expect(jpegSource(invalid)).toBeUndefined()
    }
  })
})

describe('shared viewport queue', () => {
  const release: (() => void)[] = []
  const finish: ((result: { jpeg: string }) => void)[] = []
  let report: (visible: boolean, ...nodes: Element[]) => void
  let hidden = false
  beforeEach(() => {
    hidden = false
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => hidden ? 'hidden' : 'visible')
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: (items: Partial<IntersectionObserverEntry>[]) => void) {
        report = (visible, ...nodes) => callback(nodes.map(target => ({ target, isIntersecting: visible, intersectionRatio: visible ? 1 : 0 })))
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    })
    thumbnail.mockReset().mockImplementation(() => new Promise(resolve => { finish.push(resolve) }))
  })

  afterEach(async () => {
    release.splice(0).forEach(stop => stop())
    finish.splice(0).forEach(done => done({ jpeg: sample }))
    await flushPromises()
    vi.unstubAllGlobals()
  })

  function watch(path: string, current = () => true) {
    const node = document.createElement('span')
    const publish = vi.fn()
    const stop = observeThumbnail(node, { dirId: 'dir', path, resourceVersion: '1', current }, publish)
    if (stop) release.push(stop)
    return { node, publish }
  }

  it('limits concurrency to two, drops out-of-view work and checks current permission at dispatch', async () => {
    const first = watch('a')
    let allowed = true
    const others = [watch('b'), watch('c', () => allowed), watch('d'), watch('e')]
    report(true, first.node, ...others.map(item => item.node))
    expect(thumbnail).toHaveBeenCalledTimes(2)
    allowed = false
    report(false, others[2].node, first.node)
    expect(thumbnail.mock.calls[0][3].aborted).toBe(true)
    finish[0]({ jpeg: sample })
    await flushPromises()
    expect(first.publish).not.toHaveBeenCalledWith(expect.any(String))
    expect(thumbnail.mock.calls.map(call => call[1])).toEqual(['a', 'b', 'e'])
    finish[1]({ jpeg: sample })
    await flushPromises()
    expect(others[0].publish).toHaveBeenLastCalledWith(`data:image/jpeg;base64,${sample}`)
    report(false, others[0].node)
    expect(others[0].publish).toHaveBeenLastCalledWith()
  })

  it('discards old visibility notifications and stale responses after hiding, resuming and losing permission', async () => {
    let allowed = true
    const item = watch('photo', () => allowed)
    const stale = report
    report(true, item.node)
    hidden = true
    document.dispatchEvent(new Event('visibilitychange'))
    expect(thumbnail.mock.calls[0][3].aborted).toBe(true)
    hidden = false
    document.dispatchEvent(new Event('visibilitychange'))
    stale(true, item.node)
    expect(thumbnail).toHaveBeenCalledOnce()
    report(true, item.node)
    finish[0]({ jpeg: sample })
    await flushPromises()
    expect(item.publish).not.toHaveBeenCalledWith(expect.any(String))
    allowed = false
    finish[1]({ jpeg: sample })
    await flushPromises()
    expect(item.publish).not.toHaveBeenCalledWith(expect.any(String))
  })

  it('fills a large grid without another scroll, skipping tiles that have since left the viewport', async () => {
    const items = Array.from({ length: 36 }, (_, index) => watch(String(index)))
    report(true, ...items.map(item => item.node))
    expect(thumbnail).toHaveBeenCalledTimes(2)
    report(false, items[30].node)
    thumbnail.mockResolvedValue({ jpeg: sample })
    finish[0]({ jpeg: sample })
    finish[1]({ jpeg: sample })
    await flushPromises()
    expect(thumbnail).toHaveBeenCalledTimes(35)
    expect(thumbnail.mock.calls.map(call => call[1])).not.toContain('30')
    expect(items[35].publish).toHaveBeenCalledWith(`data:image/jpeg;base64,${sample}`)
  })

  it('leaves icons on failure, never retries a visible tile and skips unsupported browsers', async () => {
    thumbnail.mockRejectedValue(new Error('unavailable'))
    const items = Array.from({ length: 4 }, (_, index) => watch(String(index)))
    report(true, ...items.map(item => item.node))
    await flushPromises()
    report(true, ...items.map(item => item.node))
    await flushPromises()
    expect(thumbnail).toHaveBeenCalledTimes(4)
    expect(items.every(item => !item.publish.mock.calls.length)).toBe(true)
    vi.stubGlobal('IntersectionObserver', undefined)
    expect(observeThumbnail(document.createElement('span'), {
      dirId: 'dir', path: 'photo', resourceVersion: '1', current: () => true,
    }, vi.fn())).toBeUndefined()
  })
})
