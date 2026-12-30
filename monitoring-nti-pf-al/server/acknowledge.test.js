import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createTestDatabase } from './test-database.js'

// Sobe a API real (index.js) em porta efêmera com o banco emulado, para
// provar que o Reconhecer persiste de ponta a ponta — foi a causa do
// "botão não funciona na TV": o estado do botão não garante que a
// escrita chegou ao banco.
const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'monitoring-ack-'))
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
const { updateDashboardConfig } = await import('./dashboard-config.js')

await new Promise((resolve) => server.listening ? resolve() : server.once('listening', resolve))
const port = server.address().port
const session = await authenticateUser('nti', 'senha-inicial-segura-123', '127.0.0.9')
const api = (route, options = {}) => fetch(`http://127.0.0.1:${port}${route}`, {
  headers: { cookie: `nti_pulse_session=${session.token}` },
  ...options,
})
const persistedConfig = async () => {
  const [rows] = await testDatabase.query('SELECT payload FROM app_dashboard_config')
  return JSON.parse(rows[0].payload)
}

after(async () => {
  await new Promise((resolve) => server.close(resolve))
  await rm(temporaryDirectory, { recursive: true, force: true })
})

test('persists an alert acknowledgement through the HTTP endpoint', async () => {
  const startedAt = new Date('2026-12-30T10:00:00.000Z').toISOString()
  await updateDashboardConfig((config) => {
    config.alerts.push({
      id: 'alert-ack-test',
      key: 'packet-loss:HOST-TESTE',
      hostName: 'HOST-TESTE',
      type: 'packet_loss',
      description: 'Perda de pacotes acima do limite: 5.00%',
      severity: 'warning',
      value: 5,
      threshold: 1.5,
      status: 'active',
      startedAt,
      lastOccurrence: startedAt,
      acknowledgedAt: null,
      resolvedAt: null,
    })
    return config
  })

  const response = await api('/api/alerts/alert-ack-test/acknowledge', { method: 'POST' })
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.alert.status, 'acknowledged')
  assert.ok(body.alert.acknowledgedAt)
  assert.equal(body.alert.acknowledgedBy, 'nti')

  // O que a TV depende: o reconhecimento chegou ao banco e permanece lá,
  // não apenas no estado do botão do navegador.
  const persisted = await persistedConfig()
  const persistedAlert = persisted.alerts.find((alert) => alert.id === 'alert-ack-test')
  assert.equal(persistedAlert.status, 'acknowledged')
  assert.equal(persistedAlert.acknowledgedAt, body.alert.acknowledgedAt)
  assert.equal(persistedAlert.acknowledgedBy, 'nti')
  assert.ok(persisted.alertEvents.some((event) => (
    event.alertId === 'alert-ack-test' && event.action === 'acknowledged' && event.by === 'nti'
  )))
})

test('acknowledging an already resolved alert keeps the 200 but changes nothing', async () => {
  await updateDashboardConfig((config) => {
    const alert = config.alerts.find((candidate) => candidate.id === 'alert-ack-test')
    alert.status = 'resolved'
    alert.resolvedAt = new Date('2026-12-30T11:00:00.000Z').toISOString()
    return config
  })
  const acknowledgedBefore = (await persistedConfig()).alerts
    .find((alert) => alert.id === 'alert-ack-test').acknowledgedAt

  const response = await api('/api/alerts/alert-ack-test/acknowledge', { method: 'POST' })
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.alert.status, 'resolved')
  const persistedAlert = (await persistedConfig()).alerts
    .find((alert) => alert.id === 'alert-ack-test')
  assert.equal(persistedAlert.status, 'resolved')
  assert.equal(persistedAlert.acknowledgedAt, acknowledgedBefore)
})

test('rejects the acknowledgement when the session is missing', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/api/alerts/alert-ack-test/acknowledge`, {
    method: 'POST',
  })
  assert.equal(response.status, 401)
})
