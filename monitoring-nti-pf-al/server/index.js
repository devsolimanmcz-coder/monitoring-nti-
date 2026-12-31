import 'dotenv/config'
import compression from 'compression'
import express from 'express'
import { existsSync } from 'node:fs'
import path from 'node:path'
import mysql from 'mysql2/promise'
import { fileURLToPath } from 'node:url'
import {
  addUser,
  authenticateUser,
  deleteUser,
  getAuthenticatedUser,
  initializeAuthStore,
  listUsers,
  revokeSession,
  updateUser,
} from './auth.js'
import {
  CATALOG_HOSTS_QUERY,
  CATALOG_QUERY,
  ITEM_TYPE_BATCH_QUERY,
  ITEM_TYPE_QUERY,
  UPS_TRIGGERS_QUERY,
} from './queries.js'
import { evaluateAlerts } from './alert-engine.js'
import {
  mergeDashboardConfig,
  mergeImportedConfig,
  readDashboardConfig,
  updateDashboardConfig,
} from './dashboard-config.js'
import {
  assertModeratorConfigUpdate,
  assertViewerOwnDashboardsUpdate,
} from './dashboard-permissions.js'
import {
  closeApplicationDatabase,
  getApplicationDatabase,
  initializeApplicationDatabase,
} from './app-database.js'
import { fetchDashboardData } from './zabbix-dashboard.js'

// Proteção "sempre no ar": esta API alimenta a TV e roda sob `node --watch`,
// que NÃO reinicia o processo após um crash (ele fica esperando mudança de
// arquivo). Por isso uma falha isolada — tipicamente um timeout do banco
// Zabbix que vira rejection sem tratamento — não pode derrubar o processo
// inteiro. Registramos os handlers ANTES de qualquer await/startup para
// pegar também o que explodir na inicialização: logamos com destaque e
// seguimos servindo (a TV prefere dados parciais a uma tela morta).
process.on('unhandledRejection', (reason) => {
  console.error('Promise rejeitada sem tratamento (API segue no ar):', reason?.stack || reason)
})
process.on('uncaughtException', (error) => {
  console.error('Exceção não capturada (API segue no ar):', error?.stack || error)
})

const app = express()
app.use(express.json({ limit: '1mb' }))
app.use(compression())
const port = Number(process.env.API_PORT || 3001)
const host = process.env.API_HOST || '127.0.0.1'
const SESSION_COOKIE = 'nti_pulse_session'
const HISTORY_RANGES = new Map([
  ['15m', 900],
  ['1h', 3600],
  ['3h', 10800],
  ['6h', 21600],
  ['24h', 86400],
  ['7d', 604800],
  ['30d', 2592000],
])

let pool

function readSessionToken(request) {
  const cookies = request.headers.cookie || ''
  for (const cookie of cookies.split(';')) {
    const [name, ...value] = cookie.trim().split('=')
    if (name === SESSION_COOKIE) return decodeURIComponent(value.join('='))
  }
  return ''
}

function setSessionCookie(response, token) {
  response.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    path: '/',
    // 30 dias: acompanha a sessão do servidor (renovação deslizante). O
    // cookie gira a cada request autenticado, então enquanto a tela
    // consome dados ele nunca morre — a TV nunca pede login.
    maxAge: 30 * 24 * 60 * 60 * 1000,
  })
}

function clearSessionCookie(response) {
  response.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    path: '/',
  })
}

function requireAuth(request, response, next) {
  const user = getAuthenticatedUser(readSessionToken(request))
  if (!user) {
    response.status(401).json({ error: 'Entre na sua conta para continuar.' })
    return
  }
  request.authUser = user
  request.authToken = readSessionToken(request)
  // Gira o cookie a cada request: a validade do navegador acompanha a
  // atividade da tela (mesma política deslizante da sessão no servidor).
  setSessionCookie(response, request.authToken)
  next()
}

function requireRole(...roles) {
  return (request, response, next) => {
    if (!roles.includes(request.authUser?.role)) {
      response.status(403).json({ error: 'Seu grupo não tem permissão para esta ação.' })
      return
    }
    next()
  }
}

// Visibilidade por conta: administradores veem tudo; as demais contas veem
// painéis públicos, os criados por elas e os atribuídos pelo administrador.
function visibleDashboardsForUser(dashboards, user) {
  if (user.role === 'administrator') return dashboards
  return dashboards.filter((item) => (
    item.visibility === 'public'
    || item.ownerId === user.id
    || user.dashboardIds.includes(item.id)
  ))
}

