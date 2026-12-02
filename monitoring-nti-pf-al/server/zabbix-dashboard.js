import {
  DASHBOARD_ITEMS_QUERY,
  buildLatestValuesQuery,
  buildLossAverageQuery,
} from './queries.js'

const STALE_AFTER_SECONDS = 180
const GIB_BYTES = 1073741824

function roundTo(value, digits) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null
  const factor = 10 ** digits
  return Math.sign(value) * Math.round(Math.abs(value) * factor) / factor
}

function compareLike(left, right) {
  const a = String(left).toUpperCase()
  const b = String(right).toUpperCase()
  return a === b ? 0 : a < b ? -1 : 1
}

function maxOf(values) {
  return values.length ? Math.max(...values) : null
}

function registerHost(hosts, row) {
  let host = hosts.get(row.host_name)
  if (!host) {
    host = { hostName: row.host_name, itemIds: new Map(), diskItemIds: new Map() }
    hosts.set(row.host_name, host)
  }
  return host
}

function pushItemId(target, key, itemId) {
  const ids = target.get(key) || []
  ids.push(itemId)
  target.set(key, ids)
}

function latestFields(latest, itemIds, field) {
  const values = []
  for (const itemId of itemIds) {
    const entry = latest.get(itemId)
    if (entry) values.push(entry[field])
  }
  return values
}

