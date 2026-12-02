const ICMP_HOSTS = `
  SELECT 'LINK MCOIP-08916-ICMP' AS host, 'network' AS section_id, 1 AS section_order, 1 AS host_order, 5 AS loss_warning
  UNION ALL SELECT 'LINK MCOIP-08917-ICMP', 'network', 1, 2, 5
  UNION ALL SELECT 'INTERFACE-GIGA-CISCO', 'network', 1, 3, 5
  UNION ALL SELECT 'LINK-BASE-FICCO-ICMP', 'network', 1, 4, 5
  UNION ALL SELECT 'LINK-PORTO-ICMP', 'network', 1, 5, 5
  UNION ALL SELECT 'LINK-MACEIO-PEP-ICMP', 'network', 1, 6, 5
  UNION ALL SELECT 'AERO-MCZ-PF-AL', 'network', 1, 7, 5
  UNION ALL SELECT 'LINK-ARAPIRACA-PEP-ICMP', 'network', 1, 8, 5
  UNION ALL SELECT 'DNS-SR-AL-ICMP', 'network', 1, 9, 5
  UNION ALL SELECT 'DNSBSB01-ICMP', 'network', 1, 10, 5
  UNION ALL SELECT 'DNSBSB02-ICMP', 'network', 1, 11, 5
  UNION ALL SELECT 'PROXY-BSB-ICMP', 'network', 1, 12, 5
  UNION ALL SELECT 'SINPA-ICMP', 'applications', 2, 1, 1
  UNION ALL SELECT 'SIGEPOL-ICMP', 'applications', 2, 2, 1
  UNION ALL SELECT 'EPOL-ICMP', 'applications', 2, 3, 1
  UNION ALL SELECT 'INTRANET-ICMP', 'applications', 2, 4, 1
  UNION ALL SELECT 'CITSMART', 'applications', 2, 5, 1
  UNION ALL SELECT 'SEI-ICMP', 'applications', 2, 6, 1
  UNION ALL SELECT 'CATALOGO-DE-SISTEMAS', 'applications', 2, 7, 1
  UNION ALL SELECT 'SISTEMA-REF', 'applications', 2, 8, 1
`

const SELECTED_SERVER_HOSTS = `
  SELECT h.hostid, h.host AS host_name
  FROM hosts h
  WHERE h.status = 0
    AND h.flags = 0
    AND h.host LIKE 'SAL%'
    AND EXISTS (
      SELECT 1
      FROM items cpu
      WHERE cpu.hostid = h.hostid
        AND cpu.key_ = 'system.cpu.util'
        AND cpu.status = 0
    )
    AND EXISTS (
      SELECT 1
      FROM items memory
      WHERE memory.hostid = h.hostid
        AND memory.key_ IN ('vm.memory.util', 'vm.memory.size[used]')
        AND memory.status = 0
    )
`

const SELECTED_UPS_HOSTS = `
  SELECT h.hostid, h.host AS host_name
  FROM hosts h
  WHERE h.status = 0
    AND h.flags = 0
    AND h.host LIKE 'NOBREAK-%'
    AND EXISTS (
      SELECT 1
      FROM items battery
      WHERE battery.hostid = h.hostid
        AND battery.key_ = 'upsBatteryCharge'
        AND battery.status = 0
    )
`

// Fase 1: reúne todos os itens do dashboard nas tabelas pequenas de topologia
// (hosts/items), sem tocar em history. As linhas de host sem item garantem que
// equipamentos selecionados apareçam no painel mesmo sem dados (SEM DADOS).
export const DASHBOARD_ITEMS_QUERY = `
  SELECT
    'icmp' AS group_name,
    selected.host AS selected_host,
    selected.section_id,
    selected.section_order,
    selected.host_order,
    selected.loss_warning,
    h.hostid,
    h.host AS host_name,
    i.itemid,
    i.key_ AS item_key,
    i.value_type
  FROM (${ICMP_HOSTS}) selected
  LEFT JOIN hosts h ON h.host = selected.host
  LEFT JOIN items i
    ON i.hostid = h.hostid
    AND i.status = 0
    AND i.key_ IN ('icmppingsec', 'icmpping', 'icmppingloss')
  UNION ALL
  SELECT
    'server' AS group_name,
    NULL,
    NULL,
    NULL,
    NULL,
    NULL,
    h.hostid,
    h.host_name,
    i.itemid,
    i.key_,
    i.value_type
  FROM (${SELECTED_SERVER_HOSTS}) h
  INNER JOIN items i ON i.hostid = h.hostid
  WHERE i.status = 0
    AND i.value_type IN (0, 3)
    AND (
      i.key_ IN (
        'system.cpu.util',
        'vm.memory.util',
        'vm.memory.size[used]',
        'vm.memory.size[total]'
      )
      OR i.key_ LIKE 'vfs.fs.size[%,used]'
      OR i.key_ LIKE 'vfs.fs.size[%,total]'
      OR i.key_ LIKE 'vfs.fs.size[%,pused]'
    )
  UNION ALL
  SELECT
    'server' AS group_name,
    NULL,
    NULL,
    NULL,
    NULL,
    NULL,
    h.hostid,
    h.host_name,
    NULL,
    NULL,
    NULL
  FROM (${SELECTED_SERVER_HOSTS}) h
  UNION ALL
  SELECT
    'ups' AS group_name,
    NULL,
    NULL,
    NULL,
    NULL,
    NULL,
    h.hostid,
    h.host_name,
    i.itemid,
    i.key_,
    i.value_type
  FROM (${SELECTED_UPS_HOSTS}) h
  INNER JOIN items i ON i.hostid = h.hostid
  WHERE i.status = 0
    AND i.value_type IN (0, 3)
    AND i.key_ IN (
      'upsBatteryCharge',
      'upsLoad',
      'upsOutputSource',
      'upsRuntimeRemaining',
      'upsTemperature',
      'upsBatteryStatus',
      'icmpping'
    )
  UNION ALL
  SELECT
    'ups' AS group_name,
    NULL,
    NULL,
    NULL,
    NULL,
    NULL,
    h.hostid,
    h.host_name,
    NULL,
    NULL,
    NULL
  FROM (${SELECTED_UPS_HOSTS}) h
`