function filteredConfigForUser(config, user) {
  const dashboards = visibleDashboardsForUser(config.dashboards, user)
  if (user.role === 'administrator' || dashboards.length === config.dashboards.length) return config
  if (!dashboards.length) return null
  return {
    ...config,
    dashboards,
    activeDashboardId: dashboards.some((item) => item.id === config.activeDashboardId)
      ? config.activeDashboardId
      : dashboards[0].id,
    defaultDashboardId: dashboards.some((item) => item.id === config.defaultDashboardId)
      ? config.defaultDashboardId
      : dashboards[0].id,
  }
}

// Anônimo (sem login) enxerga apenas painéis públicos: painel privado
// exige conta autenticada. Os ids padrão são ajustados para um painel
// visível, senão o cliente cairia num painel que não consegue abrir.
function configForAnonymous(config) {
  const dashboards = (config.dashboards || []).filter((item) => item.visibility !== 'private')
  if (dashboards.length === (config.dashboards || []).length) return config
  if (!dashboards.length) {
    return { ...config, dashboards: [], activeDashboardId: '', defaultDashboardId: '' }
  }
  return {
    ...config,
    dashboards,
    activeDashboardId: dashboards.some((item) => item.id === config.activeDashboardId)
      ? config.activeDashboardId
      : dashboards[0].id,
    defaultDashboardId: dashboards.some((item) => item.id === config.defaultDashboardId)
      ? config.defaultDashboardId
      : dashboards[0].id,
  }
}

async function userCanReadHistoryItems(user, itemIds) {
  // Anônimo (navegação pública) lê apenas itens de painéis públicos;
  // contas com papel de visualização, também os painéis atribuídos ou
  // criados por elas. Demais papéis leem qualquer item.
  if (user && user.role !== 'view') return true
  const config = await readDashboardConfig()
  const permittedIds = new Set(config.dashboards
    .filter((dashboard) => (
      user
        ? dashboard.visibility === 'public'
          || dashboard.ownerId === user.id
          || user.dashboardIds.includes(dashboard.id)
        : dashboard.visibility === 'public'
    ))
    .flatMap((dashboard) => [
      ...dashboard.widgets.flatMap((widget) => widget.itemIds || [widget.itemId]),
      ...dashboard.connections.flatMap((connection) => Object.values(
        connection.trafficItems || (connection.trafficItem ? {
          [connection.trafficItem.key?.toLowerCase().includes('net.if.out') ? 'sent' : 'received']: connection.trafficItem,
        } : {}),
      ).map((item) => item.itemId)),
    ])
    .map(Number))
  return itemIds.every((itemId) => permittedIds.has(itemId))
}

function getPool() {
  const required = ['DB_HOST', 'DB_NAME', 'DB_USER', 'DB_PASSWORD']
  const missing = required.filter((key) => !process.env[key])

  if (missing.length) {
    throw new Error(`Configuração ausente no .env: ${missing.join(', ')}`)
  }

  if (!pool) {
    pool = mysql.createPool({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT || 3306),
      database: process.env.DB_NAME,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      waitForConnections: true,
      connectionLimit: Number(process.env.DB_CONNECTION_LIMIT || 5),
      maxIdle: 2,
      idleTimeout: 60_000,
      queueLimit: 20,
      enableKeepAlive: true,
      decimalNumbers: true,
    })
  }

  return pool
}

function toNullableNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

app.post('/api/auth/login', async (request, response) => {
  try {
    const session = await authenticateUser(request.body?.username, request.body?.password, request.ip)
    const user = session.user
    // Mantém o mesmo critério do /api/auth/me: a lista de painéis da conta
    // visualizadora é a de painéis visíveis (públicos + próprios + atribuídos).
    const nextUser = user.role === 'view'
      ? await readDashboardConfig()
          .then((config) => ({ ...user, dashboardIds: visibleDashboardsForUser(config.dashboards, user).map((item) => item.id) }))
          .catch(() => user)
      : user
    setSessionCookie(response, session.token)
    response.json({ user: nextUser, expiresIn: session.expiresIn })
  } catch (error) {
    response.status(error.code ? 500 : 401).json({ error: error.message })
  }
})

app.get('/api/auth/me', requireAuth, async (request, response) => {
  const user = request.authUser
  // Contas visualizadoras recebem a lista de painéis que realmente enxergam
  // (públicos + criados por elas + atribuídos); o front-end usa essa lista
  // para redirecionar e liberar a criação do primeiro painel.
  if (user.role !== 'view') {
    response.json({ user })
    return
  }
  const config = await readDashboardConfig()
  response.json({
    user: { ...user, dashboardIds: visibleDashboardsForUser(config.dashboards, user).map((item) => item.id) },
  })
})

