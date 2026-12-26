import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { button, configure, dialog, pauseVisitorResource, setResource, startSharing, stopSharing } from './control.mjs'
import { tap } from './visitor.mjs'

// Hold the first real request so a second tap can't replace its pending result.
export async function homeDownloads(page, desk, root, shot, record) {
  await configure(desk, 'open')
  const files = []
  for (const name of ['出发时间.txt', '会合地点.txt']) {
    const path = join(root, name)
    const bytes = Buffer.from(`手机收件：${name}`)
    await writeFile(path, bytes, { flag: 'wx' })
    const resource = await setResource(desk, { path, name, file: true })
    files.push({ name, path, bytes, id: resource.id })
  }
  await startSharing(desk)
  await page.setViewportSize({ width: 320, height: 568 })
  const visits = `${desk.origin}/api/auth/visit`
  const progress = record.homeProgress = { matchedFiles: 0, rejoined: 0, visitRequests: 0, listRequests: 0 }
  const bindings = []
  page.on('request', request => {
    if (request.url() === visits) progress.visitRequests++
    if (new URL(request.url()).pathname === '/api/files/list') progress.listRequests++
  })
  const [visit] = await Promise.all([page.waitForResponse(visits), page.goto(desk.origin)])
  const initialBinding = (await visit.json()).sessionBinding
  assert(visit.ok() && initialBinding)
  const original = await page.evaluateHandle(() => document)
  const home = page.getByRole('table', { name: '共享位置', exact: true })
  const [first, second] = files.map(f => button(home, `下载 ${f.name}`))
  await second.waitFor()
  const endpoint = `${desk.origin}/api/files/download-lease`
  const requests = []
  page.on('request', request => {
    if (request.url() === endpoint) {
      requests.push(request.postDataJSON())
      bindings.push(request.headers()['x-session-binding'])
    }
  })
  let release
  const gate = new Promise(resolve => { release = resolve })
  await page.route(endpoint, async route => {
    await gate
    await route.continue()
  }, { times: 1 })
  let firstDownload
  try {
    await Promise.all([page.waitForRequest(endpoint), tap(first)])
    await button(home, `打开 ${files[0].name}`).getByText('正在准备下载…', { exact: true }).waitFor()
    await button(home, `打开 ${files[1].name}`).getByText('请稍后下载', { exact: true }).waitFor()
    assert(await first.isDisabled() && await second.isDisabled())
    // A normal locator.tap() waits for the disabled button to be enabled again.
    // Tap its actual centre while the first lease is still outstanding instead.
    const point = await second.evaluate(el => {
      const r = el.getBoundingClientRect()
      const x = r.left + r.width / 2, y = r.top + r.height / 2
      if (r.width < 44 || r.height < 44 || r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) return
      if (el.contains(document.elementFromPoint(x, y))) return { x, y }
    })
    assert(point)
    await page.touchscreen.tap(point.x, point.y)
    assert.equal(await first.getAttribute('aria-description'), '正在准备下载…')
    assert.equal(await second.getAttribute('aria-description'), '正在准备另一项下载，请稍候。')
    await shot(page, 'visitor-home-pending', { fullPage: false })
    assert.equal(requests.length, 1)
    assert(await first.isDisabled() && await second.isDisabled() && await home.isVisible())
    // Register before unblocking the real response, even on fast loopback.
    firstDownload = page.waitForEvent('download')
  } finally {
    release()
  }
  for (const [index, file] of files.entries()) {
    const download = index ? (await Promise.all([page.waitForEvent('download'), tap(second)]))[0] : await firstDownload
    assert.deepEqual(await readFile(await download.path()), file.bytes)
    assert.equal(requests.length, index + 1)
    const selected = requests[index]
    assert(selected.dirId === file.id && selected.path === '' && selected.resourceVersion)
    assert(bindings[index] === initialBinding)
    assert(await home.isVisible() && await button(page, '发送文件').isVisible())
    progress.matchedFiles++
  }
  // Revoking access restarts the open service. Check each reconnect separately:
  // the document stays, the credential must change, and no user reload is needed.
  const inbox = desk.state.settings.resources.find(item => item.path === desk.inbox)
  assert(inbox)
  let binding = initialBinding
  for (const target of [files[0], inbox]) {
    const owner = desk.state.managementId
    const [joined] = await Promise.all([page.waitForResponse(visits), pauseVisitorResource(desk, target)])
    assert(owner && desk.state.managementId && desk.state.managementId !== owner)
    const identity = await joined.json()
    assert(joined.ok() && identity.authMethod === 'visitor' && identity.access === 'open')
    assert(identity.sessionBinding && identity.sessionBinding !== binding && identity.sessionBinding !== initialBinding)
    binding = identity.sessionBinding
    progress.rejoined++
    await first.waitFor({ state: 'detached' })
    if (target === inbox) await button(page, '发送文件').waitFor({ state: 'detached' })
    await second.waitFor()
    assert(await original.evaluate(doc => doc === document) && page.url() === `${desk.origin}/files`)
    assert.equal(await first.count(), 0)
    assert.equal(await button(page, '发送文件').count(), target === inbox ? 0 : 1)
  }
  assert.equal(progress.listRequests, 0)
  await shot(page, 'visitor-home-single', { fullPage: false })
  const [remaining] = await Promise.all([page.waitForEvent('download'), tap(second)])
  assert.deepEqual(await readFile(await remaining.path()), files[1].bytes)
  assert.equal(requests.length, 3)
  assert(requests[2].dirId === files[1].id && requests[2].path === '' && requests[2].resourceVersion)
  assert(bindings[2] === binding)
  await tap(button(home, `打开 ${files[1].name}`))
  await page.getByRole('table', { name: '文件列表', exact: true }).waitFor()
  await tap(button(page, '返回上级'))
  await second.waitFor()
  assert.equal(progress.listRequests, 1)
  assert.equal(requests.length, 3)
  assert(await original.evaluate(doc => doc === document))
  await page.goto('about:blank')
  await stopSharing(desk)
  return { blockedWhilePending: true, matchedFiles: files.length, singleRemainingMatched: true, leases: requests.length, returnedHome: true }
}

