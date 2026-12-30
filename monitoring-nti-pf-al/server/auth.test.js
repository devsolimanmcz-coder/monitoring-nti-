import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createTestDatabase } from './test-database.js'

const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'monitoring-auth-'))
process.env.APP_DATA_DIR = temporaryDirectory
const testDatabase = createTestDatabase()
const { setApplicationDatabaseForTests } = await import('./app-database.js')
setApplicationDatabaseForTests(testDatabase)
const {
  addUser,
  authenticateUser,
  createInitialAdmin,
  deleteUser,
  getAuthenticatedUser,
  initializeAuthStore,
  listUsers,
  updateUser,
} = await import('./auth.js')

await assert.rejects(initializeAuthStore(), /npm run create-admin/)
const administrator = await createInitialAdmin('NTI', 'senha-inicial-segura-123')
await initializeAuthStore()

after(async () => {
  await rm(temporaryDirectory, { recursive: true, force: true })
})

test('creates an administrator with supplied credentials and authenticates with a revocable session', async () => {
  assert.equal(administrator.username, 'nti')
  assert.equal(administrator.role, 'administrator')
  await assert.rejects(createInitialAdmin('weak-admin', '1234567'), /8 e 200 caracteres/)
  await assert.rejects(createInitialAdmin('other-admin', 'senha-inicial-segura-123'), /Já existe um administrador ativo/)
  const session = await authenticateUser('NTI', 'senha-inicial-segura-123', '127.0.0.1')
  assert.equal(session.user.username, 'nti')
  assert.equal(session.user.role, 'administrator')
  assert.equal(getAuthenticatedUser(session.token).id, session.user.id)

  await assert.rejects(authenticateUser('nti', 'senha-incorreta', '127.0.0.2'), /Usuário ou senha inválidos/)
})

test('persists session hashes without storing raw tokens', async () => {
  const [beforeLogin] = await testDatabase.query(
    'SELECT token_hash, user_id, expires_at FROM app_sessions',
  )
  const session = await authenticateUser('nti', 'senha-inicial-segura-123', '127.0.0.4')
  const [records] = await testDatabase.query(
    'SELECT token_hash, user_id, expires_at FROM app_sessions',
  )
  assert.equal(records.length, beforeLogin.length + 1)
  assert.equal(records.some((record) => record.token_hash === session.token), false)
  assert.equal(getAuthenticatedUser(session.token).username, 'nti')

  const { revokeSession } = await import('./auth.js')
  await revokeSession(session.token)
  const [afterLogout] = await testDatabase.query(
    'SELECT token_hash, user_id, expires_at FROM app_sessions',
  )
  assert.equal(afterLogout.length, beforeLogin.length)
})

test('does not lose accounts created concurrently', async () => {
  const validDashboardIds = new Set()
  await Promise.all([
    addUser({ username: 'parallel-one', password: 'senha-paralela-123', role: 'moderator' }, validDashboardIds),
    addUser({ username: 'parallel-two', password: 'senha-paralela-456', role: 'moderator' }, validDashboardIds),
  ])

  assert.equal(listUsers().some((user) => user.username === 'parallel-one'), true)
  assert.equal(listUsers().some((user) => user.username === 'parallel-two'), true)
})

test('manages viewer access, validates password strength, and revokes disabled accounts', async () => {
  const validDashboardIds = new Set(['network-dashboard', 'ops-dashboard'])
  await assert.rejects(addUser({
    username: 'viewer',
    password: 'short',
    role: 'view',
    dashboardIds: ['network-dashboard'],
  }, validDashboardIds), /8 e 200 caracteres/)

  const viewer = await addUser({
    username: 'viewer',
    password: 'segura-senha-123',
    role: 'view',
    dashboardIds: ['network-dashboard'],
  }, validDashboardIds)
  assert.deepEqual(viewer.dashboardIds, ['network-dashboard'])
  await assert.rejects(addUser({
    username: 'unassigned',
    password: 'segura-senha-123',
    role: 'view',
    dashboardIds: ['unknown-dashboard'],
  }, validDashboardIds), /Atribua apenas painéis existentes/)

  const session = await authenticateUser('viewer', 'segura-senha-123', '127.0.0.3')
  const updated = await updateUser(viewer.id, { disabled: true }, validDashboardIds)
  assert.equal(updated.disabled, true)
  assert.equal(getAuthenticatedUser(session.token), null)
  const [remainingSessions] = await testDatabase.query(
    'SELECT token_hash, user_id, expires_at FROM app_sessions',
  )
  assert.equal(remainingSessions.some((record) => record.user_id === viewer.id), false)
  assert.equal(listUsers().some((user) => user.username === 'viewer'), true)
  await deleteUser(viewer.id, administrator.id)
  assert.equal(listUsers().some((user) => user.username === 'viewer'), false)
})

test('prevents an administrator from removing their own access or the final admin', async () => {
  await assert.rejects(updateUser(administrator.id, {
    role: 'moderator',
    requesterId: administrator.id,
  }, new Set()), /próprio acesso/)
  await assert.rejects(deleteUser(administrator.id, 'another-admin'), /pelo menos uma conta administradora/)
})

test('keeps the session alive for an active screen and drops it after a long idle gap', async (t) => {
  const session = await authenticateUser('NTI', 'senha-inicial-segura-123', '127.0.0.7')
  const tokenHash = createHash('sha256').update(session.token).digest('hex')
  const readExpiry = async () => {
    const [rows] = await testDatabase.query(
      'SELECT token_hash, user_id, expires_at FROM app_sessions',
    )
    return rows.find((row) => row.token_hash === tokenHash)?.expires_at
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  const initialExpiry = await readExpiry()
  const hourMs = 60 * 60 * 1000

  // A TV faz poll a cada 30 segundos: 1h antes do vencimento (dentro do
  // limiar de renovação) o request desliza a validade para frente — uma
  // tela ativa nunca é deslogada.
  t.mock.timers.enable({ apis: ['Date'], now: initialExpiry - hourMs })
  assert.equal(getAuthenticatedUser(session.token).username, 'nti')
  await settle()
  const slidExpiry = await readExpiry()
  assert.equal(slidExpiry > initialExpiry, true)

  // Sem tráfego até passar o novo vencimento a sessão expira e é limpa.
  t.mock.timers.setTime(slidExpiry + 60 * 1000)
  assert.equal(getAuthenticatedUser(session.token), null)
  await settle()
  const [remaining] = await testDatabase.query(
    'SELECT token_hash, user_id, expires_at FROM app_sessions',
  )
  assert.equal(remaining.some((row) => row.token_hash === tokenHash), false)
  t.mock.timers.reset()
})