app.post('/api/auth/logout', async (request, response) => {
  try {
    await revokeSession(readSessionToken(request))
  } catch (error) {
    console.error('Falha ao encerrar sessão no armazenamento:', error.message)
    clearSessionCookie(response)
    response.status(500).json({ error: 'Não foi possível encerrar a sessão no servidor.' })
    return
  }
  clearSessionCookie(response)
  response.status(204).end()
})

app.get('/api/users', requireAuth, requireRole('administrator'), (_request, response) => {
  response.json(listUsers())
})

app.post('/api/users', requireAuth, requireRole('administrator'), async (request, response) => {
  try {
    const config = await readDashboardConfig()
    const validDashboardIds = new Set(config.dashboards.map((item) => item.id))
    response.status(201).json(await addUser(request.body || {}, validDashboardIds))
  } catch (error) {
    response.status(error.code ? 500 : 400).json({ error: error.message || 'Não foi possível criar o usuário.' })
  }
})

app.patch('/api/users/:userId', requireAuth, requireRole('administrator'), async (request, response) => {
  try {
    const config = await readDashboardConfig()
    const validDashboardIds = new Set(config.dashboards.map((item) => item.id))
    response.json(await updateUser(request.params.userId, {
      ...request.body,
      requesterId: request.authUser.id,
    }, validDashboardIds))
  } catch (error) {
    response.status(error.code ? 500 : 400).json({ error: error.message || 'Não foi possível atualizar o usuário.' })
  }
})

app.delete('/api/users/:userId', requireAuth, requireRole('administrator'), async (request, response) => {
  try {
    await deleteUser(request.params.userId, request.authUser.id)
    response.status(204).end()
  } catch (error) {
    response.status(error.code ? 500 : 400).json({ error: error.message || 'Não foi possível excluir o usuário.' })
  }
})

app.get('/api/health', async (_request, response) => {
  const checks = await Promise.allSettled([
    Promise.resolve().then(() => getPool().query('SELECT 1')),
    Promise.resolve().then(() => getApplicationDatabase().query('SELECT 1')),
  ])
  const [zabbixCheck, applicationCheck] = checks
  if (zabbixCheck.status === 'rejected') {
    console.error('Health check do banco Zabbix falhou:', zabbixCheck.reason.message)
  }
  if (applicationCheck.status === 'rejected') {
    console.error('Health check do banco da aplicação falhou:', applicationCheck.reason.message)
  }
  const zabbixDatabase = zabbixCheck.status === 'fulfilled' ? 'connected' : 'unavailable'
  const applicationDatabase = applicationCheck.status === 'fulfilled' ? 'connected' : 'unavailable'
  const errors = []
  if (zabbixCheck.status === 'rejected') {
    errors.push(zabbixCheck.reason.message.startsWith('Configuração ausente')
      ? zabbixCheck.reason.message
      : 'Não foi possível conectar ao banco do Zabbix; confira as configurações DB_*.')
  }
  if (applicationCheck.status === 'rejected') {
    errors.push(applicationCheck.reason.message.startsWith('Configuração ausente')
      ? applicationCheck.reason.message
      : 'Não foi possível conectar ao banco da aplicação; confira as configurações APP_DB_*.')
  }
  const status = errors.length ? 'error' : 'ok'
  response.status(errors.length ? 503 : 200).json({
    status,
    zabbixDatabase,
    applicationDatabase,
    ...(errors.length ? { errors } : {}),
  })
})

// Ler o layout dos painéis é público (navegar não exige login); havendo
// sessão, aplica-se o filtro por conta. Anônimo vê apenas painéis
// públicos — painel privado exige login. Alterar continua exigindo login.
app.get('/api/dashboard-config', async (request, response) => {
  try {
    const fullConfig = await readDashboardConfig()
    const user = getAuthenticatedUser(readSessionToken(request))
    const config = user ? filteredConfigForUser(fullConfig, user) : configForAnonymous(fullConfig)
    if (!config) {
      // Conta sem nenhum painel visível ainda: devolve uma configuração
      // válida e vazia para que o usuário possa criar o próprio painel.
      response.json({ ...fullConfig, dashboards: [], activeDashboardId: '', defaultDashboardId: '' })
      return
    }
    response.json(config)
  } catch (error) {
    console.error('Leitura da configuração do dashboard falhou:', error.message)
    response.status(500).json({ error: 'Não foi possível ler a configuração do painel.' })
  }
})

