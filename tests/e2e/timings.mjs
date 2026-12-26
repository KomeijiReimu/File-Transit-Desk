// Timings from the isolated Chromium fixture, with reduced motion. A frame
// callback observes the updated DOM, not the time pixels reached a display.
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { button } from './control.mjs'

export async function observeUpload(page, service, shot) {
  const name = 'progress.txt'
  const buffer = Buffer.alloc(1024 * 1024, 65)
  await page.emulateMedia({ forcedColors: 'active' })
  await page.goto(`${service.origin}/upload?dirId=${encodeURIComponent(service.dirId)}`)
  await button(page, '选择文件').waitFor()
  await page.locator('input[type=file]').setInputFiles({ name, mimeType: 'text/plain', buffer })
  const row = page.locator('.upload-queue li').filter({ hasText: name })
  await row.waitFor()
  // Withhold a real lease response before the browser has sent any file bytes.
  // Only an explicit retry may request a replacement and begin the transfer.
  const endpoint = `${service.origin}/api/files/upload-lease`
  const operations = []
  let issued = false, bodies = 0
  const count = request => {
    if (request.url() === endpoint) operations.push(request.postDataJSON().operationId)
    if (request.url() === `${service.origin}/api/files/upload-raw-by-lease`) bodies++
  }
  page.on('request', count)
  await page.route(endpoint, async route => {
    const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 }).catch(() => null)
    issued = !!response?.ok()
    await response?.dispose()
    await route.abort('failed')
  }, { times: 1 })
  await button(page, '开始上传').click()
  const retry = button(row, '重试')
  await retry.waitFor()
  assert.equal(await button(page, '开始上传').count(), 0)
  assert(issued && operations.length === 1 && operations[0] && bodies === 0)
  await shot(page, 'upload-contrast-retry', { fullPage: false })
  const network = await page.context().newCDPSession(page)
  try {
    // Pace the real upload so localhost doesn't collapse all progress into one event.
    await network.send('Network.emulateNetworkConditions', {
      offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 512 * 1024,
    })
    const observer = await row.evaluateHandle(item => {
      const samples = []
      const send = XMLHttpRequest.prototype.send
      // Observe the next upload without replacing any request, handler or response.
      XMLHttpRequest.prototype.send = function (body) {
        XMLHttpRequest.prototype.send = send
        this.upload.addEventListener('progress', event => {
          if (!event.lengthComputable || !event.total) return
          const percent = Math.round(100 * event.loaded / event.total)
          const start = performance.now()
          requestAnimationFrame(() => {
            const bar = item.querySelector('[role=progressbar]')
            const shown = bar ? Number(bar.getAttribute('aria-valuenow')) : item.dataset.status === 'success' ? 100 : null
            samples.push({ percent, shown, nextFrameMs: +(performance.now() - start).toFixed(2) })
          })
        })
        return send.call(this, body)
      }
      return samples
    })
    await retry.click()
    await row.getByRole('button', { name: '移除记录' }).waitFor()
    const samples = await observer.evaluate(data => new Promise(resolve => requestAnimationFrame(() => resolve(data))))
    await observer.dispose()
    assert(operations.length === 2 && operations[1] && operations[1] !== operations[0] && bodies === 1)
    assert.deepEqual(await readFile(join(service.shared, name)), buffer)
    assert.deepEqual((await readdir(service.shared)).filter(file => file.startsWith('progress')), [name])
    await shot(page, 'upload-contrast-complete', { fullPage: false })
    assert(samples.length && samples.at(-1).percent === 100)
    assert(samples.every(({ percent, shown }) => shown !== null && shown >= percent && shown <= 100))
    return { bytes: buffer.length, leaseRequests: operations.length, bodies, samples }
  } finally {
    page.off('request', count)
    await network.detach()
    await page.emulateMedia({ forcedColors: 'none' })
  }
}