// Monta as linhas do dashboard em duas fases: primeiro os itens selecionados
// (tabela pequena) e depois os últimos valores por itemid explícito.
// Reproduz exatamente as linhas das consultas antigas de uma só peça
// (subqueries correlacionadas), que causavam filesorts em history_uint.
export async function fetchDashboardData(database) {
  const now = Math.floor(Date.now() / 1000)
  const [items] = await database.query(DASHBOARD_ITEMS_QUERY)

  const icmpEntries = new Map()
  const serverHosts = new Map()
  const upsHosts = new Map()
  const floatItemIds = new Set()
  const uintItemIds = new Set()
  const lossItemIds = new Set()

  for (const row of items) {
    const itemId = row.itemid === null ? null : Number(row.itemid)
    if (row.group_name === 'icmp') {
      // Sem filtro de value_type, como nas consultas antigas: sec é lido em
      // history, ping em history_uint e loss em history, independentemente
      // do type do item.
      let entry = icmpEntries.get(row.selected_host)
      if (!entry) {
        entry = {
          hostName: null,
          sectionId: row.section_id,
          sectionOrder: Number(row.section_order),
          hostOrder: Number(row.host_order),
          lossWarning: Number(row.loss_warning),
          itemIds: new Map(),
        }
        icmpEntries.set(row.selected_host, entry)
      }
      if (entry.hostName === null) entry.hostName = row.host_name
      if (itemId === null) continue
      if (row.item_key === 'icmppingsec') {
        entry.itemIds.set('sec', itemId)
        floatItemIds.add(itemId)
      } else if (row.item_key === 'icmpping') {
        entry.itemIds.set('ping', itemId)
        uintItemIds.add(itemId)
      } else {
        entry.itemIds.set('loss', itemId)
        lossItemIds.add(itemId)
      }
      continue
    }

    const hosts = row.group_name === 'server' ? serverHosts : upsHosts
    const host = registerHost(hosts, row)
    if (itemId === null) continue
    (Number(row.value_type) === 3 ? uintItemIds : floatItemIds).add(itemId)
    if (row.item_key.startsWith('vfs.fs.size[')) {
      const drive = row.item_key.slice(row.item_key.lastIndexOf('[') + 1).split(',')[0]
      if (drive === '{#FSNAME}') continue
      const roles = host.diskItemIds.get(drive) || { used: [], total: [], pused: [] }
      host.diskItemIds.set(drive, roles)
      if (row.item_key.endsWith(',used]')) roles.used.push(itemId)
      else if (row.item_key.endsWith(',total]')) roles.total.push(itemId)
      else roles.pused.push(itemId)
    } else {
      pushItemId(host.itemIds, row.item_key, itemId)
    }
  }

  // Os itemids vêm da tabela items do próprio Zabbix (inteiros seguros).
  // Usamos query (interpolação no cliente) em vez de execute (prepared):
  // com valores literais o otimizador aplica acesso direto no índice,
  // enquanto placeholders fazem o plano degradar em dezenas de vezes.
  const [floatResult, uintResult, lossResult] = await Promise.all([
    floatItemIds.size
      ? database.query(buildLatestValuesQuery('history', floatItemIds.size), [...floatItemIds])
      : Promise.resolve([[]]),
    uintItemIds.size
      ? database.query(buildLatestValuesQuery('history_uint', uintItemIds.size), [...uintItemIds])
      : Promise.resolve([[]]),
    lossItemIds.size
      ? database.query(buildLossAverageQuery(lossItemIds.size), [...lossItemIds])
      : Promise.resolve([[]]),
  ])

  const latest = new Map()
  for (const row of [...floatResult[0], ...uintResult[0]]) {
    latest.set(Number(row.itemid), { value: Number(row.value), clock: Number(row.clock) })
  }
  const lossAverages = new Map(lossResult[0].map((row) => [Number(row.itemid), Number(row.avg_value)]))

  const icmpRows = []
  for (const entry of [...icmpEntries.values()].sort(
    (a, b) => a.sectionOrder - b.sectionOrder || a.hostOrder - b.hostOrder,
  )) {
    if (entry.hostName === null) continue
    const sec = entry.itemIds.has('sec') ? latest.get(entry.itemIds.get('sec')) : undefined
    const ping = entry.itemIds.has('ping') ? latest.get(entry.itemIds.get('ping')) : undefined
    const rawLoss = entry.itemIds.has('loss') ? lossAverages.get(entry.itemIds.get('loss')) : null
    const secClock = sec ? sec.clock : null
    const pingClock = ping ? ping.clock : null
    const rawMs = sec ? Number(sec.value) * 1000 : null
    const pingValue = ping ? ping.value : null
    const staleSec = secClock === null || now - secClock > STALE_AFTER_SECONDS
    const stalePing = pingClock === null || now - pingClock > STALE_AFTER_SECONDS

    icmpRows.push({
      host_name: entry.hostName.replace(/-ICMP/g, ''),
      section_id: entry.sectionId,
      icmp_ms: roundTo(rawMs, 2),
      ping_value: pingValue,
      icmp_loss: rawLoss === null || rawLoss === undefined ? null : roundTo(rawLoss, 2),
      icmp_loss_color: rawLoss === null || rawLoss === undefined
        ? '#94a3b8'
        : rawLoss === 0
          ? '#34d399'
          : rawLoss < entry.lossWarning
            ? '#facc15'
            : '#f87171',
      latency_color: staleSec
        ? '#94a3b8'
        : rawMs <= 50
          ? '#34d399'
          : rawMs <= 100
            ? '#facc15'
            : '#f87171',
      status_text: staleSec
        ? 'SEM DADOS'
        : stalePing
          ? 'PING SEM DADOS'
          : pingValue === 0
            ? 'OFFLINE'
            : rawMs > 100
              ? 'ALERTA'
              : 'ONLINE',
      status_color: staleSec
        ? '#94a3b8'
        : stalePing
          ? '#facc15'
          : pingValue === 0
            ? '#f87171'
            : rawMs > 100
              ? '#facc15'
              : '#34d399',
    })
  }

  const orderedServerHosts = [...serverHosts.values()].sort(
    (a, b) => compareLike(a.hostName, b.hostName),
  )
  const serverRows = orderedServerHosts.map((host) => {
    const cpuValue = maxOf(latestFields(latest, host.itemIds.get('system.cpu.util') || [], 'value'))
    const memValue = maxOf(latestFields(latest, host.itemIds.get('vm.memory.util') || [], 'value'))
    const memUsed = maxOf(latestFields(latest, host.itemIds.get('vm.memory.size[used]') || [], 'value'))
    const memTotal = maxOf(latestFields(latest, host.itemIds.get('vm.memory.size[total]') || [], 'value'))
    const lastMetricClock = maxOf(latestFields(latest, [
      ...(host.itemIds.get('system.cpu.util') || []),
      ...(host.itemIds.get('vm.memory.util') || []),
    ], 'clock'))
    return {
      host_name: host.hostName,
      cpu_pct: roundTo(cpuValue, 1),
      ram_pct: roundTo(memValue, 1),
      ram_used_gib: roundTo(memUsed === null ? null : memUsed / GIB_BYTES, 1),
      ram_total_gib: roundTo(memTotal === null ? null : memTotal / GIB_BYTES, 1),
      last_metric_clock: lastMetricClock,
      status_text: lastMetricClock === null || now - lastMetricClock > STALE_AFTER_SECONDS
        ? 'SEM DADOS'
        : 'ONLINE',
    }
  })

  const diskRows = []
  for (const host of orderedServerHosts) {
    for (const [drive, roles] of host.diskItemIds) {
      const usedBytes = maxOf(latestFields(latest, roles.used, 'value'))
      const totalBytes = maxOf(latestFields(latest, roles.total, 'value'))
      diskRows.push({
        host_name: host.hostName,
        drive,
        used_pct: roundTo(maxOf(latestFields(latest, roles.pused, 'value')), 1),
        used_gib: roundTo(usedBytes === null ? null : usedBytes / GIB_BYTES, 1),
        total_gib: roundTo(totalBytes === null ? null : totalBytes / GIB_BYTES, 1),
      })
    }
  }
  diskRows.sort(
    (a, b) => compareLike(a.host_name, b.host_name) || compareLike(a.drive, b.drive),
  )

  const upsRows = [...upsHosts.values()]
    .sort((a, b) => compareLike(a.hostName, b.hostName))
    .map((host) => {
      const valueOf = (key) => maxOf(latestFields(latest, host.itemIds.get(key) || [], 'value'))
      const allClocks = []
      for (const itemIds of host.itemIds.values()) allClocks.push(...latestFields(latest, itemIds, 'clock'))
      return {
        host_name: host.hostName,
        battery_pct: valueOf('upsBatteryCharge'),
        load_pct: valueOf('upsLoad'),
        output_source: valueOf('upsOutputSource'),
        runtime_minutes: valueOf('upsRuntimeRemaining'),
        temperature_c: valueOf('upsTemperature'),
        battery_status: valueOf('upsBatteryStatus'),
        ping_value: valueOf('icmpping'),
        ping_clock: maxOf(latestFields(latest, host.itemIds.get('icmpping') || [], 'clock')),
        last_metric_clock: maxOf(allClocks),
      }
    })

  return { icmpRows, serverRows, diskRows, upsRows }
}