app.put('/api/dashboard-config', requireAuth, async (request, response) => {
  try {
    const { baseConfig, ...incomingConfig } = request.body || {}
    if (!baseConfig) {
      const error = new Error('Esta tela está com uma versão antiga da configuração. Recarregue o painel antes de salvar.')
      error.statusCode = 428
      throw error
    }
    // O painel inicial é definido apenas pelo administrador. As demais
    // contas enviam o valor que receberam na visão filtrada (o primeiro
    // painel visível), que não pode valer como alteração da escolha global.
    if (request.authUser.role !== 'administrator') {
      incomingConfig.defaultDashboardId = baseConfig.defaultDashboardId
    }
    const saved = await updateDashboardConfig((persisted) => {
      const merged = mergeDashboardConfig(persisted, incomingConfig, baseConfig)
      if (request.authUser.role === 'moderator') assertModeratorConfigUpdate(persisted, merged)
      if (request.authUser.role === 'view') assertViewerOwnDashboardsUpdate(request.authUser, persisted, merged)
      return merged
    })
    // A resposta respeita a visibilidade da conta: o front-end usa o
    // payload para atualizar o estado, então nunca pode receber painéis
    // que a conta não enxerga.
    if (request.authUser.role === 'administrator') {
      response.json(saved)
      return
    }
    const visible = filteredConfigForUser(saved, request.authUser)
    if (visible) {
      response.json(visible)
      return
    }
    response.json({ ...saved, dashboards: [], activeDashboardId: '', defaultDashboardId: '' })
  } catch (error) {
    console.error('Salvamento da configuração do dashboard falhou:', error.message)
    response.status(error.statusCode || (error.code ? 500 : 400)).json({
      error: error.code
        ? 'Não foi possível salvar a configuração do painel no banco da aplicação.'
        : error.message || 'Não foi possível salvar a configuração do painel.',
    })
  }
})

app.get('/api/backup/export', requireAuth, requireRole('administrator'), async (_request, response) => {
  try {
    const config = await readDashboardConfig()
    const stamp = new Date().toISOString().slice(0, 10)
    response.setHeader('Content-Disposition', `attachment; filename="ntibix-paineis-${stamp}.json"`)
    response.json({
      format: 'ntibix-config',
      version: 1,
      exportedAt: new Date().toISOString(),
      dashboardCount: config.dashboards.length,
      config,
    })
  } catch (error) {
    console.error('Exportação dos painéis falhou:', error.message)
    response.status(500).json({ error: 'Não foi possível exportar os painéis.' })
  }
})

app.post('/api/backup/import', requireAuth, requireRole('administrator'), async (request, response) => {
  const body = request.body || {}
  const mode = body.mode === 'replace' ? 'replace' : 'merge'
  if (body.format !== 'ntibix-config' || !body.config || typeof body.config !== 'object' || Array.isArray(body.config)) {
    response.status(400).json({ error: 'Arquivo inválido. Selecione o JSON gerado pelo botão Exportar painéis.' })
    return
  }
  try {
    const imported = await updateDashboardConfig((current) => mergeImportedConfig(current, body.config, mode))
    response.json({ mode, dashboards: imported.dashboards.length })
  } catch (error) {
    console.error('Importação dos painéis falhou:', error.message)
    response.status(error.code ? 500 : 400).json({
      error: error.code
        ? 'Não foi possível importar os painéis no banco da aplicação.'
        : error.message || 'Não foi possível importar os painéis.',
    })
  }
})

// Leituras de catálogo/histórico/dashboard são públicas (navegação
// livre entre dashboards e painéis); alterações continuam exigindo login.
app.get('/api/catalog', async (request, response) => {
  try {
    const hostIdValue = request.query.hostId
    const hostId = hostIdValue === undefined ? 0 : Number(hostIdValue)
    if (!Number.isSafeInteger(hostId) || hostId < 0) {
      response.status(400).json({ error: 'Equipamento inválido para consultar o catálogo.' })
      return
    }
    const pageValue = request.query.page === undefined ? 0 : Number(request.query.page)
    if (!Number.isSafeInteger(pageValue) || pageValue < 0 || pageValue > 100_000) {
      response.status(400).json({ error: 'Página do catálogo inválida.' })
      return
    }
    const search = typeof request.query.search === 'string' ? request.query.search.trim().slice(0, 100) : ''
    const pattern = search ? `%${search}%` : ''
    const [rows] = await getPool().execute(CATALOG_QUERY, [
      hostId, hostId, search, pattern, pattern, pageValue * 100,
    ])
    response.json(rows.map((row) => ({
      itemId: Number(row.itemid),
      hostId: Number(row.hostid),
      hostName: row.host,
      itemName: row.item_name,
      key: row.key_,
      valueType: Number(row.value_type),
      unit: row.units || '',
    })))
  } catch (error) {
    console.error('Consulta do catálogo de métricas falhou:', error.message)
    response.status(503).json({ error: 'Não foi possível consultar os equipamentos e itens numéricos do Zabbix.' })
  }
})