// This is a change *inside* a shared directory. No new share is published and
// the visitor should not have to back out, sign in again or reload the page.
export async function refreshFolder(page, desk, root, shot) {
  const folder = join(root, 'shared-folder')
  const subdir = '行程'
  const name = '车票-2.txt'
  const bytes = Buffer.from('新车票：周五出发\n')
  await mkdir(join(folder, subdir), { recursive: true })
  await writeFile(join(folder, subdir, '车票-1.txt'), 'original')
  await writeFile(join(folder, subdir, '地图.txt'), 'unrelated')
  await configure(desk, 'open')
  const library = await setResource(desk, { path: folder, name: '旅行资料', download: true, upload: false })
  await startSharing(desk)
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto(desk.origin)
  await tap(button(page, '打开 旅行资料'))
  await tap(button(page, `打开 ${subdir}`))
  const table = page.getByRole('table', { name: '文件列表', exact: true })
  await button(table, '下载 地图.txt').waitFor()
  const search = page.getByRole('searchbox', { name: '搜索名称' })
  const sort = page.getByRole('combobox', { name: '排序方式' })
  await search.fill('车票')
  await sort.selectOption('nameDesc')
  await tap(button(page, '切换到网格视图'))
  await button(table, '下载 车票-1.txt').waitFor()
  const downloadButton = button(table, `下载 ${name}`)
  assert.equal(await downloadButton.count(), 0)
  const url = page.url()
  let navigations = 0, visits = 0
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++ })
  page.on('request', request => { if (request.url() === `${desk.origin}/api/auth/visit`) visits++ })
  await writeFile(join(folder, subdir, name), bytes, { flag: 'wx' })
  const refresh = button(page, '刷新文件列表')
  const box = await refresh.boundingBox()
  assert(box && box.width >= 44 && box.height >= 44 && box.x >= 0 && box.x + box.width <= 320)
  const [response] = await Promise.all([page.waitForResponse(`${desk.origin}/api/files/list?*`), tap(refresh)])
  const params = new URL(response.url()).searchParams
  assert(response.ok() && params.get('dirId') === library.id && params.get('path') === subdir && params.get('page') === '1')
  assert((await response.json()).entries.some(row => row.name === name))
  await downloadButton.waitFor()
  assert.equal(page.url(), url)
  assert.equal(navigations, 0)
  assert.equal(visits, 0)
  assert.equal(await search.inputValue(), '车票')
  assert.equal(await sort.inputValue(), 'nameDesc')
  assert.equal(await table.getAttribute('data-layout'), 'grid')
  assert.equal(await button(table, '下载 地图.txt').count(), 0)
  assert.deepEqual(await table.getByRole('button', { name: /^下载 车票-/ }).evaluateAll(items =>
    items.map(item => item.getAttribute('aria-label'))), [`下载 ${name}`, '下载 车票-1.txt'])
  await shot(page, 'visitor-folder-refresh', { fullPage: false })
  const [download, issued] = await Promise.all([
    page.waitForEvent('download'), page.waitForResponse(`${desk.origin}/api/files/download-lease`), tap(downloadButton),
  ])
  const target = issued.request().postDataJSON()
  assert(issued.ok() && target.dirId === library.id && target.path === `${subdir}/${name}` && target.resourceVersion)
  assert.deepEqual(await readFile(await download.path()), bytes)

  // Let a second refresh finish only after the parent is on screen. A back
  // button that waits for the old request cannot complete this sequence.
  let resume
  const held = new Promise(resolve => { resume = resolve })
  const list = `${desk.origin}/api/files/list?*`
  await page.route(list, async route => { await held; await route.continue() }, { times: 1 })
  const child = button(table, `打开 ${subdir}`)
  let late
  try {
    ;[late] = await Promise.all([page.waitForRequest(list), tap(refresh)])
    assert.equal(new URL(late.url()).searchParams.get('path'), subdir)
    const [parent] = await Promise.all([page.waitForResponse(list), tap(button(page, '返回上级'))])
    const query = new URL(parent.url()).searchParams
    assert(parent.ok() && query.get('dirId') === library.id && !query.get('path'))
    await child.waitFor()
  } finally {
    resume()
  }
  const result = await late.response()
  assert(result?.ok() && (await result.json()).entries.some(row => row.name === name))
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
  assert(await child.isVisible() && await downloadButton.count() === 0)
  await page.goto('about:blank')
  await stopSharing(desk)
  return { sameLocation: true, viewPreserved: true, matchedBytes: bytes.length, returnedBeforeResponse: true }
}

