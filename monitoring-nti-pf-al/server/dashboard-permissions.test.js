import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  assertModeratorConfigUpdate,
  assertViewerOwnDashboardsUpdate,
} from './dashboard-permissions.js'

function baseConfig() {
  return {
    defaultDashboardId: 'operations',
    preferences: { refreshSeconds: 30 },
    alertRules: { cpuPct: 90 },
    connectivityLayout: { sections: [], hiddenIcmp: [], orderIcmp: [], assignments: {} },
    serverLayout: { sections: [], hiddenServers: [], orderServers: [], assignments: {} },
    dashboards: [{
      id: 'operations',
      title: 'Operações',
      type: 'general',
      favorite: true,
      sections: [{ id: 'network', title: 'Rede' }],
      widgets: [{ id: 'latency', title: 'Latência', itemId: 101 }],
      hiddenIcmp: [],
      hiddenServers: [],
      orderIcmp: ['router'],
      orderServers: [],
      assignments: { router: 'network' },
    }],
  }
}

test('allows moderators to add sections and widgets without removing existing ones', () => {
  const persisted = baseConfig()
  const incoming = structuredClone(persisted)
  incoming.dashboards[0].sections.push({ id: 'servers', title: 'Servidores' })
  incoming.dashboards[0].widgets.push({ id: 'cpu', title: 'CPU', itemId: 202 })

  assert.doesNotThrow(() => assertModeratorConfigUpdate(persisted, incoming))
})

test('rejects replacing an existing section with a newly added one', () => {
  const persisted = baseConfig()
  const incoming = structuredClone(persisted)
  incoming.dashboards[0].sections = [{ id: 'servers', title: 'Servidores' }]

  assert.throws(
    () => assertModeratorConfigUpdate(persisted, incoming),
    /não editar nem excluir as existentes/,
  )
})

test('rejects replacing an existing widget with a newly added one', () => {
  const persisted = baseConfig()
  const incoming = structuredClone(persisted)
  incoming.dashboards[0].widgets = [{ id: 'cpu', title: 'CPU', itemId: 202 }]

  assert.throws(
    () => assertModeratorConfigUpdate(persisted, incoming),
    /não editar nem excluir os existentes/,
  )
})

test('prevents moderators from resizing existing cards', () => {
  const persisted = baseConfig()
  const incoming = structuredClone(persisted)
  incoming.dashboards[0].cardSizes = { 'icmp:router': { width: 2, height: 3 } }

  assert.throws(
    () => assertModeratorConfigUpdate(persisted, incoming),
    /não podem redimensionar os cards existentes/,
  )
})

test('prevents moderators from removing connectivity sections or hosts', () => {
  const persisted = baseConfig()
  persisted.connectivityLayout.sections = [{ id: 'links', title: 'Links', kind: 'icmp' }]
  persisted.connectivityLayout.assignments = { router: 'links' }
  const incoming = structuredClone(persisted)
  incoming.connectivityLayout.sections = []
  incoming.connectivityLayout.assignments = {}

  assert.throws(
    () => assertModeratorConfigUpdate(persisted, incoming),
    /não editar nem excluir as existentes/,
  )
})

test('allows moderators to add server sections and rejects deleting them', () => {
  const persisted = baseConfig()
  const incoming = structuredClone(persisted)
  incoming.serverLayout.sections.push({ id: 'database', title: 'Banco de dados', kind: 'servers' })
  incoming.serverLayout.assignments.SERVER01 = 'database'
  assert.doesNotThrow(() => assertModeratorConfigUpdate(persisted, incoming))

  assert.throws(
    () => assertModeratorConfigUpdate(incoming, persisted),
    /não editar nem excluir as existentes/,
  )
})

test('prevents moderators from changing panel visibility or ownership', () => {
  const persisted = baseConfig()
  const incoming = structuredClone(persisted)
  incoming.dashboards[0].visibility = 'private'
  assert.throws(
    () => assertModeratorConfigUpdate(persisted, incoming),
    /visibilidade/,
  )

  const incomingOwner = structuredClone(persisted)
  incomingOwner.dashboards[0].ownerId = 'moderator-1'
  assert.throws(
    () => assertModeratorConfigUpdate(persisted, incomingOwner),
    /visibilidade/,
  )
})