app.get('/api/catalog/hosts', async (_request, response) => {
  try {
    const [rows] = await getPool().query(CATALOG_HOSTS_QUERY)
    response.json(rows.map((row) => ({ hostId: Number(row.hostid), hostName: row.host })))
  } catch (error) {
    console.error('Consulta de equipamentos do catálogo falhou:', error.message)
    response.status(503).json({ error: 'Não foi possível consultar a lista de equipamentos do Zabbix.' })
  }
})

const HISTORY_TTL_MS = 5_000
const HISTORY_CACHE_LIMIT = 100
const historyCache = new Map()

function pruneHistoryCache(now) {
  for (const [key, entry] of historyCache) {
    if (now - entry.at >= HISTORY_TTL_MS) historyCache.delete(key)
  }
  while (historyCache.size > HISTORY_CACHE_LIMIT) {
    historyCache.delete(historyCache.keys().next().value)
  }
}

async function readBatchHistory(itemIds, range, seconds) {
  const database = getPool()
  const placeholders = itemIds.map(() => '?').join(',')
  const metadataQuery = ITEM_TYPE_BATCH_QUERY.replace('%s', placeholders)
  const [items] = await database.execute(metadataQuery, itemIds)
  const result = Object.fromEntries(items.map((item) => [Number(item.itemid), {
    item: {
      itemId: Number(item.itemid),
      hostName: item.host_name,
      itemName: item.item_name,
      unit: item.units || '',
    },
    range,
    points: [],
  }]))

  for (const [valueType, table] of [[0, 'history'], [3, 'history_uint']]) {
    const tableIds = items.filter((item) => Number(item.value_type) === valueType).map((item) => Number(item.itemid))
    if (!tableIds.length) continue
    const bucketSeconds = Math.max(1, Math.floor(seconds / 300))
    const recentSamples = tableIds.map(() => (
      `(SELECT itemid, bucket * ${bucketSeconds} AS clock, average_value AS value FROM (
        SELECT itemid, bucket, AVG(value) AS average_value FROM (
          SELECT itemid, FLOOR(clock / ${bucketSeconds}) AS bucket, value
          FROM ${table}
          WHERE itemid = ? AND clock >= UNIX_TIMESTAMP() - ?
        ) AS samples
        GROUP BY itemid, bucket
        ORDER BY bucket DESC
        LIMIT 300
      ) AS bucket_averages)`
    )).join(' UNION ALL ')
    const [rows] = await database.execute(
      `SELECT itemid, clock, value FROM (${recentSamples}) AS recent ORDER BY itemid, clock`,
      tableIds.flatMap((itemId) => [itemId, seconds]),
    )
    for (const row of rows) {
      const metric = result[Number(row.itemid)]
      metric.points.push({
        time: new Date(Number(row.clock) * 1000).toISOString(),
        value: toNullableNumber(row.value),
      })
    }
  }

  return result
}

app.get('/api/history', async (request, response) => {
  const rawIds = typeof request.query.itemIds === 'string' ? request.query.itemIds : ''
  const itemIds = [...new Set(rawIds.split(',').map(Number))]
  const range = typeof request.query.range === 'string' ? request.query.range : '1h'
  const seconds = HISTORY_RANGES.get(range)
  if (!rawIds || itemIds.length > 100 || itemIds.some((id) => !Number.isSafeInteger(id) || id <= 0) || !seconds) {
    response.status(400).json({ error: 'Lista de itens ou intervalo de histórico inválido.' })
    return
  }

  try {
    if (!await userCanReadHistoryItems(request.authUser, itemIds)) {
      response.status(403).json({ error: 'Esse histórico não pertence aos painéis atribuídos à sua conta.' })
      return
    }
    // Clientes que exibem os mesmos itens compartilham a consulta em lote.
    const key = `${range}:${[...itemIds].sort((a, b) => a - b).join(',')}`
    const now = Date.now()
    pruneHistoryCache(now)
    const cached = historyCache.get(key)
    let result = cached ? cached.data : null
    if (!result) {
      result = await readBatchHistory(itemIds, range, seconds)
      historyCache.set(key, { at: Date.now(), data: result })
    }
    response.json(result)
  } catch (error) {
    console.error('Consulta em lote do histórico falhou:', error.message)
    response.status(503).json({ error: 'Não foi possível consultar o histórico dos itens no Zabbix.' })
  }
})