// Use generated local files only, never a network image or a user's document.
async function populate(page, folder) {
  await mkdir(folder)
  execFileSync('python3', ['-B', fileURLToPath(new URL('./preview_fixtures.py', import.meta.url)), folder])
  const images = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 640
    canvas.height = 400
    const ctx = canvas.getContext('2d')
    return ['#3963bf', '#985942', '#466173', '#675693'].map((color, index) => {
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 640, 400)
      ctx.fillStyle = '#fff2cd'
      ctx.beginPath()
      ctx.arc(130 + index * 120, 150, 66, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = '#29345a'
      ctx.beginPath()
      ctx.moveTo(0, 340)
      ctx.lineTo(320, 200)
      ctx.lineTo(640, 300)
      ctx.lineTo(640, 400)
      ctx.lineTo(0, 400)
      ctx.fill()
      return canvas.toDataURL('image/png').split(',')[1]
    })
  })
  for (let i = 0; i < 48; i++) {
    await writeFile(join(folder, `IMG-${String(i).padStart(2, '0')}.png`), Buffer.from(images[i % images.length], 'base64'))
  }
}

export async function previewLibrary(page, desk, root, shot) {
  const folder = join(root, 'preview-library')
  await populate(page, folder)
  await configure(desk, 'open')
  const library = await setResource(desk, { path: folder, name: '旅行资料', download: true, upload: false })
  await startSharing(desk)
  await page.setViewportSize({ width: 320, height: 568 })
  const thumbnails = new Set()
  const documents = []
  let originals = 0, missingBinding = 0
  page.on('request', request => {
    const { pathname, searchParams } = new URL(request.url())
    if (pathname.startsWith('/api/files/download')) originals++
    if (pathname !== '/api/files/preview') return
    if (!request.headers()['x-session-binding'] || !searchParams.get('resourceVersion') || searchParams.get('dirId') !== library.id) missingBinding++
    if (searchParams.get('kind') === 'thumbnail') thumbnails.add(searchParams.get('path'))
    else documents.push(searchParams.get('path'))
  })
  await page.goto(desk.origin)
  await tap(button(page, '打开 旅行资料'))
  const first = button(page, '预览 IMG-00.png')
  await first.waitFor()
  assert.equal(thumbnails.size, 0)
  const search = page.getByRole('searchbox', { name: '搜索名称' })
  await search.fill('IMG-')
  await tap(button(page, '切换到网格视图'))
  const checkThumbnail = async name => {
    const item = button(page, `预览 ${name}`)
    await item.scrollIntoViewIfNeeded()
    const img = item.locator('img.file-thumbnail[alt=""]')
    await img.waitFor()
    assert(await img.evaluate(async el => {
      await el.decode()
      return el.src.startsWith('data:image/jpeg;base64,') && el.naturalWidth === 192 && el.naturalHeight === 120
    }))
    assert(thumbnails.has(name))
  }
  await checkThumbnail('IMG-00.png')
  await shot(page, 'visitor-photo-grid', { fullPage: false })
  assert(!thumbnails.has('IMG-47.png') && thumbnails.size < 48)
  const initiallyLoaded = thumbnails.size
  await checkThumbnail('IMG-47.png')
  assert.equal(documents.length, 0)
  assert.equal(originals, 0)
  await tap(button(page, '切换到列表视图'))
  await search.fill('')
  const sheet = dialog(page, '文件预览')
  const preview = sheet.locator('.document-preview')
  async function open(name) {
    await search.fill(name)
    await button(page, `预览 ${name}`).waitFor()
    assert.equal(documents.includes(name), false)
    await tap(button(page, `预览 ${name}`))
    await preview.getByRole('region', { name: '文档内容', exact: true }).waitFor()
    assert.equal(documents.at(-1), name)
    assert.equal(originals, 0)
  }
  async function close() {
    await tap(button(sheet, '关闭'))
    await sheet.waitFor({ state: 'hidden' })
  }
  await open('通知.docx')
  assert.equal(await preview.locator('pre').textContent(), '集合地点：<北门> & 展厅\n请在九点前到达。')
  await shot(page, 'visitor-document', { fullPage: false })
  await close()
  await open('用量.xlsx')
  await preview.locator('.document-cut').waitFor()
  assert((await preview.locator('.document-title').textContent()).includes('器材'))
  const cells = await preview.locator('table td').allTextContents()
  assert(cells.includes('三脚架') && cells.includes('12') && !cells.includes('45678'))
  await shot(page, 'visitor-worksheet', { fullPage: false })
  await close()
  await open('路线.pptx')
  assert.equal(await preview.locator('pre').textContent(), '上午：海边')
  await page.setViewportSize({ width: 568, height: 320 })
  await tap(button(sheet, '下一页'))
  await preview.locator('pre').filter({ hasText: '下午：灯塔' }).waitFor()
  await shot(page, 'visitor-slides', { fullPage: false })
  assert.deepEqual(documents, ['通知.docx', '用量.xlsx', '路线.pptx'])
  assert.equal(originals, 0)
  assert.equal(missingBinding, 0)
  assert((await preview.getByRole('status').innerText()).includes('预览 2/2'))
  // Only now request the three originals, after all preview-only paths have run.
  const matched = []
  for (const name of ['路线.pptx', '通知.docx', '用量.xlsx']) {
    const slides = name === '路线.pptx'
    if (!slides) await search.fill(name)
    const action = slides ? button(sheet, '下载文件') : button(page, `下载 ${name}`)
    const [download, lease] = await Promise.all([
      page.waitForEvent('download'), page.waitForResponse(`${desk.origin}/api/files/download-lease`), tap(action),
    ])
    const payload = lease.request().postDataJSON()
    assert(lease.ok() && payload.dirId === library.id && payload.path === name && payload.resourceVersion)
    assert.deepEqual(await readFile(await download.path()), await readFile(join(folder, name)))
    matched.push(name.split('.').at(-1))
    if (slides) await page.setViewportSize({ width: 320, height: 568 })
  }
  await page.goto('about:blank')
  await stopSharing(desk)
  return { images: 48, initiallyLoaded, scrolledToLast: true, documents: documents.length, originalsBeforeDownload: 0, matched }
}
