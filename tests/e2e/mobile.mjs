import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { button, configure, dialog, pauseVisitorResource, setResource, startSharing, stopSharing } from './control.mjs'
import { tap } from './visitor.mjs'

// One second of silent mono PCM. Exercise real range playback without external
// audio, media emulation or playing any files belonging to the desktop user.
function silentWav() {
  const bytes = Buffer.alloc(44 + 16000)
  bytes.write('RIFF')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(8000, 24)
  bytes.writeUInt32LE(16000, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(bytes.length - 44, 40)
  return bytes
}

export async function mobileWorkspace(page, desk, root, shot) {
  const library = join(root, 'media-readonly')
  const drop = join(root, 'mobile-inbox')
  await mkdir(library)
  await mkdir(drop)
  const message = 'Read-only mobile preview <tag> & 共享'
  await writeFile(join(library, 'example.txt'), message)
  await writeFile(join(library, 'silence.wav'), silentWav())
  await writeFile(join(library, 'pixel.png'), Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'))
  await writeFile(join(drop, 'hidden.txt'), 'Not listed')
  await configure(desk, 'open')
  await setResource(desk, { path: library, name: 'media-readonly', download: true, upload: false })
  const target = await setResource(desk, { path: drop, name: 'mobile-inbox' })
  await startSharing(desk)

  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto(desk.origin)
  const send = button(page, '发送文件')
  const libraryButton = button(page, '打开 media-readonly')
  await libraryButton.waitFor()
  assert.equal(await button(page, '打开 mobile-inbox').count(), 0)
  assert.equal(await page.getByText('hidden.txt').count(), 0)
  await tap(libraryButton)
  const sheet = dialog(page, '文件预览')
  for (const name of ['example.txt', 'pixel.png', 'silence.wav']) {
    await tap(button(page, `预览 ${name}`))
    await sheet.waitFor()
    if (name === 'example.txt') {
      const body = sheet.locator('pre')
      await body.waitFor()
      assert.equal(await body.textContent(), message)
      await shot(page, 'mobile-preview', { fullPage: false })
    } else if (name === 'pixel.png') {
      const image = sheet.locator('img')
      await image.evaluate(el => el.decode())
      assert(await image.evaluate(el => el.naturalWidth === 1 && el.naturalHeight === 1))
    } else {
      const audio = sheet.locator('audio')
      await audio.waitFor()
      assert(await audio.evaluate(el => el.controls && !el.autoplay && el.paused))
      await audio.evaluate(el => { void el.play().catch(() => {}) })
      await page.waitForFunction(() => document.querySelector('dialog[open] audio')?.currentTime > 0)
    }
    await tap(button(sheet, '关闭'))
    await sheet.waitFor({ state: 'hidden' })
    assert.equal(await send.count(), 0)
  }
  await shot(page, 'mobile-readonly')
  await tap(button(page, '返回上级'))
  const recipients = page.getByRole('combobox', { name: '收件位置', exact: true })
  await recipients.selectOption({ label: 'mobile-inbox' })
  assert.equal(await recipients.inputValue(), target.id)
  assert.equal(await page.getByText('hidden.txt').count(), 0)
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), tap(send)])
  const items = ['first.txt', 'second.txt'].map(name => ({ name, mimeType: 'text/plain', buffer: Buffer.from(name) }))
  await chooser.setFiles(items)
  await page.waitForURL(url => url.pathname === '/upload' && (url.searchParams.get('dir') || url.searchParams.get('dirId')) === target.id)
  await tap(button(page, '开始上传'))
  await page.locator('.upload-queue [data-status=success]').nth(1).waitFor()
  for (const item of items) assert.deepEqual(await readFile(join(drop, item.name)), item.buffer)
  assert.equal(await readFile(join(drop, 'hidden.txt'), 'utf8'), 'Not listed')
  assert.deepEqual(await readdir(desk.inbox), [])
  assert.deepEqual((await readdir(library)).sort(), ['example.txt', 'pixel.png', 'silence.wav'])
  await page.goto('about:blank')
  await pauseVisitorResource(desk, target)
  await stopSharing(desk)
}