app.get('/api/history/:itemId', async (request, response) => {
  const itemId = Number(request.params.itemId)
  const range = typeof request.query.range === 'string' ? request.query.range : '1h'
  const seconds = HISTORY_RANGES.get(range)
  if (!Number.isSafeInteger(itemId) || itemId <= 0 || !seconds) {
    response.status(400).json({ error: 'Item ou intervalo de histórico inválido.' })
    return
  }

  try {
    if (!await userCanReadHistoryItems(request.authUser, [itemId])) {
      response.status(403).json({ error: 'Esse histórico não pertence aos painéis atribuídos à sua conta.' })
      return
    }
    const database = getPool()
    const [items] = await database.execute(ITEM_TYPE_QUERY, [itemId])
    if (!items.length) {
      response.status(404).json({ error: 'Item numérico ativo não encontrado.' })
      return
    }
    const table = Number(items[0].value_type) === 3 ? 'history_uint' : 'history'
    const [rows] = await database.execute(
      `SELECT clock, value FROM ${table} WHERE itemid = ? AND clock >= UNIX_TIMESTAMP() - ? ORDER BY clock DESC LIMIT 1000`,
      [itemId, seconds],
    )
    response.json({
      item: {
        itemId,
        hostName: items[0].host_name,
        itemName: items[0].item_name,
        unit: items[0].units || '',
      },
      range,
      points: rows.reverse().map((row) => ({
        time: new Date(Number(row.clock) * 1000).toISOString(),
        value: toNullableNumber(row.value),
      })),
    })
  } catch (error) {
    console.error('Consulta de histórico falhou:', error.message)
    response.status(503).json({ error: 'Não foi possível consultar o histórico do item no Zabbix.' })
  }
})

// Leitura de alertas é pública (a TV exibe sem login); reconhecer
// continuam exigindo admin/moderador.
app.get('/api/alerts', async (_request, response) => {
  try {
    const config = await readDashboardConfig()
    response.json({ alerts: config.alerts, events: config.alertEvents, rules: config.alertRules })
  } catch (error) {
    console.error('Leitura dos alertas falhou:', error.message)
    response.status(500).json({ error: 'Não foi possível ler os alertas.' })
  }
})

app.post('/api/alerts/:alertId/acknowledge', requireAuth, requireRole('administrator', 'moderator'), async (request, response) => {
  try {
    let result
    await updateDashboardConfig((config) => {
      const alert = config.alerts.find((candidate) => candidate.id === request.params.alertId)
      if (!alert) {
        const error = new Error('Alerta não encontrado.')
        error.statusCode = 404
        throw error
      }
      if (alert.status === 'active') {
        alert.status = 'acknowledged'
        alert.acknowledgedAt = new Date().toISOString()
        alert.acknowledgedBy = request.authUser.username
        config.alertEvents.push({
          id: `${Date.now()}-${alert.id}`,
          alertId: alert.id,
          action: 'acknowledged',
          by: request.authUser.username,
          message: `Alerta reconhecido por ${request.authUser.username}.`,
          at: alert.acknowledgedAt,
        })
      }
      result = alert
      return config
    })
    response.json({ alert: result })
  } catch (error) {
    console.error('Reconhecimento do alerta falhou:', error.message)
    response.status(error.statusCode || 500).json({ error: error.statusCode === 404 ? error.message : 'Não foi possível reconhecer o alerta.' })
  }
})

const SNAPSHOT_TTL_MS = 5_000
const SNAPSHOT_STALE_MS = 60_000
let dashboardSnapshot = null
let dashboardSnapshotInFlight = null

