import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { lstat, readdir } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { button, configure, dialog, startSharing, stopSharing } from './control.mjs'
import { tap } from './visitor.mjs'

export async function stopUpload(page, desk, root, shot) {
  return exerciseStop(page, desk, root, shot, false, {})
}

export async function stopStreamingUpload(page, desk, root, shot, record = {}) {
  return exerciseStop(page, desk, root, shot, true, record)
}

async function observePartialUpload(desk, panel, file, shot, record) {
  await button(desk.page, '传输').click()
  const task = panel.getByTestId('host-transfer').filter({ has: desk.page.getByText(file.name, { exact: true }) })
  const progress = task.locator('progress[value]:not([value="0"])')
  await progress.waitFor()
  const { bytes, total } = await progress.evaluate(el => ({ bytes: el.value, total: el.max }))
  record.hostBytes = bytes
  assert(total === file.buffer.length && bytes > 0 && bytes < total)
  assert((await task.innerText()).includes('接收'))
  await shot(desk.page, 'control-streaming-upload', { fullPage: false })
  // Check the actual partial file, not just Chromium's upload progress. The
  // server writes each chunk before making its byte count visible to the host.
  const entries = await readdir(desk.inbox)
  assert(entries.length === 1 && /^\.upload-.+\.tmp$/.test(entries[0]))
  const stage = await lstat(join(desk.inbox, entries[0]))
  record.stagedBytes = stage.size
  record.partialBeforeStop = stage.isFile() && stage.size >= bytes && stage.size < total
  assert(record.partialBeforeStop)
}

