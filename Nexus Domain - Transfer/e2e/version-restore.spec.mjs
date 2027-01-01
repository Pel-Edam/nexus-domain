import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, expect } from '@playwright/test'

test('sign in, upload, download, and restore an earlier version', async ({ page }) => {
  const firstDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-e2e-'))
  const secondDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-e2e-'))
  const firstFile = path.join(firstDir, 'hello.txt')
  const secondFile = path.join(secondDir, 'hello.txt')
  fs.writeFileSync(firstFile, 'version one')
  fs.writeFileSync(secondFile, 'version two')

  await page.goto('/')
  await expect(page.locator('#welcome-go')).toBeVisible()
  await page.click('#welcome-go')
  await page.fill('#gate-name', 'Playwright Tester')
  await page.fill('#gate-code', '1234')
  await page.click('button[type="submit"]')
  await expect(page.locator('#app')).toBeVisible()

  // Upload the first version of the file.
  await page.setInputFiles('#file-input', firstFile)
  await expect(page.getByRole('button', { name: 'History' })).toBeVisible()

  // Upload a second version with the same name. The first version becomes history.
  await page.setInputFiles('#file-input', secondFile)
  await expect(page.getByText('1 saved copies')).toBeVisible()

  // Download the current version and check its contents.
  const firstDownload = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Get file' }).click()
  const downloadedCurrent = await firstDownload
  const currentPath = await downloadedCurrent.path()
  expect(fs.readFileSync(currentPath, 'utf8')).toBe('version two')

  // Open the file's history and bring back the earlier version.
  await page.getByRole('button', { name: 'History' }).click()
  await expect(page.locator('#drawer')).toBeVisible()
  await page.getByRole('button', { name: 'Make this current' }).click()
  await page.getByRole('button', { name: 'Bring it back' }).click()
  await expect(page.getByText('Brought that copy back')).toBeVisible()

  // Download again and confirm the restored contents.
  const secondDownload = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Get file' }).click()
  const downloadedRestored = await secondDownload
  const restoredPath = await downloadedRestored.path()
  expect(fs.readFileSync(restoredPath, 'utf8')).toBe('version one')
})