async function fetchDashboardSnapshot() {
  const database = getPool()
  // Duas fases (itens -> últimos valores por itemid explícito) + triggers em
  // paralelo; evita os filesort das subqueries antigas em history_uint.
  const [{ icmpRows, serverRows, diskRows, upsRows }, [upsTriggerRows]] = await Promise.all([
    fetchDashboardData(database),
    database.query(UPS_TRIGGERS_QUERY),
  ])

  const upsTriggersByHost = new Map()
  for (const row of upsTriggerRows) {
    const triggers = upsTriggersByHost.get(row.host_name) || []
    triggers.push({
      id: String(row.triggerid),
      description: row.description,
      priority: Number(row.priority),
      startedAt: row.lastchange
        ? new Date(Number(row.lastchange) * 1000).toISOString()
        : null,
    })
    upsTriggersByHost.set(row.host_name, triggers)
  }

  const disksByHost = new Map()
  for (const row of diskRows) {
    const disks = disksByHost.get(row.host_name) || []
    disks.push({
      drive: row.drive,
      used_pct: toNullableNumber(row.used_pct),
      used_gib: toNullableNumber(row.used_gib),
      total_gib: toNullableNumber(row.total_gib),
    })
    disksByHost.set(row.host_name, disks)
  }

  return {
    updatedAt: new Date().toISOString(),
    icmp: icmpRows.map((row) => ({
      ...row,
      icmp_ms: toNullableNumber(row.icmp_ms),
      ping_value: toNullableNumber(row.ping_value),
      icmp_loss: toNullableNumber(row.icmp_loss),
      default_section_id: row.section_id,
    })),
    servers: serverRows.map((row) => ({
      host_name: row.host_name,
      status_text: row.status_text,
      last_metric_at: row.last_metric_clock
        ? new Date(Number(row.last_metric_clock) * 1000).toISOString()
        : null,
      cpu_pct: toNullableNumber(row.cpu_pct),
      ram_pct: toNullableNumber(row.ram_pct),
      ram_used_gib: toNullableNumber(row.ram_used_gib),
      ram_total_gib: toNullableNumber(row.ram_total_gib),
      disks: disksByHost.get(row.host_name) || [],
    })),
    ups: upsRows.map((row) => {
      const pingClock = row.ping_clock ? Number(row.ping_clock) : null
      const pingValue = toNullableNumber(row.ping_value)
      const triggers = upsTriggersByHost.get(row.host_name) || []
      const stalePing = pingValue === null || !pingClock || Math.floor(Date.now() / 1000) - pingClock > 180
      return {
        host_name: row.host_name,
        status_text: stalePing
          ? 'SEM DADOS'
          : pingValue === 0
            ? 'OFFLINE'
            : triggers.length
              ? 'ALERTA'
              : 'ONLINE',
        battery_pct: toNullableNumber(row.battery_pct),
        load_pct: toNullableNumber(row.load_pct),
        output_source: toNullableNumber(row.output_source),
        runtime_minutes: toNullableNumber(row.runtime_minutes),
        temperature_c: toNullableNumber(row.temperature_c),
        battery_status: toNullableNumber(row.battery_status),
        last_metric_at: row.last_metric_clock
          ? new Date(Number(row.last_metric_clock) * 1000).toISOString()
          : null,
        triggers,
      }
    }),
  }
}

function getDashboardSnapshot() {
  // Consolidam em uma consulta as atualizações de vários clientes feitas no
  // mesmo intervalo; em falha recente, serve o último snapshot por até 60s.
  const requestedAt = Date.now()
  if (dashboardSnapshot && requestedAt - dashboardSnapshot.at < SNAPSHOT_TTL_MS) {
    return Promise.resolve({ data: dashboardSnapshot.data, stale: false })
  }
  if (!dashboardSnapshotInFlight) {
    dashboardSnapshotInFlight = fetchDashboardSnapshot()
      .then((data) => {
        dashboardSnapshot = { at: Date.now(), data }
        return data
      })
      .finally(() => {
        dashboardSnapshotInFlight = null
      })
  }
  return dashboardSnapshotInFlight.then(
    (data) => ({ data, stale: false }),
    (error) => {
      if (dashboardSnapshot && requestedAt - dashboardSnapshot.at < SNAPSHOT_STALE_MS) {
        return { data: dashboardSnapshot.data, stale: true }
      }
      throw error
    },
  )
}