async function observeRows(action, expected) {
  const probe = await action.evaluateHandle((button, count) => {
    performance.clearResourceTimings()
    return { ready: new Promise(resolve => {
      button.addEventListener('click', event => {
        const start = event.timeStamp
        function sample() {
          if (performance.now() - start > 10_000) return resolve(null)
          const rows = document.querySelectorAll('#files-list-table tbody tr')
          if (rows.length !== count || !rows[count - 1].getBoundingClientRect().height) return requestAnimationFrame(sample)
          const now = performance.now()
          const request = performance.getEntriesByType('resource').find(entry => new URL(entry.name).pathname === '/api/files/list')
          resolve({ rows: count, clickToRowsMs: +(now - start).toFixed(2),
            responseEndToRowsMs: request ? +(now - request.responseEnd).toFixed(2) : null })
        }
        requestAnimationFrame(sample)
      }, { once: true, capture: true })
    }) }
  }, expected)
  await action.click()
  const measurement = await probe.evaluate(probe => probe.ready)
  await probe.dispose()
  assert(measurement)
  return measurement
}

export async function observeDirectory(page, service, shot, record) {
  const path = join(service.shared, 'library')
  await mkdir(path)
  const files = Array.from({ length: 1000 }, (_, i) => `文件-${String(i).padStart(4, '0')}.txt`)
  for (let i = 0; i < files.length; i += 25) {
    await Promise.all(files.slice(i, i + 25).map(name => writeFile(join(path, name), 'sample')))
  }
  await page.goto(`${service.origin}/files?dirId=${encodeURIComponent(service.dirId)}`)
  const first = await observeRows(button(page, '打开 library'), 100)
  const more = await observeRows(button(page, '加载更多'), 200)
  const table = page.locator('#files-list-table')
  assert.deepEqual(await table.locator('.file-name').allTextContents(), files.slice(0, 200))
  await button(page, '切换到网格视图').click()
  await page.locator('#files-list-table[data-layout=grid]').waitFor()
  await table.locator('.file-name').first().scrollIntoViewIfNeeded()
  await shot(page, 'directory-grid', { fullPage: false })
  // On compact screens the content scrolls independently of the bottom bar.
  // Exercise browser history and then the in-page return action separately.
  const original = page.viewportSize()
  await page.setViewportSize({ width: 390, height: 640 })
  const main = page.locator('#main-content')
  const anchor = table.locator('.file-name').nth(170)
  await anchor.scrollIntoViewIfNeeded()
  const saved = await main.evaluate(el => el.scrollTop)
  assert(saved > 0)
  const mobileScroll = { saved }
  record.directory = { total: files.length, first, more, mobileScroll }
  async function reopen(label) {
    await button(page, '打开 library').click()
    await anchor.waitFor()
    try {
      await page.waitForFunction(top => Math.abs(document.getElementById('main-content').scrollTop - top) <= 1, saved)
    } finally {
      mobileScroll[label] = await main.evaluate(el => el.scrollTop)
    }
    assert(Math.abs(mobileScroll[label] - saved) <= 1)
    assert(await anchor.evaluate(el => {
      const r = el.getBoundingClientRect()
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
    }))
  }
  await page.goBack()
  await reopen('restored')
  await shot(page, 'directory-grid-restored', { fullPage: false })
  // Check the original viewport before Playwright can scroll the action into view.
  const back = button(page, '返回上级')
  const crumb = page.getByRole('navigation', { name: '当前位置' }).locator('[aria-current=location]')
  assert.equal((await crumb.textContent()).trim(), 'library')
  for (const target of [back, crumb]) {
    assert(await target.evaluate(el => {
      const main = document.getElementById('main-content').getBoundingClientRect()
      const r = el.getBoundingClientRect()
      return r.height >= 44 && r.width >= 44 && r.top >= main.top && r.bottom <= main.bottom &&
        r.left >= main.left && r.right <= main.right && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
    }))
  }
  // locator.click() can scroll a sticky target into its *normal flow* position.
  // Exercise the exact visible hit target, without an automation scroll first.
  const press = await back.evaluateHandle(el => {
    const main = document.getElementById('main-content')
    const r = el.getBoundingClientRect()
    const sample = { x: r.x + r.width / 2, y: r.y + r.height / 2, beforeUp: main.scrollTop }
    for (const event of ['pointerdown', 'click']) {
      el.addEventListener(event, e => { if (e.isTrusted) sample[event] = main.scrollTop }, { capture: true, once: true })
    }
    return sample
  })
  const { x, y } = await press.jsonValue()
  await page.mouse.click(x, y)
  const { beforeUp, pointerdown, click } = await press.jsonValue()
  await press.dispose()
  Object.assign(mobileScroll, { beforeUp, pointerdown, click })
  assert([beforeUp, pointerdown, click].every(top => Math.abs(top - saved) <= 1))
  await reopen('afterUp')
  await page.setViewportSize(original)
}