// Fase 2: último valor de cada item via chave primária (itemid, clock, ns).
// Com a lista de itemids explícita (parâmetros), o otimizador usa acesso
// direto no índice em vez de filesort sobre dezenas de milhões de linhas.
export function buildLatestValuesQuery(table, itemCount) {
  const placeholders = Array.from({ length: itemCount }, () => '?').join(',')
  return `
    SELECT h.itemid, h.value, h.clock
    FROM ${table} h
    INNER JOIN (
      SELECT itemid, MAX(clock) AS clock
      FROM ${table}
      WHERE itemid IN (${placeholders})
      GROUP BY itemid
    ) latest ON latest.itemid = h.itemid AND latest.clock = h.clock
    WHERE h.ns = (
      SELECT MAX(ns_rows.ns)
      FROM ${table} ns_rows
      WHERE ns_rows.itemid = h.itemid
        AND ns_rows.clock = h.clock
    )
  `
}

// Média dos últimos 10 minutos do item de perda de pacotes (icmppingloss).
export function buildLossAverageQuery(itemCount) {
  const placeholders = Array.from({ length: itemCount }, () => '?').join(',')
  return `
    SELECT itemid, AVG(value) AS avg_value
    FROM history
    WHERE itemid IN (${placeholders})
      AND clock >= UNIX_TIMESTAMP() - 600
    GROUP BY itemid
  `
}

export const UPS_TRIGGERS_QUERY = `
  WITH selected_hosts AS (${SELECTED_UPS_HOSTS})
  SELECT DISTINCT
    h.host_name,
    t.triggerid,
    t.description,
    t.priority,
    t.lastchange
  FROM selected_hosts h
  INNER JOIN items i ON i.hostid = h.hostid
  INNER JOIN functions f ON f.itemid = i.itemid
  INNER JOIN triggers t ON t.triggerid = f.triggerid
  WHERE i.status = 0
    AND t.status = 0
    AND t.value = 1
  ORDER BY h.host_name, t.priority DESC, t.description
`

export const CATALOG_QUERY = `
  SELECT
    h.hostid,
    h.host,
    i.itemid,
    i.name AS item_name,
    i.key_,
    i.value_type,
    i.units
  FROM hosts h
  INNER JOIN items i ON i.hostid = h.hostid
  WHERE h.status = 0
    AND i.status = 0
    AND i.value_type IN (0, 3)
    AND (? = 0 OR h.hostid = ?)
    AND (? = '' OR i.name LIKE ? OR i.key_ LIKE ?)
  ORDER BY h.host, i.name
  LIMIT 100 OFFSET ?
`

export const CATALOG_HOSTS_QUERY = `
  SELECT h.hostid, h.host
  FROM hosts h
  WHERE h.status = 0
    AND EXISTS (
      SELECT 1
      FROM items i
      WHERE i.hostid = h.hostid
        AND i.status = 0
        AND i.value_type IN (0, 3)
    )
  ORDER BY h.host
`

export const ITEM_TYPE_QUERY = `
  SELECT i.itemid, i.name AS item_name, i.value_type, i.units, h.host AS host_name
  FROM items i
  INNER JOIN hosts h ON h.hostid = i.hostid
  WHERE i.itemid = ?
    AND i.status = 0
    AND h.status = 0
    AND i.value_type IN (0, 3)
  LIMIT 1
`

export const ITEM_TYPE_BATCH_QUERY = `
  SELECT i.itemid, i.name AS item_name, i.value_type, i.units, h.host AS host_name
  FROM items i
  INNER JOIN hosts h ON h.hostid = i.hostid
  WHERE i.itemid IN (%s)
    AND i.status = 0
    AND h.status = 0
    AND i.value_type IN (0, 3)
`
