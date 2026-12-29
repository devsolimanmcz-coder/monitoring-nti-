import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_DASHBOARD_CONFIG,
  mergeImportedConfig,
} from './dashboard-config.js'

function baseConfig() {
  return structuredClone(DEFAULT_DASHBOARD_CONFIG)
}

function configWithDashboards(...dashboards) {
  const config = baseConfig()
  config.dashboards = dashboards
  config.activeDashboardId = dashboards[0].id
  config.defaultDashboardId = dashboards[0].id
  return config
}

function dashboard(id, title) {
  const source = structuredClone(DEFAULT_DASHBOARD_CONFIG.dashboards[0])
  return { ...source, id, title, favorite: false }
}

test('merge keeps current dashboards not present in the import', () => {
  const current = configWithDashboards(
    dashboard('main', 'Painel principal'),
    dashboard('extras', 'Painel local extra'),
  )
  const imported = configWithDashboards(
    dashboard('main', 'Painel principal atualizado'),
    dashboard('rede', 'Painel de rede'),
  )

  const merged = mergeImportedConfig(current, imported, 'merge')
  assert.deepEqual(merged.dashboards.map((item) => item.id), ['main', 'extras', 'rede'])
  assert.equal(merged.dashboards.find((item) => item.id === 'main').title, 'Painel principal atualizado')
  assert.equal(merged.dashboards.find((item) => item.id === 'extras').title, 'Painel local extra')
})

test('merge keeps current preferences and active dashboard', () => {
  const current = configWithDashboards(dashboard('main', 'Painel principal'))
  current.preferences.refreshSeconds = 60
  current.preferences.theme = 'high-contrast'
  const imported = configWithDashboards(dashboard('main', 'Painel principal'))
  imported.preferences.refreshSeconds = 5
  imported.preferences.theme = 'light'

  const merged = mergeImportedConfig(current, imported, 'merge')
  assert.equal(merged.preferences.refreshSeconds, 60)
  assert.equal(merged.preferences.theme, 'high-contrast')
  assert.equal(merged.activeDashboardId, 'main')
})

test('replace applies the imported configuration as exported', () => {
  const current = configWithDashboards(dashboard('main', 'Painel principal'), dashboard('antigo', 'Painel antigo'))
  current.preferences.refreshSeconds = 60
  const imported = configWithDashboards(dashboard('rede', 'Painel de rede'))
  imported.preferences.refreshSeconds = 5

  const replaced = mergeImportedConfig(current, imported, 'replace')
  assert.deepEqual(replaced.dashboards.map((item) => item.id), ['rede'])
  assert.equal(replaced.preferences.refreshSeconds, 5)
})

test('import validates the dashboards before merging', () => {
  const current = configWithDashboards(dashboard('main', 'Painel principal'))
  const imported = configWithDashboards({ ...dashboard('ruim', 'Painel principal'), sections: null })
  assert.throws(() => mergeImportedConfig(current, imported, 'merge'), /Formato inválido para um painel./)
})

test('import rejects a payload without dashboards', () => {
  const current = configWithDashboards(dashboard('main', 'Painel principal'))
  const imported = baseConfig()
  imported.dashboards = []
  assert.throws(() => mergeImportedConfig(current, imported, 'replace'), /manter ao menos um painel/)
})