function viewerConfig() {
  const shared = baseConfig()
  shared.dashboards[0].visibility = 'public'
  shared.dashboards[0].ownerId = null
  shared.dashboards.push({
    id: 'mine',
    title: 'Meu painel',
    type: 'general',
    favorite: false,
    visibility: 'private',
    ownerId: 'viewer-1',
    sections: [],
    widgets: [],
    hiddenIcmp: [],
    hiddenServers: [],
    orderIcmp: [],
    orderServers: [],
    assignments: {},
    cardSizes: {},
    connections: [],
  })
  return shared
}

const viewer = { id: 'viewer-1', role: 'view' }

test('lets viewers create panels with their own ownership', () => {
  const persisted = viewerConfig()
  const incoming = structuredClone(persisted)
  const mine = incoming.dashboards.find((item) => item.id === 'mine')
  incoming.dashboards.push({ ...mine, id: 'mine-copy' })
  assert.doesNotThrow(() => assertViewerOwnDashboardsUpdate(viewer, persisted, incoming))
})

test('lets viewers edit their own panels and toggle visibility', () => {
  const persisted = viewerConfig()
  const incoming = structuredClone(persisted)
  const mine = incoming.dashboards.find((item) => item.id === 'mine')
  mine.title = 'Meu painel v2'
  mine.visibility = 'public'
  mine.widgets.push({ id: 'latency', title: 'Latência', itemId: 101 })
  assert.doesNotThrow(() => assertViewerOwnDashboardsUpdate(viewer, persisted, incoming))
})

test('blocks viewers from editing panels they do not own', () => {
  const persisted = viewerConfig()
  const incoming = structuredClone(persisted)
  incoming.dashboards[0].title = 'Painel alterado'
  assert.throws(
    () => assertViewerOwnDashboardsUpdate(viewer, persisted, incoming),
    /só podem editar os painéis criados por eles/,
  )
})

test('blocks viewers from creating panels owned by someone else', () => {
  const persisted = viewerConfig()
  const incoming = structuredClone(persisted)
  incoming.dashboards.push({ ...incoming.dashboards[1], id: 'falsified', ownerId: 'viewer-2' })
  assert.throws(
    () => assertViewerOwnDashboardsUpdate(viewer, persisted, incoming),
    /só podem criar painéis próprios/,
  )
})

test('lets viewers delete their own panels but not others', () => {
  const persisted = viewerConfig()
  const ownOnly = structuredClone(persisted)
  ownOnly.dashboards = ownOnly.dashboards.filter((item) => item.id !== 'mine')
  assert.doesNotThrow(() => assertViewerOwnDashboardsUpdate(viewer, persisted, ownOnly))

  const otherRemoved = structuredClone(persisted)
  otherRemoved.dashboards = otherRemoved.dashboards.filter((item) => item.id !== 'operations')
  assert.throws(
    () => assertViewerOwnDashboardsUpdate(viewer, persisted, otherRemoved),
    /só podem excluir os painéis criados por eles/,
  )
})

test('blocks viewers from transferring ownership of their own panels', () => {
  const persisted = viewerConfig()
  const incoming = structuredClone(persisted)
  incoming.dashboards.find((item) => item.id === 'mine').ownerId = 'viewer-2'
  assert.throws(
    () => assertViewerOwnDashboardsUpdate(viewer, persisted, incoming),
    /propriedade/,
  )
})

test('blocks viewers from changing global settings', () => {
  const persisted = viewerConfig()
  const incoming = structuredClone(persisted)
  incoming.preferences = { refreshSeconds: 5 }
  assert.throws(
    () => assertViewerOwnDashboardsUpdate(viewer, persisted, incoming),
    /configurações globais/,
  )
})