async function exerciseStop(page, desk, root, shot, streaming, record) {
  await configure(desk, 'open')
  const { origin, inbox } = desk
  assert(inbox.startsWith(join(root, 'data') + sep))
  const files = ['first', 'next'].map(label => ({
    name: `${label}-${randomUUID().slice(0, 8)}.txt`, mimeType: 'text/plain', buffer: Buffer.from(label),
  }))
  if (streaming) files[0].buffer = Buffer.alloc(4 * 1024 * 1024, 65)
  const panel = dialog(desk.page, '传输')
  const screenshot = streaming ? 'visitor-stop-streaming-upload' : 'visitor-stop-upload'
  const lease = `${origin}/api/files/upload-lease`
  const raw = `${origin}/api/files/upload-raw-by-lease`
  const cancel = `${origin}/t/upload-operation/cancel`
  let leases = 0, bodies = 0, cancellations = 0
  const count = request => {
    if (request.url() === lease) leases++
    if (request.url() === raw) bodies++
    if (request.url() === cancel) cancellations++
  }
  // Hold only the body. Neither issuing the lease nor cancelling the operation
  // is intercepted. Even a failing test must never forward a held upload.
  const held = []
  const hold = route => { held.push(route) }
  let network
  await startSharing(desk)
  try {
    const resources = desk.state.settings.resources
    assert(resources.length === 1 && resources[0].path === inbox && resources[0].allowUpload && !resources[0].allowDownload)
    assert.equal((await readdir(inbox)).length, 0)
    await page.setViewportSize({ width: 320, height: 568 })
    page.on('request', count)
    if (!streaming) await page.route(raw, hold)
    const [visit] = await Promise.all([page.waitForResponse(`${origin}/api/auth/visit`), page.goto(origin)])
    assert(visit.ok() && (await visit.json()).authMethod === 'visitor')
    await page.waitForURL(url => url.pathname === '/files')
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), tap(button(page, '发送文件'))])
    await chooser.setFiles(files)
    await page.waitForURL(url => url.pathname === '/upload')
    const queue = page.locator('.upload-queue')
    for (const file of files) await queue.getByText(file.name, { exact: true }).waitFor()
    if (streaming) {
      network = await page.context().newCDPSession(page)
      await network.send('Network.emulateNetworkConditions', {
        offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 128 * 1024,
      })
    }
    const [issued, body] = await Promise.all([
      page.waitForResponse(lease), page.waitForRequest(raw), tap(button(page, '开始上传')),
    ])
    assert(issued.ok() && issued.request().method() === 'POST' && body.method() === 'POST')
    const requested = issued.request().postDataJSON()
    const ticket = await issued.json()
    assert(requested.fileName === files[0].name && requested.fileSize === files[0].buffer.length)
    assert(requested.operationId && requested.operationId === ticket.operationId && ticket.operationToken)
    assert(ticket.lease && body.headers().authorization === `Bearer ${ticket.lease}`)

    const nav = page.locator('.workspace-bottom').getByRole('navigation', { name: '主导航' })
    await tap(nav.getByRole('link', { name: '首页', exact: true }))
    await page.waitForURL(url => url.pathname === '/files')
    const dock = page.getByRole('complementary', { name: '上传任务' })
    await tap(button(dock, '停止本轮上传'))
    const warning = dialog(page, '停止本轮上传？')
    await warning.getByText(files[0].name, { exact: true }).waitFor()
    await shot(page, screenshot, { fullPage: false })
    if (streaming) await observePartialUpload(desk, panel, files[0], shot, record)
    assert(held.length === (streaming ? 0 : 1) && bodies === 1 && leases === 1 && cancellations === 0)
    const [receipt] = await Promise.all([page.waitForResponse(cancel), tap(button(warning, '确认停止'))])
    assert(receipt.ok() && receipt.request().method() === 'POST')
    assert(await receipt.request().headerValue('authorization') === `Bearer ${ticket.operationToken}`)
    const { state } = await receipt.json()
    // A disconnected raw stream may reach the server first. Capture both
    // observations before comparing them; never copy arbitrary response data.
    const known = ['ready', 'uploading', 'committing', 'completed', 'cancelled', 'failed', 'unknown']
    record.cancelPostState = known.includes(state) ? state : 'unexpected'
    await warning.waitFor({ state: 'hidden' })
    // This action appears only once the whole batch has settled.
    const details = button(dock, '查看上传记录')
    await details.waitFor()
    const summary = await dock.getByRole('status').innerText()
    const skipped = '本轮已停止，1 个未发送'
    await dock.getByText(skipped, { exact: true }).waitFor()
    record.dockStatus = summary === '1 个已取消' ? 'cancelled' : summary === '1 个失败' ? 'error'
      : summary === '1 个结果待确认' ? 'unknown' : 'other'
    await tap(details)
    const history = dialog(page, '上传记录')
    const rows = history.getByRole('listitem')
    await rows.first().waitFor()
    await history.getByText(skipped, { exact: true }).waitFor()
    const status = await rows.first().getAttribute('data-status')
    record.firstUploadStatus = ['queued', 'uploading', 'success', 'error', 'cancelled', 'unknown', 'blocked'].includes(status) ? status : 'unexpected'
    await shot(page, `${screenshot}-result`, { fullPage: false })
    // The snapshot before tapping isn't a barrier against the host committing.
    // A lost race is not a passing stop, even if the UI reports it correctly.
    if (streaming && state !== 'cancelled' && state !== 'failed') {
      record.stopNotConfirmed = true
      if (state === 'unknown' || state === 'committing' || state === 'uploading') {
        record.pendingReceiptShown = record.dockStatus === 'unknown' && record.firstUploadStatus === 'unknown'
        assert(record.pendingReceiptShown)
      }
      assert.fail('In-flight cancellation was not established')
    }
    assert(state === 'cancelled' || (streaming && state === 'failed'))
    const expected = state === 'cancelled' ? 'cancelled' : 'error'
    assert.equal(record.dockStatus, expected)
    assert.equal(record.firstUploadStatus, expected)
    assert.equal(await rows.count(), 2)
    assert(await rows.first().getByText(files[0].name, { exact: true }).isVisible())
    if (state === 'cancelled') {
      await rows.first().getByText(/· 已取消$/).waitFor()
      assert.equal((await rows.first().innerText()).match(/已取消/g)?.length, 1)
      assert(!(await dock.innerText()).includes('失败'))
      assert(!(await history.innerText()).includes('失败'))
      await history.getByText('1 个已取消', { exact: true }).waitFor()
    } else {
      await rows.first().getByText(/· 上传失败$/).waitFor()
      assert(!(await history.innerText()).includes('已取消'))
      await history.getByText('1 个失败', { exact: true }).waitFor()
    }
    assert(await rows.last().getByText(files[1].name, { exact: true }).isVisible())
    assert.equal(await rows.last().getAttribute('data-status'), 'queued')
    await rows.last().getByText(/· 待上传$/).waitFor()
    if (streaming) {
      await panel.getByTestId('host-transfers-empty').filter({ hasText: '暂无传输任务' }).waitFor()
      assert.equal(await panel.getByTestId('host-transfer').count(), 0)
      record.hostCleared = true
    }
    assert(leases === 1 && bodies === 1 && held.length === (streaming ? 0 : 1) && cancellations === 1)
    const saved = (await readdir(inbox)).length
    assert.equal(saved, 0)
    return { leases, bodies, heldBodies: held.length, cancellations, cancelled: state === 'cancelled', queued: 1, saved }
  } finally {
    // The queued item deliberately keeps the beforeunload guard active.
    const leave = prompt => prompt.type() === 'beforeunload' ? prompt.accept() : prompt.dismiss()
    page.on('dialog', leave)
    try {
      if (!streaming) {
        // Chromium may already have discarded the route on xhr.abort().
        await Promise.allSettled(held.map(route => route.abort('aborted')))
        await page.unroute(raw, hold)
      }
      // Terminate any remaining XHR before removing the upload limit.
      await page.goto('about:blank').catch(() => page.close({ runBeforeUnload: false }))
    } finally {
      page.off('dialog', leave)
      page.off('request', count)
      try {
        if (network && !page.isClosed()) await network.detach()
      } finally {
        try {
          if (streaming && await panel.isVisible()) await button(panel, '关闭').click()
        } finally {
          await stopSharing(desk)
        }
      }
    }
  }
}