app.get('/api/dashboard', async (request, response) => {
  let snapshot
  try {
    snapshot = await getDashboardSnapshot()
  } catch (error) {
    console.error('Consulta do dashboard falhou:', error.message)
    response.status(503).json({
      error: error.message.startsWith('Configuração ausente')
        ? error.message
        : 'Falha ao consultar o banco Zabbix. Verifique a conexão e os privilégios SELECT.',
    })
    return
  }

  const dashboard = snapshot.data
  try {
    let savedConfig
    try {
      savedConfig = await updateDashboardConfig((config) => evaluateAlerts(config, dashboard))
    } catch (error) {
      console.error('Persistência dos alertas no banco da aplicação falhou:', error.message)
      response.status(503).json({ error: 'Falha ao salvar o estado dos alertas no banco da aplicação.' })
      return
    }
    const responseDashboard = {
      ...dashboard,
      ...(snapshot.stale ? { stale: true } : {}),
      alerts: savedConfig.alerts,
      alertEvents: savedConfig.alertEvents,
      preferences: savedConfig.preferences,
    }
    if (!request.authUser || request.authUser.role !== 'administrator') {
      // Anônimo: somente dados dos painéis públicos. Demais contas:
      // painéis públicos, próprios e atribuídos. Sem painéis visíveis a
      // lista de permissões fica vazia: todos os dados são filtrados.
      const dashboards = request.authUser
        ? filteredConfigForUser(savedConfig, request.authUser)?.dashboards || []
        : configForAnonymous(savedConfig).dashboards
      const permittedKinds = new Set(dashboards.flatMap((item) => item.sections.map((section) => section.kind)))
      const permittedHosts = new Set(dashboards.flatMap((item) => item.widgets.flatMap((widget) => [
        widget.hostName,
        ...(widget.items || []).map((metric) => metric.hostName),
      ]).filter(Boolean)))
      const permittedUpsHosts = new Set(dashboards.flatMap((item) => item.widgets
        .filter((widget) => widget.type === 'ups')
        .map((widget) => widget.hostName)))
      const canReadUpsSection = dashboards.some((item) => item.sections.some((section) => section.kind === 'ups'))
      responseDashboard.icmp = permittedKinds.has('icmp') ? responseDashboard.icmp : []
      responseDashboard.servers = permittedKinds.has('servers') ? responseDashboard.servers : []
      responseDashboard.ups = canReadUpsSection
        ? responseDashboard.ups
        : responseDashboard.ups.filter((ups) => permittedUpsHosts.has(ups.host_name))
      const visibleAlerts = responseDashboard.alerts.filter((alert) => (
        ['host_unavailable', 'collection_stale', 'high_latency', 'packet_loss'].includes(alert.type)
          ? permittedKinds.has('icmp') || permittedHosts.has(alert.hostName)
          : ['high_cpu', 'high_memory', 'disk_usage'].includes(alert.type)
            && (permittedKinds.has('servers') || permittedHosts.has(alert.hostName))
      ))
      const visibleAlertIds = new Set(visibleAlerts.map((alert) => alert.id))
      responseDashboard.alerts = visibleAlerts
      responseDashboard.alertEvents = responseDashboard.alertEvents.filter((event) => visibleAlertIds.has(event.alertId))
    }
    response.json(responseDashboard)
  } catch (error) {
    console.error('Montagem da resposta do dashboard falhou:', error.message)
    response.status(503).json({ error: 'Não foi possível montar a resposta do painel.' })
  }
})

app.use('/api', (request, response) => {
  response.status(404).json({ error: 'Este serviço da API não foi encontrado. Atualize a página e tente novamente.' })
})

// Em produção a API também serve o frontend compilado (npm run build).
const distDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist')
if (existsSync(distDirectory)) {
  app.use(express.static(distDirectory))
  app.use((request, response, next) => {
    if (request.method === 'GET' && !request.path.startsWith('/api')) {
      response.sendFile(path.join(distDirectory, 'index.html'))
      return
    }
    next()
  })
}

app.use((error, request, response, next) => {
  if (response.headersSent) {
    next(error)
    return
  }
  console.error(`Erro não tratado na API (${request.method} ${request.path}):`, error.message)
  const status = error.status === 400 || error.status === 413 ? error.status : 500
  const message = status === 400
    ? 'A solicitação contém dados inválidos. Revise os campos e tente novamente.'
    : status === 413
      ? 'A solicitação excede o limite permitido.'
      : 'O servidor encontrou um erro inesperado. Tente novamente ou contate o administrador.'
  response.status(status).json({ error: message })
})

await initializeApplicationDatabase()
await initializeAuthStore()
await readDashboardConfig()

// Exportado para os testes integracionais (que sobem a API em porta
// efêmera e fecham o servidor no final); em produção o listen é idêntico.
export const server = app.listen(port, host, () => {
  console.log(`API de monitoramento disponível em http://${host}:${port}`)
})

async function shutdown(signal) {
  console.log(`${signal} recebido; encerrando API...`)
  server.close(async (error) => {
    if (error) {
      console.error('Falha ao encerrar o servidor HTTP:', error)
      process.exitCode = 1
    }
    if (pool) await pool.end()
    await closeApplicationDatabase()
  })
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
