import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createTestDatabase } from './test-database.js'

// Sobe a API real (index.js) em porta efêmera com o banco emulado para
// provar a regra de acesso: navegar entre painéis públicos não exige
// login, painel privado exige conta autenticada e toda alteração exige
// login (anônimo recebe 401).
const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'monitoring-public-access-'))
process.env.APP_DATA_DIR = temporaryDirectory
process.env.API_PORT = '0'
process.env.API_HOST = '127.0.0.1'
const testDatabase = createTestDatabase()
const { setApplicationDatabaseForTests } = await import('./app-database.js')
setApplicationDatabaseForTests(testDatabase)
const { authenticateUser, createInitialAdmin, initializeAuthStore } = await import('./auth.js')
await createInitialAdmin('NTI', 'senha-inicial-segura-123')
await initializeAuthStore()
const { server } = await import('./index.js')
const { DEFAULT_DASHBOARD_CONFIG, updateDashboardConfig } = await import('./dashboard-config.js')

await new Promise((resolve) => server.listening ? resolve() : server.once('listening', resolve))
const port = server.address().port
const session = await authenticateUser('nti', 'senha-inicial-segura-123', '127.0.0.10')
const anonymous = (route, options = {}) => fetch(`http://127.0.0.1:${port}${route}`, options)
const asAdmin = (route, options = {}) => fetch(`http://127.0.0.1:${port}${route}`, {
  headers: { cookie: `nti_pulse_session=${session.token}` },
  ...options,
})

after(async () => {
  await new Promise((resolve) => server.close(resolve))
  await rm(temporaryDirectory, { recursive: true, force: true })
})

test('an anonymous reader only sees public dashboards and cannot change anything', async () => {
  const base = structuredClone(DEFAULT_DASHBOARD_CONFIG)
  const publicId = base.dashboards[0].id
  base.dashboards.push({
    ...structuredClone(base.dashboards[0]),
    id: 'painel-secreto',
    title: 'Painel privado da diretoria',
    visibility: 'private',
  })
  // Painel padrão privado: o anônimo precisa cair em um visível.
  base.activeDashboardId = 'painel-secreto'
  base.defaultDashboardId = 'painel-secreto'
  await updateDashboardConfig(() => base)

  const anonymousConfig = await anonymous('/api/dashboard-config')
  assert.equal(anonymousConfig.status, 200)
  const anonymousBody = await anonymousConfig.json()
  assert.equal(anonymousBody.dashboards.some((item) => item.id === 'painel-secreto'), false)
  assert.equal(anonymousBody.dashboards.some((item) => item.id === publicId), true)
  assert.notEqual(anonymousBody.defaultDashboardId, 'painel-secreto')
  assert.notEqual(anonymousBody.activeDashboardId, 'painel-secreto')

  const adminConfig = await asAdmin('/api/dashboard-config')
  assert.equal(adminConfig.status, 200)
  const adminBody = await adminConfig.json()
  assert.equal(adminBody.dashboards.some((item) => item.id === 'painel-secreto'), true)

  const anonymousWrite = await anonymous('/api/dashboard-config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseConfig: adminBody }),
  })
  assert.equal(anonymousWrite.status, 401)

  const anonymousAcknowledge = await anonymous('/api/alerts/algum-id/acknowledge', { method: 'POST' })
  assert.equal(anonymousAcknowledge.status, 401)

  const anonymousUsers = await anonymous('/api/users')
  assert.equal(anonymousUsers.status, 401)
})
