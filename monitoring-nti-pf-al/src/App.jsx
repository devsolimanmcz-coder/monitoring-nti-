import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  CategoryScale,
  Chart as ChartJS,
  Filler,
  LineElement,
  LinearScale,
  PointElement,
  Tooltip,
} from 'chart.js'
import { Line } from 'react-chartjs-2'
import { capacityInDisplayUnit } from './capacity-format.js'
import { normalizeApiError, parseApiResponse } from './api-response.js'
import {
  connectionTrafficMbps,
  getConnectionTrafficItems,
  getTrafficDirection,
  isSupportedTrafficUnit,
} from './connection-traffic.js'
import { formatMetricSeriesGroups } from './metric-format.js'
import { resolveLayoutMapPositions, resolveMapPositions } from './topology-layout.js'
import { getAvailabilityStatus } from './widget-status.js'
import './App.css'

const TopologyMap = lazy(() => import('./TopologyMap.jsx'))

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, Filler, Tooltip)

let fallbackIdCounter = 0

function createId() {
  const cryptoApi = globalThis.crypto
  if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID()
  if (typeof cryptoApi?.getRandomValues === 'function') {
    const bytes = cryptoApi.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${(++fallbackIdCounter).toString(36)}`
}

const EMPTY_LAYOUT = {
  sections: [
    { id: 'network', title: 'INFRAESTRUTURA - ATIVOS DE REDE', kind: 'icmp' },
    { id: 'applications', title: 'APLICAÇÕES PRINCIPAIS PF', kind: 'icmp' },
    { id: 'servers', title: 'INFRAESTRUTURA - SERVIDORES', kind: 'servers' },
  ],
  hiddenIcmp: [],
  hiddenServers: [],
  orderIcmp: [],
  orderServers: [],
  assignments: {},
  cardSizes: {},
  widgets: [],
  connections: [],
}

const EMPTY_CONNECTIVITY_LAYOUT = {
  sections: [],
  hiddenIcmp: [],
  orderIcmp: [],
  assignments: {},
  cardSizes: {},
}

const EMPTY_SERVER_LAYOUT = {
  sections: [],
  hiddenServers: [],
  orderServers: [],
  assignments: {},
  cardSizes: {},
}

function ConfirmDialog({ title, message, confirmLabel = 'Excluir', onCancel, onConfirm, busy = false }) {
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !busy) onCancel()
    }}>
      <section className="section-dialog confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-dialog-title" aria-describedby="confirm-dialog-message">
        <div className="dialog-heading">
          <div><div className="eyebrow"><span className="eyebrow-line" />CONFIRMAÇÃO</div><h2 id="confirm-dialog-title">{title}</h2></div>
        </div>
        <p className="confirm-dialog-message" id="confirm-dialog-message">{message}</p>
        <div className="dialog-actions">
          <button className="dialog-cancel" type="button" onClick={onCancel} disabled={busy}>Cancelar</button>
          <button className="dialog-submit confirm-dialog-submit" type="button" onClick={onConfirm} disabled={busy}>{busy ? 'Excluindo...' : confirmLabel}</button>
        </div>
      </section>
    </div>
  )
}

function ImportDialog({ source, busy, onCancel, onImport }) {
  const [mode, setMode] = useState('merge')
  const exportedAt = source.exportedAt ? new Date(source.exportedAt).toLocaleString('pt-BR') : null
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !busy) onCancel()
    }}>
      <section className="section-dialog import-dialog" role="alertdialog" aria-modal="true" aria-label="Importar painéis">
        <div className="dialog-heading">
          <div><div className="eyebrow"><span className="eyebrow-line" />MIGRAÇÃO DE PAINÉIS</div><h2>Importar {source.dashboardCount} painel(is)?</h2></div>
        </div>
        <p className="confirm-dialog-message">
          Arquivo <strong>{source.fileName}</strong>{exportedAt ? <> · exportado em {exportedAt}</> : ''}.
          Escolha como o arquivo se combina com os painéis atuais.
        </p>
        <div className="import-mode-list" role="radiogroup" aria-label="Modo de importação">
          <label>
            <input type="radio" name="import-mode" checked={mode === 'merge'} onChange={() => setMode('merge')} disabled={busy} />
            <span><strong>Mesclar com os atuais</strong><small>Atualiza os painéis com o mesmo identificador, adiciona os novos e mantém os demais.</small></span>
          </label>
          <label>
            <input type="radio" name="import-mode" checked={mode === 'replace'} onChange={() => setMode('replace')} disabled={busy} />
            <span><strong>Substituir tudo</strong><small>Remove os painéis atuais e aplica o arquivo exatamente como foi exportado.</small></span>
          </label>
        </div>
        <div className="dialog-actions">
          <button className="dialog-cancel" type="button" onClick={onCancel} disabled={busy}>Cancelar</button>
          <button className="dialog-submit" type="button" onClick={() => onImport(mode)} disabled={busy}>{busy ? 'Importando...' : 'Importar'}</button>
        </div>
      </section>
    </div>
  )
}

function orderVisible(items, order = [], hidden = []) {
  const positions = new Map(order.map((name, index) => [name, index]))
  return items
    .filter((item) => !hidden.includes(item.host_name))
    .sort((a, b) => {
      const aPosition = positions.get(a.host_name)
      const bPosition = positions.get(b.host_name)
      if (aPosition === undefined && bPosition === undefined) return 0
      if (aPosition === undefined) return 1
      if (bPosition === undefined) return -1
      return aPosition - bPosition
    })
}

function Icon({ name, size = 18, ...props }) {
  const paths = {
    activity: <><path d="M22 12h-4l-3 9L9 3l-3 9H2" /></>,
    dashboard: <><rect x="3" y="3" width="8" height="8" rx="2" /><rect x="13" y="3" width="8" height="5" rx="2" /><rect x="13" y="10" width="8" height="11" rx="2" /><rect x="3" y="13" width="8" height="8" rx="2" /></>,
    panel: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></>,
    monitor: <><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8m-4-4v4" /></>,
    home: <><path d="m3 10 9-7 9 7" /><path d="M5 9v11h14V9M9 20v-6h6v6" /></>,
    server: <><rect x="3" y="3" width="18" height="8" rx="2" /><rect x="3" y="13" width="18" height="8" rx="2" /><path d="M7 7h.01M7 17h.01M11 7h6M11 17h6" /></>,
    network: <><circle cx="12" cy="5" r="3" /><circle cx="5" cy="19" r="3" /><circle cx="19" cy="19" r="3" /><path d="m10.5 7.5-4 9m7-9 4 9M8 19h8" /></>,
    search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></>,
    refresh: <><path d="M20 7v5h-5M4 17v-5h5" /><path d="M5.6 9A7 7 0 0 1 17 5l3 2M4 17l3 2a7 7 0 0 0 11.4-4" /></>,
    clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
    chevron: <path d="m9 18 6-6-6-6" />,
    arrow: <><path d="M7 17 17 7M7 7h10v10" /></>,
    cpu: <><rect x="5" y="5" width="14" height="14" rx="2" /><path d="M9 9h6v6H9zM9 1v4m6-4v4m-6 14v4m6-4v4M1 9h4m-4 6h4m14-6h4m-4 6h4" /></>,
    memory: <><rect x="3" y="6" width="18" height="12" rx="2" /><path d="M7 10v4m4-4v4m4-4v4M7 3v3m5-3v3m5-3v3m-10 12v3m5-3v3m5-3v3" /></>,
    battery: <><rect x="3" y="7" width="17" height="10" rx="2" /><path d="M20 10h2v4h-2M7 10v4m4-4v4m4-4v4" /></>,
    disk: <><ellipse cx="12" cy="5" rx="9" ry="3" /><path d="M3 5v14c0 1.7 4 3 9 3s9-1.3 9-3V5M3 12c0 1.7 4 3 9 3s9-1.3 9-3" /></>,
    check: <path d="m5 12 4 4L19 6" />,
    alert: <><path d="m10.3 3.9-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3.1l-8-14a2 2 0 0 0-3.4 0Z" /><path d="M12 9v4m0 4h.01" /></>,
    bell: <><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" /><path d="M10 21h4" /></>,
    close: <><path d="m18 6-12 12M6 6l12 12" /></>,
    shield: <><path d="M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11Z" /><path d="m9 12 2 2 4-4" /></>,
    edit: <><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z" /></>,
    plus: <><path d="M12 5v14M5 12h14" /></>,
    grip: <><circle cx="9" cy="5" r="1" /><circle cx="15" cy="5" r="1" /><circle cx="9" cy="12" r="1" /><circle cx="15" cy="12" r="1" /><circle cx="9" cy="19" r="1" /><circle cx="15" cy="19" r="1" /></>,
    trash: <><path d="M3 6h18M8 6V4h8v2m3 0-1 14H6L5 6m4 4v6m6-6v6" /></>,
    download: <><path d="M12 3v11" /><path d="m7 10 5 5 5-5" /><path d="M4 21h16" /></>,
    upload: <><path d="M12 14V3" /><path d="m7 7 5-5 5 5" /><path d="M4 21h16" /></>,
    lock: <><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></>,
    globe: <><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a15 15 0 0 1 0 18 15 15 0 0 1 0-18" /></>,
    save: <><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2Z" /><path d="M17 21v-8H7v8M7 3v5h8" /></>,
  }

  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      {paths[name]}
    </svg>
  )
}

const topologyDeviceLabels = {
  link: 'LINK',
  switch: 'SWITCH',
  router: 'ROTEADOR',
  vm: 'MÁQUINA VIRTUAL',
  computer: 'COMPUTADOR',
}

function TopologyDeviceIcon({ kind }) {
  const paths = {
    link: <><path d="M10 13.5 8.5 15a4 4 0 0 1-5.7-5.7l3-3a4 4 0 0 1 5.7 0" /><path d="m14 10.5 1.5-1.5a4 4 0 0 1 5.7 5.7l-3 3a4 4 0 0 1-5.7 0" /><path d="m8.5 15 7-7" /></>,
    switch: <><rect x="3" y="5" width="18" height="14" rx="3" /><path d="m8 10-2 2 2 2m4-4 2 2-2 2m4-4 2 2-2 2" /></>,
    router: <><path d="M5 10h14a3 3 0 0 1 3 3v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-4a3 3 0 0 1 3-3Z" /><path d="M12 10V4m-3 3a4 4 0 0 1 6 0m-9-3a8 8 0 0 1 12 0M7 15h.01M11 15h.01M16 15h1" /></>,
    vm: <><rect x="6" y="3" width="15" height="13" rx="2" /><path d="M3 8v11a2 2 0 0 0 2 2h13M10 7h7m-7 4h7m-7 4h4" /><path d="M9 19v2m6-2v2" /></>,
    computer: <><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8m-4-4v4" /><circle cx="12" cy="10.5" r="2.5" /><path d="M12 9v1.7l1.2.7" /></>,
  }
  const safeKind = Object.hasOwn(paths, kind) ? kind : 'computer'
  return <svg className={`topology-device-glyph topology-device-${safeKind}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[safeKind]}</svg>
}

function formatNumber(value, digits = 1) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—'
  return new Intl.NumberFormat('pt-BR', { maximumFractionDigits: digits }).format(Number(value))
}

function readSeenAlertIds(userId) {
  if (!userId) return []
  try {
    const storedIds = JSON.parse(window.localStorage.getItem(`nti-seen-alerts:${userId}`) || '[]')
    return Array.isArray(storedIds) ? storedIds.filter((id) => typeof id === 'string') : []
  } catch (storageError) {
    console.error('Não foi possível carregar os alertas já visualizados:', storageError)
    return []
  }
}

function formatCapacity(valueInGib) {
  const capacity = capacityInDisplayUnit(valueInGib)
  return capacity ? `${formatNumber(capacity.value)} ${capacity.unit}` : 'N/D'
}

function upsOutputSourceLabel(value) {
  return ({
    1: 'Outra fonte',
    2: 'Sem alimentação',
    3: 'Rede elétrica',
    4: 'Bypass',
    5: 'Bateria',
    6: 'Modo boost',
    7: 'Modo redutor',
    8: 'Inversor',
    9: 'Autoteste',
    10: 'Modo ECO',
  })[value] || (value === null ? 'Sem dados' : `Código ${value}`)
}

function upsBatteryStatusLabel(value) {
  return ({
    1: 'Desconhecido',
    2: 'Normal',
    3: 'Bateria baixa',
    4: 'Descarregada',
  })[value] || (value === null ? 'Sem dados' : `Código ${value}`)
}

function triggerPriorityLabel(priority) {
  return ['Não classificado', 'Informação', 'Aviso', 'Média', 'Alta', 'Desastre'][priority] || 'Alerta'
}

function MetricCard({ label, value, suffix, detail, icon, tone }) {
  return (
    <article className={`metric-card metric-${tone}`}>
      <div className="metric-topline">
        <span>{label}</span>
        <span className="metric-icon"><Icon name={icon} size={17} /></span>
      </div>
      <div className="metric-value">{value}<small>{suffix}</small></div>
      <div className="metric-detail">{detail}</div>
    </article>
  )
}

function StatusBadge({ status }) {
  const tone = status === 'ONLINE' ? 'online' : status === 'ALERTA' ? 'warning' : status === 'OFFLINE' ? 'offline' : 'unknown'
  const icon = tone === 'online' ? 'check' : tone === 'unknown' ? 'clock' : 'alert'
  const label = { ONLINE: 'DISPONÍVEL', OFFLINE: 'INDISPONÍVEL', ALERTA: 'ALERTA', 'SEM DADOS': 'SEM DADOS', 'PING SEM DADOS': 'PING SEM DADOS' }[status] || status || 'SEM DADOS'
  return <span className={`status-badge ${tone}`}><Icon name={icon} size={14} />{label}</span>
}

function alertEventLabel(action) {
  return { opened: 'Alerta aberto', resolved: 'Alerta resolvido', acknowledged: 'Alerta reconhecido' }[action] || action
}

function IcmpCard({ host, alerts = [], editMode, canDelete, onRemove, onDragStart, onDragOver, onDrop, size, onResize }) {
  const isOffline = host.status_text === 'OFFLINE'
  const alertTooltip = alerts.map((alert) => `${alert.severity === 'critical' ? 'Crítico' : 'Aviso'}: ${alert.description}`).join('\n')
  return (
    <article
      className={`icmp-card grid-resizable-card card-width-${size?.width || 1} ${isOffline ? 'is-offline' : ''} ${editMode ? 'card-editable' : ''}`}
      style={{ '--card-width': size?.width || 1, '--card-height': size?.height || 1 }}
      title={alertTooltip || undefined}
      draggable={editMode}
      onDragStart={(event) => onDragStart(event, 'icmp', host.host_name)}
      onDragOver={onDragOver}
      onDrop={(event) => onDrop(event, 'icmp', host.host_name)}
    >
      {editMode && canDelete && <button className="card-remove" type="button" aria-label={`Remover ${host.host_name}`} onClick={() => onRemove('icmp', host.host_name)}><Icon name="close" size={13} /></button>}
      {canDelete && <button className="widget-resize-handle card-resize-handle" type="button" onPointerDown={(event) => onResize(event, 'icmp', host.host_name)} aria-label={`Arraste para redimensionar ${host.host_name}`} title="Arraste para redimensionar"><Icon name="grip" size={14} /></button>}
      <div className="icmp-card-header">
        <div className="host-mark"><Icon name="network" size={17} /></div>
        <div className="host-heading">
          <h3 title={host.host_name}>{host.host_name}</h3>
          <span>Protocolo ICMP</span>
        </div>
        {alerts.length > 0 && <span className="item-alert-chip" title={alertTooltip} aria-label={`${alerts.length} alertas para ${host.host_name}`}><Icon name="alert" size={13} /><span>{alerts.length}</span></span>}
        <StatusBadge status={host.status_text} />
      </div>

      <div className="latency-block">
        <span className="latency-value">{formatNumber(host.icmp_ms, 2)}<small>ms</small></span>
        <span className="latency-label">LATÊNCIA</span>
      </div>

      <div className="card-divider" />

      <div className="icmp-card-footer">
        <span>Perda de pacotes</span>
        <strong className={Number(host.icmp_loss) > 0 ? 'loss-warning' : ''}>
          {formatNumber(host.icmp_loss, 2)}<small>%</small>
        </strong>
      </div>
    </article>
  )
}

function ResourceBar({ label, value, detail, color }) {
  const percentage = Number(value)
  const valid = Number.isFinite(percentage)
  const width = valid ? Math.max(0, Math.min(100, percentage)) : 0

  return (
    <div className="resource-row">
      <div className="resource-label">
        <span>{label}</span>
        <strong>{valid ? `${formatNumber(percentage)}%` : 'N/D'}</strong>
      </div>
      <div className="resource-track" role="meter" aria-label={label} aria-valuemin="0" aria-valuemax="100" aria-valuenow={valid ? width : 0}>
        <span className={`resource-fill ${color}`} style={{ width: `${width}%` }} />
      </div>
      {detail && <span className="resource-detail">{detail}</span>}
    </div>
  )
}

function ServerCard({ server, alerts = [], diskWarningPct = 80, diskCriticalPct = 90, editMode, canDelete, onRemove, onDragStart, onDragOver, onDrop, size, onResize }) {
  const isOffline = server.status_text === 'OFFLINE'
  const alertTooltip = alerts.map((alert) => `${alert.severity === 'critical' ? 'Crítico' : 'Aviso'}: ${alert.description}`).join('\n')
  return (
    <article
      className={`server-card grid-resizable-card card-width-${size?.width || 1} ${isOffline ? 'is-offline' : ''} ${editMode ? 'card-editable' : ''}`}
      style={{ '--card-width': size?.width || 1, '--card-height': size?.height || 3 }}
      title={alertTooltip || undefined}
      draggable={editMode}
      onDragStart={(event) => onDragStart(event, 'servers', server.host_name)}
      onDragOver={onDragOver}
      onDrop={(event) => onDrop(event, 'servers', server.host_name)}
    >
      {editMode && canDelete && <button className="card-remove" type="button" aria-label={`Remover ${server.host_name}`} onClick={() => onRemove('servers', server.host_name)}><Icon name="close" size={13} /></button>}
      {canDelete && <button className="widget-resize-handle card-resize-handle" type="button" onPointerDown={(event) => onResize(event, 'servers', server.host_name)} aria-label={`Arraste para redimensionar ${server.host_name}`} title="Arraste para redimensionar"><Icon name="grip" size={14} /></button>}
      <div className="server-header">
        <div className="server-mark"><Icon name="server" size={18} /></div>
        <div className="server-heading">
          <h3 title={server.host_name}>{server.host_name}</h3>
          <span>Servidor Windows</span>
        </div>
        {alerts.length > 0 && <span className="item-alert-chip" title={alertTooltip} aria-label={`${alerts.length} alertas para ${server.host_name}`}><Icon name="alert" size={13} /><span>{alerts.length}</span></span>}
        <StatusBadge status={server.status_text} />
      </div>

      <div className="server-resources">
        <ResourceBar label="CPU" value={server.cpu_pct} color="cpu-fill" />
        <ResourceBar
          label="MEMÓRIA RAM"
          value={server.ram_pct}
          detail={server.ram_used_gib !== null && server.ram_total_gib !== null
            ? `${formatCapacity(server.ram_used_gib)} / ${formatCapacity(server.ram_total_gib)} utilizados`
            : 'Memória indisponível'}
          color="ram-fill"
        />
      </div>

      <div className="disk-section">
        <div className="disk-heading"><span>ARMAZENAMENTO</span><span>Por volume</span></div>
        {server.disks.length > 0 ? (
          <div className="disk-list">
            {server.disks.map((disk) => {
              const diskAlert = alerts.find((alert) => alert.type === 'disk_usage' && alert.description.includes(`Disco ${disk.drive}`))
              const capacityText = disk.used_gib !== null && disk.total_gib !== null
                ? `${formatCapacity(disk.used_gib)} / ${formatCapacity(disk.total_gib)} utilizados`
                : 'Capacidade indisponível'
              return (
                <div
                  className={`disk-row ${disk.used_pct >= diskCriticalPct ? 'disk-row-critical' : disk.used_pct >= diskWarningPct ? 'disk-row-warning' : ''}`}
                  key={`${server.host_name}-${disk.drive}`}
                  title={diskAlert ? `Disco ${disk.drive} · ${capacityText} · ${diskAlert.description}` : `Disco ${disk.drive} · ${capacityText}`}
                >
                  <div className="disk-row-heading"><strong>{disk.drive}</strong><b>{disk.used_pct === null ? 'N/D' : `${formatNumber(disk.used_pct)}%`}</b></div>
                  <div className="resource-track disk-track" role="meter" aria-label={`Disco ${disk.drive}`} aria-valuemin="0" aria-valuemax="100" aria-valuenow={disk.used_pct === null ? 0 : Math.max(0, Math.min(100, Number(disk.used_pct)))}>
                    <span className={`resource-fill disk-fill ${disk.used_pct >= diskCriticalPct ? 'critical' : disk.used_pct >= diskWarningPct ? 'warning' : ''}`} style={{ width: `${disk.used_pct === null ? 0 : Math.max(0, Math.min(100, Number(disk.used_pct)))}%` }} />
                  </div>
                </div>
              )
            })}
          </div>
        ) : <p className="empty-inline">Sem dados de volumes</p>}
      </div>
    </article>
  )
}

function UpsCard({ ups }) {
  const batteryPct = ups.battery_pct === null ? null : Math.max(0, Math.min(100, ups.battery_pct))
  const loadPct = ups.load_pct === null ? null : Math.max(0, Math.min(100, ups.load_pct))
  const statusClass = ups.status_text === 'ONLINE' ? 'online' : ups.status_text === 'ALERTA' ? 'warning' : 'offline'
  const lastMetricLabel = ups.last_metric_at
    ? `Atualizado às ${new Date(ups.last_metric_at).toLocaleTimeString('pt-BR')}`
    : 'Aguardando dados do Zabbix'

  return (
    <article className={`ups-card ups-${statusClass}`}>
      <header className="ups-card-header">
        <span className="ups-icon"><Icon name="battery" size={22} /></span>
        <div className="ups-card-title"><span>MONITORAMENTO DE ENERGIA</span><h2 title={ups.host_name}>{ups.host_name}</h2></div>
        <span className={`ups-status ${statusClass}`}><i />{ups.status_text}</span>
      </header>
      <div className="ups-summary-grid">
        <div className="ups-summary-item"><span>Modo de alimentação</span><strong>{upsOutputSourceLabel(ups.output_source)}</strong></div>
        <div className="ups-summary-item"><span>Autonomia estimada</span><strong>{ups.runtime_minutes === null ? '—' : `${formatNumber(ups.runtime_minutes, 0)} min`}</strong></div>
        <div className="ups-summary-item"><span>Temperatura interna</span><strong>{ups.temperature_c === null ? '—' : `${formatNumber(ups.temperature_c, 1)} °C`}</strong></div>
        <div className="ups-summary-item"><span>Estado da bateria</span><strong>{upsBatteryStatusLabel(ups.battery_status)}</strong></div>
      </div>
      <div className="ups-gauges">
        <div className="ups-gauge">
          <div className="ups-gauge-label"><span>Carga da bateria</span><strong>{batteryPct === null ? '—' : `${formatNumber(batteryPct)}%`}</strong></div>
          <div className="ups-gauge-track" role="meter" aria-label="Carga da bateria" aria-valuemin="0" aria-valuemax="100" aria-valuenow={batteryPct ?? 0}><span className={`ups-gauge-fill battery-fill ${batteryPct !== null && batteryPct < 25 ? 'low' : ''}`} style={{ width: `${batteryPct ?? 0}%` }} /></div>
        </div>
        <div className="ups-gauge">
          <div className="ups-gauge-label"><span>Carga do nobreak</span><strong>{loadPct === null ? '—' : `${formatNumber(loadPct)}%`}</strong></div>
          <div className="ups-gauge-track" role="meter" aria-label="Carga do nobreak" aria-valuemin="0" aria-valuemax="100" aria-valuenow={loadPct ?? 0}><span className={`ups-gauge-fill load-fill ${loadPct !== null && loadPct >= 80 ? 'high' : ''}`} style={{ width: `${loadPct ?? 0}%` }} /></div>
        </div>
      </div>
      <section className={`ups-trigger-panel ${ups.triggers.length ? 'has-triggers' : ''}`} aria-label="Problemas ativos do nobreak">
        <div className="ups-trigger-heading"><Icon name={ups.triggers.length ? 'alert' : 'check'} size={15} /><strong>{ups.triggers.length ? `PROBLEMAS ATIVOS · ${ups.triggers.length}` : 'SEM PROBLEMAS ATIVOS'}</strong></div>
        {ups.triggers.length
          ? <ul>{ups.triggers.map((trigger) => <li className={`ups-trigger priority-${trigger.priority}`} key={trigger.id}><span>{triggerPriorityLabel(trigger.priority)}</span><strong>{trigger.description}</strong>{trigger.startedAt && <time>{new Date(trigger.startedAt).toLocaleString('pt-BR')}</time>}</li>)}</ul>
          : <p>Nenhum trigger ativo informado pelo Zabbix.</p>}
      </section>
      <footer className="ups-card-footer"><span className={`ups-connection-dot ${ups.status_text === 'ONLINE' ? '' : 'disconnected'}`} />{lastMetricLabel}</footer>
    </article>
  )
}

function EmptyState({ title, detail }) {
  return (
    <div className="empty-state">
      <div className="empty-icon"><Icon name="activity" size={20} /></div>
      <strong>{title}</strong>
      <span>{detail}</span>
    </div>
  )
}

function HostPicker({ hosts, onAdd }) {
  const [selected, setSelected] = useState('')

  if (!hosts.length) return <span className="layout-saved-note">Todos os equipamentos compatíveis já foram adicionados ao painel</span>

  return (
    <div className="host-picker">
      <select aria-label="Selecionar equipamento para adicionar" value={selected} onChange={(event) => setSelected(event.target.value)}>
        <option value="">Selecionar equipamento...</option>
        {hosts.map((host) => <option key={host.host_name} value={host.host_name}>{host.host_name}</option>)}
      </select>
      <button type="button" disabled={!selected} onClick={() => { onAdd(selected); setSelected('') }}>
        <Icon name="plus" size={14} /> Adicionar
      </button>
    </div>
  )
}

function SectionDialog({ dialog, onClose, onSave }) {
  const [title, setTitle] = useState(dialog.title || '')
  const [kind, setKind] = useState(dialog.kind || 'icmp')

  function handleSubmit(event) {
    event.preventDefault()
    const cleanTitle = title.trim()
    if (!cleanTitle) return
    onSave({ ...dialog, title: cleanTitle, kind })
  }

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <form className="section-dialog" role="dialog" aria-modal="true" aria-labelledby="section-dialog-title" onSubmit={handleSubmit}>
        <div className="dialog-heading">
          <div><span className="eyebrow">ORGANIZAÇÃO DO PAINEL</span><h2 id="section-dialog-title">{dialog.mode === 'create' ? 'Criar seção' : 'Renomear seção'}</h2></div>
          <button className="dialog-close" type="button" aria-label="Fechar" onClick={onClose}><Icon name="close" size={17} /></button>
        </div>
        <label className="dialog-field"><span>Nome da seção</span><input autoFocus maxLength={100} value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Ex.: INFRAESTRUTURA - ATIVOS DE REDE" required /></label>
        {dialog.mode === 'create' && !dialog.fixedKind && (
          <label className="dialog-field"><span>Tipo de seção</span>
            <select value={kind} onChange={(event) => setKind(event.target.value)}>
              <option value="icmp">Rede e aplicações (ICMP)</option>
              <option value="servers">Servidores (CPU, RAM e discos)</option>
              <option value="consumption">Consumo de dados e tráfego</option>
              <option value="ups">Nobreaks (energia e autonomia)</option>
              <option value="topology">Mapa de topologia</option>
            </select>
          </label>
        )}
        <div className="dialog-actions">
          <button className="dialog-cancel" type="button" onClick={onClose}>Cancelar</button>
          <button className="dialog-submit" type="submit">{dialog.mode === 'create' ? 'Criar seção' : 'Salvar nome'}</button>
        </div>
      </form>
    </div>
  )
}

function CameraWidget({ widget, onOpen, isFloating }) {
  const [streamError, setStreamError] = useState(false)

  return (
    <article className="custom-widget camera-widget">
      <div className="custom-widget-heading">
        <div><span>CÂMERA AO VIVO</span><h3 title={widget.title}>{widget.title}</h3></div>
        <button className="camera-float-button" type="button" onClick={onOpen} disabled={isFloating} title={isFloating ? 'Câmera já está aberta na janela flutuante' : 'Abrir em janela flutuante'}>
          <Icon name="monitor" size={13} />{isFloating ? 'Aberta' : 'Flutuar'}
        </button>
      </div>
      <div className="camera-stream">
        {isFloating
          ? <span className="camera-stream-placeholder">Transmissão aberta na janela flutuante.</span>
          : <>
            <img src={widget.cameraUrl} draggable="false" alt={`Transmissão ao vivo: ${widget.title}`} onError={() => setStreamError(true)} />
            {streamError && <span className="camera-stream-error" role="status">Não foi possível carregar a câmera. Verifique o endereço, a conexão e as permissões.</span>}
          </>}
      </div>
    </article>
  )
}

function FloatingCameraStream({ widget }) {
  const [streamError, setStreamError] = useState(false)

  return (
    <div className="floating-camera-stream">
      <img src={widget.cameraUrl} draggable="false" alt={`Transmissão ao vivo: ${widget.title}`} onError={() => setStreamError(true)} />
      {streamError && <span className="camera-stream-error" role="status">Não foi possível carregar a câmera. Verifique o endereço, a conexão e as permissões.</span>}
    </div>
  )
}

function formatIncidentDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  const totalSeconds = Math.floor(ms / 1000)
  const days = Math.floor(totalSeconds / 86400)
  const hours = Math.floor((totalSeconds % 86400) / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (days) return `${days}d ${hours}h ${minutes}m`
  if (hours) return `${hours}h ${minutes}m ${seconds}s`
  if (minutes) return `${minutes}m ${seconds}s`
  return `${seconds}s`
}

function IncidentsWidget({ widget, alerts = [], onAcknowledge, canAcknowledge, updatedAt }) {
  const [ackingId, setAckingId] = useState(null)
  const [showAckedList, setShowAckedList] = useState(false)
  const includeResolved = widget.includeResolved === true
  const limit = Math.max(1, Math.min(200, Number(widget.limit) || 30))
  const severityRank = { critical: 0, warning: 1 }
  const activeAlerts = alerts.filter((alert) => alert.status === 'active')
  const acknowledgedAlerts = alerts.filter((alert) => alert.status === 'acknowledged')
  const resolvedAlerts = alerts.filter((alert) => alert.status === 'resolved')
  const rows = useMemo(() => {
    const active = [...activeAlerts].sort((a, b) => (severityRank[a.severity] ?? 2) - (severityRank[b.severity] ?? 2) || new Date(a.startedAt) - new Date(b.startedAt))
    const resolved = [...resolvedAlerts].sort((a, b) => new Date(b.resolvedAt || b.startedAt) - new Date(a.resolvedAt || a.startedAt))
    // Reconhecidos saem da tabela: ficam na lista "Reconhecidos" abaixo.
    return (includeResolved ? [...active, ...resolved] : active).slice(0, limit)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [alerts, includeResolved, limit])
  // A lista completa de reconhecidos fica atrás de um único botão
  // ("Ver reconhecidos") — sem lista inline no corpo do painel.
  const ackedList = useMemo(() => (
    [...acknowledgedAlerts]
      .sort((a, b) => new Date(b.acknowledgedAt || 0) - new Date(a.acknowledgedAt || 0))
      .slice(0, 200)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ), [alerts])
  const criticalCount = activeAlerts.filter((alert) => alert.severity === 'critical').length
  const warningCount = activeAlerts.length - criticalCount
  // Relógio de exibição: a duração dos alertas em aberto recalcula a cada
  // render (os dados atualizam periodicamente). Leitura pura o bastante —
  // sem SSR/hidratação nesta SPA.
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now()

  const handleAcknowledge = (alert) => {
    if (typeof onAcknowledge !== 'function' || ackingId) return
    setAckingId(alert.id)
    Promise.resolve(onAcknowledge(alert)).finally(() => setAckingId(null))
  }

  return (
    <article className="custom-widget incidents-widget">
      <div className="custom-widget-heading incidents-heading">
        <div><span>PROBLEMAS DO ZABBIX · ORDENADO POR SEVERIDADE</span><h3 title={widget.title}>{widget.title}</h3></div>
        <div className="incidents-summary" aria-label={`Resumo: ${criticalCount} críticos, ${warningCount} avisos${acknowledgedAlerts.length ? `, ${acknowledgedAlerts.length} reconhecidos` : ''}${includeResolved ? `, ${resolvedAlerts.length} resolvidos` : ''}`}>
          <span className={`incidents-chip critical${criticalCount ? ' is-active' : ''}`}><i aria-hidden="true" />{criticalCount} crítico(s)</span>
          <span className={`incidents-chip warning${warningCount ? ' is-active' : ''}`}><i aria-hidden="true" />{warningCount} aviso(s)</span>
          {acknowledgedAlerts.length > 0 && <span className="incidents-chip acknowledged is-active"><i aria-hidden="true" />{acknowledgedAlerts.length} reconhecido(s)</span>}
          {includeResolved && <span className="incidents-chip resolved"><i aria-hidden="true" />{resolvedAlerts.length} resolvido(s)</span>}
        </div>
      </div>
      {rows.length ? (
        <div className="incidents-table-wrap">
          <table className="incidents-table">
            <thead><tr><th>Data</th><th>Status</th><th>Host</th><th>Informação</th><th>Severidade</th><th>Duração</th><th>Reconhecimento</th></tr></thead>
            <tbody>
              {rows.map((alert) => {
                const startedAt = Date.parse(alert.startedAt)
                const endedAt = alert.status === 'resolved' ? Date.parse(alert.resolvedAt) : now
                const statusLabel = alert.status === 'active' ? 'Ativo' : alert.status === 'acknowledged' ? 'Reconhecido' : 'Resolvido'
                const isAcking = ackingId === alert.id
                return (
                  <tr key={alert.id} className={`incident-row ${alert.status === 'resolved' ? 'resolved-row' : `severity-${alert.severity}`}`}>
                    <td title={`${statusLabel} desde ${new Date(alert.startedAt).toLocaleString('pt-BR')}`}>
                      <strong>{new Date(alert.startedAt).toLocaleDateString('pt-BR')}</strong>
                      <small>{new Date(alert.startedAt).toLocaleTimeString('pt-BR')}</small>
                    </td>
                    <td><span className={`alert-status ${alert.status}`}>{statusLabel}</span></td>
                    <td className="incidents-host" title={alert.hostName}>{alert.hostName}</td>
                    <td className="incidents-info" title={alert.description}>{alert.description}</td>
                    <td><span className={`incidents-severity ${alert.severity}`}><i aria-hidden="true" />{alert.severity === 'critical' ? 'Crítica' : 'Aviso'}</span></td>
                    <td className="incidents-duration" title={alert.status === 'resolved' ? `Encerrado em ${new Date(alert.resolvedAt).toLocaleString('pt-BR')}` : 'Em andamento'}>{formatIncidentDuration(endedAt - startedAt)}</td>
                    <td className="incidents-ack-cell">
                      {alert.acknowledgedAt
                        ? <span className="incidents-acked" title={`Reconhecido em ${new Date(alert.acknowledgedAt).toLocaleString('pt-BR')}`}><Icon name="check" size={12} />{new Date(alert.acknowledgedAt).toLocaleString('pt-BR')}</span>
                        : canAcknowledge && alert.status !== 'resolved' && typeof onAcknowledge === 'function'
                          ? <button className="incidents-ack-button" type="button" disabled={isAcking || Boolean(ackingId)} onClick={() => handleAcknowledge(alert)}>{isAcking ? <><span className="incidents-ack-spin" aria-hidden="true" />Reconhecendo...</> : <><Icon name="check" size={12} />Reconhecer</>}</button>
                          : <span className="incidents-no-ack" title={alert.status === 'resolved' ? 'Problema encerrado' : 'Somente visualização'}>—</span>}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="incidents-empty" role="status">
          <Icon name="shield" size={20} />
          <div>
            <strong>Nenhum problema ativo</strong>
            <span>
              {activeAlerts.length
                ? 'Nenhum incidente no período selecionado.'
                : 'Todos os equipamentos estão operando normalmente.'}
              {acknowledgedAlerts.length > 0 && ` ${acknowledgedAlerts.length} incidente(s) reconhecido(s) — veja no botão abaixo.`}
            </span>
          </div>
        </div>
      )}
      {acknowledgedAlerts.length > 0 && (
        <div className="incidents-acked-block">
          <button type="button" className="incidents-acked-toggle" aria-expanded={showAckedList} onClick={() => setShowAckedList((value) => !value)}>
            <Icon name="check" size={12} />
            {showAckedList ? 'Ocultar reconhecidos' : 'Ver reconhecidos'}
            <strong>{acknowledgedAlerts.length}</strong>
            <Icon name="chevron" size={12} className={`acked-chevron${showAckedList ? ' is-up' : ''}`} />
          </button>
          {showAckedList && (
            <div className="incidents-acked-list" aria-label={`Reconhecidos: ${acknowledgedAlerts.length} no total`}>
              <span className="incidents-acked-label"><Icon name="check" size={12} />Reconhecidos</span>
              {ackedList.map((alert) => (
                <div key={alert.id} className="incidents-acked-item" title={`${alert.hostName} — ${alert.description}`}>
                  <span className={`incidents-acked-host severity-${alert.severity}`}>{alert.hostName}</span>
                  <span className="incidents-acked-meta">
                    por <strong>{alert.acknowledgedBy || '—'}</strong> · {new Date(alert.acknowledgedAt).toLocaleString('pt-BR')}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {rows.length > 0 && (
        <div className="incidents-foot">
          <span>Mostrando {rows.length} de {includeResolved ? alerts.length : activeAlerts.length} problema(s){includeResolved ? '' : ' ativos'}</span>
          <span>{updatedAt ? `Atualizado às ${new Date(updatedAt).toLocaleTimeString('pt-BR')}` : 'Aguardando dados'}</span>
        </div>
      )}
    </article>
  )
}

// Paleta padrão dos gráficos (cores podem ser sobrescritas por série
// no diálogo de edição do indicador).
const CHART_COLORS = ['#67a8fa', '#f2b85c', '#b49aff', '#6fd5b0', '#ff7f87', '#6ed3d8', '#d1a5ff', '#a5d67a']

// Preenchimento estilo Zabbix: gradiente da cor da linha (topo) até
// transparente (fundo), aplicado sob a curva de cada série.
function gradientFill(color) {
  return (context) => {
    const { ctx, chartArea } = context.chart
    if (!chartArea) return `${color}26`
    const gradient = ctx.createLinearGradient(0, chartArea.top, 0, chartArea.bottom)
    gradient.addColorStop(0, `${color}4d`)
    gradient.addColorStop(1, `${color}00`)
    return gradient
  }
}

function MetricWidget({ widget, data, upsDevices = [], onOpenCamera, floatingCameraId, alerts = [], onAcknowledge, canAcknowledge, updatedAt }) {
  if (widget.type === 'incidents') return <IncidentsWidget widget={widget} alerts={alerts} onAcknowledge={onAcknowledge} canAcknowledge={canAcknowledge} updatedAt={updatedAt} />
  if (widget.type === 'camera') return <CameraWidget key={widget.cameraUrl} widget={widget} onOpen={() => onOpenCamera(widget)} isFloating={floatingCameraId === widget.id} />
  if (widget.type === 'ups') {
    const ups = upsDevices.find((item) => item.host_name === widget.hostName)
    return ups
      ? <UpsCard ups={ups} />
      : <article className="custom-widget ups-widget-empty"><div className="custom-widget-heading"><div><span>MONITORAMENTO DE ENERGIA</span><h3>{widget.hostName}</h3></div><span className="widget-unit">NOBREAK</span></div><p>Este nobreak ainda não está disponível ou não foi autorizado para este painel.</p></article>
  }

  const itemIds = widget.itemIds || [widget.itemId]
  const range = widget.range || '1h'
  const rawSeries = itemIds.map((itemId) => {
    const seriesData = data[`${range}:${itemId}`] || data[itemId]
    const history = seriesData?.history
    const points = history?.points || []
    const validPoints = points.filter((point) => point.value !== null && point.value !== undefined && Number.isFinite(Number(point.value)))
    const values = validPoints.map((point) => Number(point.value))
    return {
      itemId,
      itemName: seriesData?.history?.item?.itemName
        || widget.items?.find((item) => item.itemId === itemId)?.itemName
        || widget.itemName,
      originalUnit: seriesData?.history?.item?.unit || widget.items?.find((item) => item.itemId === itemId)?.unit || widget.unit || '',
      points,
      validPoints,
      rawValues: values,
      error: seriesData?.error || '',
    }
  })
  const formattedSeries = formatMetricSeriesGroups(rawSeries)
  const series = formattedSeries.series
  const unitByAxis = new Map(formattedSeries.axes.map((axis) => [axis.id, axis.unit]))
  const displayed = formattedSeries.axes[0] || { unit: widget.unit }
  const primary = series[0]
  const points = primary?.points || []
  const displayValues = primary?.values || []
  const latest = displayValues.length ? displayValues[displayValues.length - 1] : null
  const allValues = series.flatMap((item) => item.values)
  const min = allValues.length ? Math.min(...allValues) : 0
  const max = allValues.length ? Math.max(...allValues) : 0
  const status = widget.type === 'availability'
    ? getAvailabilityStatus(points)
    : null
  const colors = CHART_COLORS
  const widgetSeriesColors = Array.isArray(widget.seriesColors) ? widget.seriesColors : []
  // Cor de cada série: valor configurado no diálogo (hex) ou paleta padrão
  const seriesColorAt = (index) => {
    const custom = widgetSeriesColors[index]
    return typeof custom === 'string' && /^#[0-9a-fA-F]{6}$/.test(custom)
      ? custom.toLowerCase()
      : colors[index % colors.length]
  }
  // Folga no topo do eixo e preenchimento sob a curva: configuráveis por
  // gráfico no diálogo de edição (padrões: 15% e ligado, estilo Zabbix).
  const yGapPct = Number.isFinite(Number(widget.yGapPct)) && widget.yGapPct != null
    ? Math.max(0, Math.min(100, Number(widget.yGapPct)))
    : 15
  const fillCurve = widget.fillCurve !== false
  // Espessura da linha/curva: configurável por gráfico (padrão 2; mais
  // grossa para leitura à distância na TV, mais fina para ficar sutil)
  const lineWidth = widget.lineWidth != null && Number.isFinite(Number(widget.lineWidth))
    ? Math.max(1, Math.min(8, Number(widget.lineWidth)))
    : 2
  const error = series.find((item) => item.error)?.error
  const chartTimes = [...new Set(series.flatMap((item) => item.validPoints.map((point) => Date.parse(point.time)).filter(Number.isFinite)))].sort((a, b) => a - b)
  const chartData = {
    labels: chartTimes.map((time) => new Date(time).toISOString()),
    datasets: series.map((item, index) => {
      const valuesByTime = new Map(item.validPoints.map((point, pointIndex) => [Date.parse(point.time), item.values[pointIndex]]))
      return {
        label: item.itemName,
        data: chartTimes.map((time) => valuesByTime.get(time) ?? null),
        yAxisID: item.axisId,
        borderColor: seriesColorAt(index),
        backgroundColor: gradientFill(seriesColorAt(index)),
        borderWidth: lineWidth,
        pointRadius: 0,
        pointHoverRadius: 4,
        tension: 0.32,
        spanGaps: series.length > 1,
        fill: fillCurve ? 'origin' : false,
      }
    }),
  }
  const chartOptions = {
    responsive: true,
    maintainAspectRatio: false,
    animation: { duration: 220 },
    interaction: { intersect: false, mode: 'index' },
    plugins: {
      legend: { display: false },
      tooltip: {
        backgroundColor: '#0b1421',
        borderColor: 'rgba(139,164,198,.24)',
        borderWidth: 1,
        titleColor: '#e6edf7',
        bodyColor: '#c5d3e5',
        padding: 10,
        callbacks: {
          title: (items) => {
            const timestamp = Date.parse(items[0]?.label || '')
            return Number.isFinite(timestamp)
              ? new Intl.DateTimeFormat('pt-BR', {
                day: '2-digit',
                month: '2-digit',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
              }).format(timestamp)
              : ''
          },
          label: (item) => `${item.dataset.label}: ${formatNumber(item.parsed.y, 2)} ${unitByAxis.get(item.dataset.yAxisID) || ''}`.trim(),
        },
      },
    },
    scales: {
      x: {
        grid: { display: false },
        border: { display: false },
        ticks: {
          display: false,
        },
      },
      ...Object.fromEntries(formattedSeries.axes.map((axis, index) => {
        const axisValues = series.filter((item) => item.axisId === axis.id).flatMap((item) => item.values)
        const axisMax = axisValues.length ? Math.max(...axisValues) : 0
        return [axis.id, {
          type: 'linear',
          position: index % 2 === 0 ? 'left' : 'right',
          weight: formattedSeries.axes.length - index,
          border: { display: false },
          grid: {
            drawOnChartArea: index === 0,
            color: 'rgba(139,164,198,.1)',
          },
          // Folga no topo do eixo (estilo Zabbix): o pico não encosta no limite
          suggestedMax: axisMax > 0 && yGapPct > 0 ? axisMax * (1 + yGapPct / 100) : undefined,
          ticks: {
            color: '#8291a6',
            maxTicksLimit: 5,
            callback: (value) => `${formatNumber(value, 1)} ${axis.unit || ''}`.trim(),
          },
        }]
      })),
    },
  }

  return (
    <article className={`custom-widget ${widget.type === 'timeseries' ? 'timeseries-widget' : ''} ${status ? `availability-widget availability-${status.state}` : ''} ${widget.dashboardType === 'topology' ? 'topology-widget' : ''}`}>
      {(widget.dashboardType !== 'topology' || widget.type === 'timeseries') && <div className={`custom-widget-heading ${widget.dashboardType === 'topology' ? 'topology-chart-heading' : ''}`}>
        <div>{widget.type === 'timeseries' ? <><h3 title={widget.hostName}>{widget.hostName}</h3><span title={widget.title}>{widget.title}</span></> : <><span title={widget.hostName}>{widget.hostName}</span><h3 title={widget.title}>{widget.title}</h3></>}</div>
        <span className="widget-unit">{status ? 'ZABBIX' : formattedSeries.axes.length > 1 ? 'múltiplas unidades' : displayed.unit || 'valor'}</span>
      </div>}
      {status ? (
        widget.dashboardType === 'topology' ? (
          <div className="topology-host-node" role="status" aria-label={`${widget.hostName}: ${status.label}`} title={`${widget.hostName} · ${status.label}`}>
            <span className="topology-host-icon" title={topologyDeviceLabels[widget.deviceKind] || topologyDeviceLabels.computer}><TopologyDeviceIcon kind={widget.deviceKind} /></span>
            <strong title={widget.hostName}>{widget.hostName}</strong>
            <small>{topologyDeviceLabels[widget.deviceKind] || topologyDeviceLabels.computer} · {status.state === 'up' ? 'OK' : status.state === 'down' ? 'HOST INDISPONÍVEL' : status.label}</small>
          </div>
        ) : (
          <div className="availability-state" role="status" aria-label={`${widget.hostName}: ${status.label}`}>
            <span className="availability-light" />
            <strong>{status.label}</strong>
            <small>{status.state === 'down' ? '1 = UP · 0 = DOWN' : status.state === 'recovering' ? 'Aguardando 30 segundos estáveis' : status.state === 'flapping' ? '3 ou mais mudanças nos últimos 5 minutos' : '1 = UP · 0 = DOWN'}</small>
          </div>
        )
      ) : (
        <>
          {widget.type === 'timeseries' ? (
            <>
              {/* {latest !== null && <div className="timeseries-current-value">{formatNumber(latest, 2)} <small>{primary?.unit}</small></div>} */}
              <div className="widget-chart-container" role="img" aria-label={`Histórico de ${widget.title}`}>
                {chartTimes.length
                  ? <Line data={chartData} options={chartOptions} />
                  : <span className="widget-chart-empty">Aguardando dados do Zabbix...</span>}
              </div>
            </>
          ) : (
            <>
              <strong className="custom-widget-value">{latest === null ? '—' : formatNumber(latest, 2)}<small>{primary?.unit}</small></strong>
              <div className="widget-range"><span>Mínimo: {formatNumber(min, 2)}</span><span>Máximo: {formatNumber(max, 2)}</span></div>
            </>
          )}
          {widget.type === 'timeseries' && series.length > 1 && <div className="widget-legend">{series.map((item, index) => <span key={item.itemId}><i style={{ background: colors[index % colors.length] }} />{item.itemName} ({item.unit})</span>)}</div>}
        </>
      )}
      {error && <div className="custom-widget-foot"><span className="widget-error">{error}</span></div>}
    </article>
  )
}

function ConnectionTrafficDialog({ connection, onClose, onSave }) {
  const existingItems = connection.trafficItems || (connection.trafficItem
    ? { [getTrafficDirection(connection.trafficItem.key) === 'ENVIADO' ? 'sent' : 'received']: connection.trafficItem }
    : {})
  const existingItem = existingItems.received || existingItems.sent || null
  const [healthyColor, setHealthyColor] = useState(connection.healthyColor || 'green')
  const [edgeStyle, setEdgeStyle] = useState(connection.edgeStyle || 'smoothstep')
  const [hosts, setHosts] = useState([])
  const [catalog, setCatalog] = useState([])
  const [hostId, setHostId] = useState(existingItem ? String(existingItem.hostId) : '')
  const [receivedItemId, setReceivedItemId] = useState(existingItems.received ? String(existingItems.received.itemId) : '')
  const [sentItemId, setSentItemId] = useState(existingItems.sent ? String(existingItems.sent.itemId) : '')
  const [search, setSearch] = useState(existingItem?.key || 'net.if')
  const [page, setPage] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [loadingHosts, setLoadingHosts] = useState(true)
  const [loadingItems, setLoadingItems] = useState(false)
  const [error, setError] = useState('')
  const availableItems = [...new Map([
    ...Object.values(existingItems),
    ...catalog,
  ].map((item) => [Number(item.itemId), item])).values()]
  const trafficItems = availableItems.filter((item) => isSupportedTrafficUnit(item.unit))
  const receivedItems = trafficItems.filter((item) => getTrafficDirection(item.key) === 'RECEBIDO')
  const sentItems = trafficItems.filter((item) => getTrafficDirection(item.key) === 'ENVIADO')
  const otherTrafficItems = trafficItems.filter((item) => !getTrafficDirection(item.key))
  const selectedItems = {
    received: receivedItems.find((item) => String(item.itemId) === receivedItemId),
    sent: sentItems.find((item) => String(item.itemId) === sentItemId),
  }

  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/catalog/hosts', { signal: controller.signal })
      .then(async (response) => {
        const payload = await parseApiResponse(response)
        if (!response.ok) throw new Error(payload.error || 'Não foi possível carregar os equipamentos.')
        setHosts(payload)
      })
      .catch((requestError) => {
        if (requestError.name !== 'AbortError') {
          console.error('Falha ao carregar equipamentos para o tráfego do enlace:', requestError)
          setError(normalizeApiError(requestError, 'Não foi possível conectar à lista de equipamentos do Zabbix.'))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingHosts(false)
      })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (!hostId) {
      return undefined
    }
    const controller = new AbortController()
    const timeout = window.setTimeout(async () => {
      setLoadingItems(true)
      setError('')
      try {
        const params = new URLSearchParams({ hostId, search, page: String(page) })
        const response = await fetch(`/api/catalog?${params}`, { signal: controller.signal })
        const payload = await parseApiResponse(response)
        if (!response.ok) throw new Error(payload.error || 'Não foi possível carregar as métricas do equipamento.')
        setCatalog((current) => page === 0 ? payload : [...current, ...payload])
        setHasMore(payload.length === 100)
      } catch (requestError) {
        if (requestError.name !== 'AbortError') {
          console.error('Falha ao carregar métricas de tráfego do Zabbix:', requestError)
          setError(normalizeApiError(requestError, 'Não foi possível conectar ao catálogo de itens do Zabbix.'))
        }
      } finally {
        if (!controller.signal.aborted) setLoadingItems(false)
      }
    }, 200)
    return () => {
      window.clearTimeout(timeout)
      controller.abort()
    }
  }, [hostId, page, search])

  function submit(event) {
    event.preventDefault()
    const trafficItems = Object.fromEntries(Object.entries(selectedItems)
      .filter(([, item]) => item)
      .map(([direction, item]) => [direction, {
        itemId: Number(item.itemId),
        hostId: Number(item.hostId),
        hostName: item.hostName,
        itemName: item.itemName,
        key: item.key,
        unit: item.unit,
      }]))
    onSave({
      trafficItems,
      healthyColor,
      edgeStyle,
    })
  }

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <form className="section-dialog widget-dialog connection-traffic-dialog" role="dialog" aria-modal="true" aria-labelledby="connection-traffic-title" onSubmit={submit}>
        <div className="dialog-heading"><div><span className="eyebrow">TRÁFEGO AO VIVO · ZABBIX</span><h2 id="connection-traffic-title">Configurar Mbps do enlace</h2></div><button className="dialog-close" type="button" aria-label="Fechar" onClick={onClose}><Icon name="close" size={17} /></button></div>
        <p className="dialog-hint">Escolha o item da interface que mede entrada ou saída. Taxas em bytes/s e bits/s são convertidas para Mbps; contadores de bytes usam a variação entre as coletas.</p>
        <label className="dialog-field"><span>Cor quando os dois equipamentos estiverem UP</span><select value={healthyColor} onChange={(event) => setHealthyColor(event.target.value)}><option value="green">Verde</option><option value="blue">Azul</option></select></label>
        <label className="dialog-field"><span>Estilo da ligação</span><select value={edgeStyle} onChange={(event) => setEdgeStyle(event.target.value)}><option value="smoothstep">Ângulos retos</option><option value="bezier">Curva</option><option value="straight">Reta</option></select></label>
        <p className="dialog-hint">O enlace fica vermelho se um ping estiver DOWN, amarelo se estiver instável e cinza sem histórico de ping.</p>
        <label className="dialog-field"><span>Equipamento das métricas</span><select autoFocus value={hostId} onChange={(event) => { setHostId(event.target.value); setReceivedItemId(''); setSentItemId(''); setSearch('net.if'); setCatalog([]); setPage(0); setLoadingItems(false) }}><option value="">{loadingHosts ? 'Carregando equipamentos...' : 'Selecione um equipamento...'}</option>{hosts.map((host) => <option key={host.hostId} value={host.hostId}>{host.hostName}</option>)}</select></label>
        {hostId && <>
          <label className="dialog-field"><span>Buscar item da interface</span><input value={search} onChange={(event) => { setSearch(event.target.value); setPage(0); setCatalog([]) }} placeholder="net.if.in, tráfego recebido..." /></label>
          <label className="dialog-field"><span>Tráfego recebido · entrada</span><select value={receivedItemId} onChange={(event) => setReceivedItemId(event.target.value)}><option value="">Não exibir recebido</option>{receivedItems.map((item) => <option key={item.itemId} value={item.itemId}>{item.itemName} · {item.unit} · {item.key}</option>)}</select></label>
          <label className="dialog-field"><span>Tráfego enviado · saída</span><select value={sentItemId} onChange={(event) => setSentItemId(event.target.value)}><option value="">Não exibir enviado</option>{sentItems.map((item) => <option key={item.itemId} value={item.itemId}>{item.itemName} · {item.unit} · {item.key}</option>)}</select></label>
          {otherTrafficItems.length > 0 && <span className="dialog-hint">Há métricas de tráfego sem direção identificada nesta lista; procure pelo item específico na busca.</span>}
          {loadingItems && <span className="dialog-hint">Consultando itens numéricos do Zabbix...</span>}
          {!loadingItems && trafficItems.length === 0 && <span className="dialog-hint">Nenhum item com unidade de taxa ou contador de bytes nesta página. Pesquise por net.if.in, net.if.out ou o nome da interface.</span>}
          {hasMore && <button className="edit-panel-button" type="button" disabled={loadingItems} onClick={() => setPage((current) => current + 1)}>Carregar mais itens</button>}
        </>}
        {!hostId && existingItem && <p className="dialog-hint">Os indicadores atuais serão preservados até escolher outro equipamento.</p>}
        {error && <p className="dialog-error" role="alert">{error}</p>}
        <div className="dialog-actions">
          {(existingItems.received || existingItems.sent) && <button className="dialog-cancel connection-traffic-remove" type="button" onClick={() => onSave({ trafficItems: {}, healthyColor, edgeStyle })}>Remover medições</button>}
          <button className="dialog-cancel" type="button" onClick={onClose}>Cancelar</button>
          <button className="dialog-submit" type="submit" disabled={loadingItems}>Salvar</button>
        </div>
      </form>
    </div>
  )
}

function WidgetDialog({ onClose, onSave, widget, dashboardType, sectionId, sectionKind, sections = [], upsDevices = [] }) {
  const initialType = widget?.type || (sectionId
    ? sectionKind === 'consumption' ? 'timeseries' : sectionKind === 'topology' ? 'availability' : 'camera'
    : ['network', 'topology'].includes(dashboardType) ? 'availability' : 'timeseries')
  const [hosts, setHosts] = useState([])
  const [catalog, setCatalog] = useState([])
  const [selectedItemDetails, setSelectedItemDetails] = useState(widget?.items || [])
  const [hostId, setHostId] = useState(widget?.hostId ? String(widget.hostId) : '')
  const [itemId, setItemId] = useState(widget ? String(widget.itemId) : '')
  const [itemPickerValue, setItemPickerValue] = useState('')
  const [selectedItemIds, setSelectedItemIds] = useState(widget?.itemIds || (widget ? [widget.itemId] : []))
  const [range, setRange] = useState(widget?.range || '1h')
  const [yGapPct, setYGapPct] = useState(() => {
    const value = Number(widget?.yGapPct)
    return widget?.yGapPct != null && Number.isFinite(value) ? value : 15
  })
  const [fillCurve, setFillCurve] = useState(widget ? widget.fillCurve !== false : true)
  const [lineWidth, setLineWidth] = useState(() => {
    const value = Number(widget?.lineWidth)
    return widget?.lineWidth != null && Number.isFinite(value) ? Math.max(1, Math.min(8, value)) : 2
  })
  const [col, setCol] = useState(widget?.col ? String(widget.col) : '')
  const [seriesColors, setSeriesColors] = useState(() => {
    const map = new Map()
    if (widget) {
      const ids = widget.itemIds || []
      const stored = Array.isArray(widget.seriesColors) ? widget.seriesColors : []
      ids.forEach((id, index) => {
        const color = stored[index]
        if (typeof color === 'string' && color) map.set(String(id), color)
      })
    }
    return map
  })
  const [mapSizePx, setMapSizePx] = useState(widget?.mapSizePx || 80)
  const [deviceKind, setDeviceKind] = useState(widget?.deviceKind || 'computer')
  const [title, setTitle] = useState(widget?.title || '')
  const [type, setType] = useState(initialType)
  const [cameraUrl, setCameraUrl] = useState(widget?.cameraUrl || 'http://10.82.7.226/video.mjpg')
  const [cameraSectionId, setCameraSectionId] = useState(widget?.sectionId || sectionId || '')
  const [upsHostName, setUpsHostName] = useState(widget?.hostName || '')
  const [search, setSearch] = useState('')
  const [itemPage, setItemPage] = useState(0)
  const [hasMoreItems, setHasMoreItems] = useState(false)
  const [incidentsIncludeResolved, setIncidentsIncludeResolved] = useState(widget?.includeResolved === true)
  const [incidentsLimit, setIncidentsLimit] = useState(widget?.limit || 30)
  const [hostsLoading, setHostsLoading] = useState(!['camera', 'ups', 'incidents', 'map-label'].includes(initialType))
  const [itemsLoading, setItemsLoading] = useState(false)
  const [error, setError] = useState('')
  const [itemError, setItemError] = useState('')
  const existingItems = widget?.items || (widget ? [{
    itemId: widget.itemId,
    hostId: widget.hostId,
    hostName: widget.hostName,
    itemName: widget.itemName,
    unit: widget.unit,
  }] : [])
  const availableItems = [...new Map([...existingItems, ...selectedItemDetails, ...catalog].map((item) => [Number(item.itemId), item])).values()]
  const selectedItems = selectedItemIds.map((id) => availableItems.find((item) => Number(item.itemId) === Number(id))).filter(Boolean)
  const selected = catalog.find((item) => String(item.itemId) === itemId)
    || availableItems.find((item) => String(item.itemId) === itemId)

  const toggleItem = (item) => {
    const removing = selectedItemIds.includes(item.itemId)
    setSelectedItemDetails((current) => [...new Map([...current, item].map((entry) => [Number(entry.itemId), entry])).values()])
    if (removing) {
      setSeriesColors((prev) => { const next = new Map(prev); next.delete(String(item.itemId)); return next })
    }
    setSelectedItemIds((current) => {
      if (current.includes(item.itemId)) {
        const next = current.filter((id) => id !== item.itemId)
        setItemId(String(next[0] || ''))
        return next
      }
      if (current.length >= (type === 'timeseries' ? 8 : 1)) return current
      const next = [...current, item.itemId]
      setItemId(String(next[0]))
      return next
    })
  }

  useEffect(() => {
    if (['camera', 'ups', 'map-label'].includes(type)) return undefined
    const controller = new AbortController()
    fetch('/api/catalog/hosts', { signal: controller.signal })
      .then(async (response) => {
        const payload = await parseApiResponse(response)
        if (!response.ok) throw new Error(payload.error || 'Não foi possível carregar os equipamentos.')
        setHosts(payload)
        if (widget?.hostName) {
          const matchingHost = payload.find((host) => String(host.hostId) === String(widget.hostId))
            || payload.find((host) => host.hostName === widget.hostName)
          if (matchingHost) setHostId(String(matchingHost.hostId))
        }
      })
      .catch((requestError) => {
        if (requestError.name !== 'AbortError') {
          console.error('Falha ao carregar os equipamentos do catálogo:', requestError)
          setError(normalizeApiError(requestError, 'Não foi possível conectar à lista de equipamentos do Zabbix.'))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setHostsLoading(false)
      })
    return () => controller.abort()
  }, [type, widget?.hostId, widget?.hostName])

  useEffect(() => {
    if (!hostId) return undefined
    const controller = new AbortController()
    const timeout = window.setTimeout(async () => {
      setItemsLoading(true)
      setItemError('')
      try {
        const params = new URLSearchParams({ hostId, search, page: String(itemPage) })
        const response = await fetch(`/api/catalog?${params}`, { signal: controller.signal })
        const payload = await parseApiResponse(response)
        if (!response.ok) throw new Error(payload.error || 'Não foi possível carregar os itens do equipamento.')
        setCatalog((current) => itemPage === 0 ? payload : [...current, ...payload])
        setSelectedItemDetails((current) => [...new Map([...current, ...payload].map((item) => [Number(item.itemId), item])).values()])
        setHasMoreItems(payload.length === 100)
      } catch (requestError) {
        if (requestError.name !== 'AbortError') {
          console.error('Falha ao carregar os itens do equipamento:', requestError)
          setItemError(normalizeApiError(requestError, 'Não foi possível conectar ao catálogo de itens do Zabbix.'))
        }
      } finally {
        if (!controller.signal.aborted) setItemsLoading(false)
      }
    }, 200)
    return () => {
      window.clearTimeout(timeout)
      controller.abort()
    }
  }, [hostId, search, itemPage])

  function submit(event) {
    event.preventDefault()
    if (type === 'ups') {
      const selectedUps = upsDevices.find((item) => item.host_name === upsHostName)
      if (!selectedUps) {
        setError('Selecione um nobreak disponível no Zabbix.')
        return
      }
      onSave({
        id: widget?.id || createId(),
        title: title.trim() || selectedUps.host_name,
        type: 'ups',
        hostName: selectedUps.host_name,
        ...((widget?.sectionId || sectionId) ? { sectionId: widget?.sectionId || sectionId } : {}),
        mapSizePx,
        mapCols: widget?.mapCols || 4,
        mapRows: widget?.mapRows || (dashboardType === 'topology' ? 6 : 4),
        mapX: widget?.mapX ?? null,
        mapY: widget?.mapY ?? null,
        width: widget?.width || 2,
        height: widget?.height || 3,
      })
      return
    }
    if (type === 'camera') {
      let url
      try {
        url = new URL(cameraUrl.trim())
      } catch {
        setError('Informe um endereço HTTP ou HTTPS válido para a câmera.')
        return
      }
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
        setError('O endereço deve usar HTTP ou HTTPS e não pode conter credenciais.')
        return
      }
      onSave({
        id: widget?.id || createId(),
        title: title.trim() || 'Câmera ao vivo',
        type: 'camera',
        cameraUrl: url.href,
        ...(cameraSectionId ? { sectionId: cameraSectionId } : {}),
        mapSizePx,
        mapCols: widget?.mapCols || 4,
        mapRows: widget?.mapRows || 4,
        mapX: widget?.mapX ?? null,
        mapY: widget?.mapY ?? null,
        width: widget?.width || 2,
        height: widget?.height || 3,
      })
      return
    }
    if (type === 'incidents') {
      onSave({
        id: widget?.id || createId(),
        title: title.trim() || 'Incidentes · Zabbix',
        type: 'incidents',
        includeResolved: incidentsIncludeResolved,
        limit: Math.max(1, Math.min(200, Number(incidentsLimit) || 30)),
        ...((widget?.sectionId || sectionId) ? { sectionId: widget?.sectionId || sectionId } : {}),
        width: widget?.width || 4,
        height: widget?.height || 2,
      })
      return
    }
    if (type === 'map-label') {
      if (!title.trim()) {
        setError('Informe o texto da etiqueta de área.')
        return
      }
      onSave({
        id: widget?.id || createId(),
        title: title.trim(),
        type,
        ...((widget?.sectionId || sectionId) ? { sectionId: widget?.sectionId || sectionId } : {}),
        mapSizePx,
        mapCols: widget?.mapCols || 4,
        mapRows: widget?.mapRows || 4,
        mapX: widget?.mapX ?? null,
        mapY: widget?.mapY ?? null,
        width: widget?.width || 1,
        height: widget?.height || 1,
        col: col ? Number(col) : null,
      })
      return
    }
    if (!selected) return
    const items = type === 'timeseries' ? selectedItems : [selected]
    if (!items.length || (type === 'timeseries' && selectedItemIds.length !== items.length)) return
    onSave({
      id: widget?.id || createId(),
      title: title.trim() || selected.itemName,
      type,
      ...((widget?.sectionId || sectionId) ? { sectionId: widget?.sectionId || sectionId } : {}),
      itemId: selected.itemId,
      itemIds: items.map((item) => item.itemId),
      items,
      range,
      ...(type === 'timeseries'
        ? {
            yGapPct: Math.max(0, Math.min(100, Number(yGapPct) || 0)),
            fillCurve,
            lineWidth,
            seriesColors: selectedItemIds.map((id) => seriesColors.get(String(id)) || ''),
          }
        : {}),
      mapSizePx,
      mapCols: widget?.mapCols || 4,
      mapRows: widget?.mapRows || 4,
      mapX: widget?.mapX ?? null,
      mapY: widget?.mapY ?? null,
      hostId: selected.hostId,
      hostName: selected.hostName,
      itemName: selected.itemName,
      unit: selected.unit,
      ...(type === 'availability' && (dashboardType === 'topology' || sectionKind === 'topology') ? { deviceKind } : {}),
      width: widget?.width || (type === 'timeseries' ? 2 : 1),
      height: widget?.height || (type === 'timeseries' ? 2 : 1),
      col: col ? Number(col) : null,
    })
  }

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <form className={`section-dialog widget-dialog ${type === 'timeseries' ? 'timeseries-dialog' : ''}`} role="dialog" aria-modal="true" aria-labelledby="widget-dialog-title" onSubmit={submit}>
        <div className="dialog-heading"><div><span className="eyebrow">{type === 'camera' ? 'TRANSMISSÃO AO VIVO' : type === 'ups' ? 'MONITORAMENTO DE ENERGIA' : type === 'incidents' ? 'INCIDENTES · ESTILO ZABBIX' : type === 'map-label' ? 'ETIQUETA DE ÁREA NO MAPA' : 'MÉTRICAS NUMÉRICAS DO ZABBIX'}</span><h2 id="widget-dialog-title">{widget ? 'Configurar indicador' : 'Adicionar indicador'}</h2></div><button className="dialog-close" type="button" aria-label="Fechar" onClick={onClose}><Icon name="close" size={17} /></button></div>
        <label className="dialog-field widget-type-field"><span>Tipo de visualização</span><select value={type} onChange={(event) => { const nextType = event.target.value; setType(nextType); setError(''); if (nextType !== 'timeseries') { setSelectedItemIds((current) => current.slice(0, 1)); setItemId((current) => current || String(selectedItemIds[0] || '')) } }}>
          {sectionId && !['consumption', 'topology'].includes(sectionKind)
            ? <><option value="timeseries">Gráfico temporal (até 8 itens)</option><option value="camera">Câmera ao vivo</option><option value="incidents">Incidentes (problemas) estilo Zabbix</option></>
            : sectionId && sectionKind === 'topology'
              ? <><option value="availability">Host com estado UP / DOWN</option><option value="timeseries">Gráfico de métricas</option><option value="camera">Câmera ao vivo</option><option value="map-label">Etiqueta de área no mapa</option></>
            : ['network', 'topology'].includes(dashboardType)
              ? <><option value="availability">Host UP / DOWN</option><option value="timeseries">Gráfico temporal (até 8 itens)</option><option value="camera">Câmera ao vivo</option><option value="ups">Monitoramento de nobreak</option><option value="incidents">Incidentes (problemas) estilo Zabbix</option></>
              : <><option value="timeseries">Gráfico temporal (até 8 itens)</option><option value="metric">Valor atual</option><option value="camera">Câmera ao vivo</option><option value="ups">Monitoramento de nobreak</option><option value="incidents">Incidentes (problemas) estilo Zabbix</option></>}
        </select></label>
        {type === 'ups' && <label className="dialog-field"><span>Nobreak</span><select autoFocus value={upsHostName} onChange={(event) => { setUpsHostName(event.target.value); setTitle(event.target.value); setError('') }} required><option value="">{upsDevices.length ? 'Selecione um nobreak...' : 'Nenhum nobreak disponível no Zabbix'}</option>{upsDevices.map((item) => <option key={item.host_name} value={item.host_name}>{item.host_name}</option>)}</select><span className="dialog-hint">Os dados de bateria, carga, autonomia e alertas serão atualizados junto com o painel.</span></label>}
        {type === 'camera' && <>
          {sections.length > 0 && <label className="dialog-field"><span>Posição da câmera</span><select value={cameraSectionId} onChange={(event) => setCameraSectionId(event.target.value)}><option value="">Topo do painel</option>{sections.map((section) => <option key={section.id} value={section.id}>{section.title}</option>)}</select><span className="dialog-hint">Escolha em qual seção do painel a câmera será exibida.</span></label>}
          <label className="dialog-field"><span>Endereço da transmissão</span><input type="url" value={cameraUrl} onChange={(event) => { setCameraUrl(event.target.value); setError('') }} placeholder="http://10.82.7.226/video.mjpg" required /></label>
          <p className="dialog-hint">A câmera precisa estar acessível neste navegador. Em uma página HTTPS, o navegador pode bloquear transmissões HTTP por conteúdo misto.</p>
        </>}
        {type === 'incidents' && <>
          <label className="dialog-field settings-toggle"><span>Incluir resolvidos no histórico</span><input type="checkbox" checked={incidentsIncludeResolved} onChange={(event) => setIncidentsIncludeResolved(event.target.checked)} /></label>
          <label className="dialog-field"><span>Máximo de linhas</span><input type="number" min="1" max="200" step="1" value={incidentsLimit} onChange={(event) => setIncidentsLimit(Number(event.target.value))} /><span className="dialog-hint">Padrão: 30 linhas. As ocorrências mais graves e antigas ficam no topo.</span></label>
          <p className="dialog-hint">Exibe os problemas do Zabbix em tabela no estilo "Problemas": data, status, host, informação, severidade, duração e reconhecimento. Os incidentes ativos são reconhecidos pelo botão da coluna Reconhecimento; a resolução é automática quando a condição se normaliza. A lista atualiza junto com o painel.</p>
        </>}
        {type === 'map-label' && <label className="dialog-field"><span>Texto da etiqueta</span><input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="TOPOLOGIA ANDAR TÉRREO" autoFocus /><span className="dialog-hint">Título de área desenhado dentro do mapa (andar, zona ou sala).</span></label>}
        {type === 'map-label' && <label className="dialog-field"><span>Largura da etiqueta (px)</span><input type="number" min="56" max="480" step="8" value={mapSizePx} onChange={(event) => setMapSizePx(Math.max(56, Math.min(480, Number(event.target.value) || 56)))} /><span className="dialog-hint">Largura da faixa de texto no mapa.</span></label>}
        {!['camera', 'ups', 'incidents', 'map-label'].includes(type) && <label className="dialog-field widget-host-field"><span>Equipamento</span><select autoFocus value={hostId} onChange={(event) => { setHostId(event.target.value); setItemId(''); setItemPickerValue(''); setSelectedItemIds([]); setSelectedItemDetails([]); setSeriesColors(new Map()); setTitle(''); setSearch(''); setItemPage(0); setHasMoreItems(false); setCatalog([]) }} required><option value="">{hostsLoading ? 'Carregando equipamentos...' : 'Selecione um equipamento...'}</option>{hosts.map((host) => <option key={host.hostId} value={host.hostId}>{host.hostName}</option>)}</select></label>}
        {error && <p className="dialog-error" role="alert">{error}</p>}
        {!['camera', 'ups', 'incidents'].includes(type) && hostId && <>
          {type === 'timeseries' && <label className="dialog-field widget-range-field"><span>Período do gráfico</span><select value={range} onChange={(event) => setRange(event.target.value)}><option value="15m">Últimos 15 minutos</option><option value="1h">Última hora</option><option value="3h">Últimas 3 horas</option><option value="6h">Últimas 6 horas</option><option value="24h">Último dia</option><option value="7d">Últimos 7 dias</option><option value="30d">Últimos 30 dias (mensal)</option></select></label>}
          {type === 'timeseries' && <label className="dialog-field"><span>Folga no topo do gráfico (%)</span><input type="number" min="0" max="100" step="5" value={yGapPct} onChange={(event) => setYGapPct(event.target.value === '' ? 0 : Number(event.target.value))} /><span className="dialog-hint">Espaço extra acima do pico, estilo Zabbix. Padrão: 15%. Use 0 para o gráfico encher até o topo.</span></label>}
          {type === 'timeseries' && <label className="dialog-field settings-toggle"><span>Preencher a área sob a curva</span><input type="checkbox" checked={fillCurve} onChange={(event) => setFillCurve(event.target.checked)} /></label>}
          {type === 'timeseries' && <label className="dialog-field"><span>Espessura da linha · {lineWidth}</span><input type="range" min="1" max="8" step="0.5" value={lineWidth} onChange={(event) => setLineWidth(Number(event.target.value))} /><span className="dialog-hint">A borda (linha) de cada curva do gráfico: mais grossa para ver de longe na TV, mais fina para ficar sutil. Padrão: 2.</span></label>}
          {type === 'timeseries' && selectedItems.length > 0 && (
            <div className="dialog-field">
              <span>Cor de cada série</span>
              <div className="series-colors-grid">
                {selectedItems.map((item, index) => (
                  <label className="series-color-field" key={item.itemId} title={item.itemName || ''}>
                    <input type="color" value={seriesColors.get(String(item.itemId)) || CHART_COLORS[index % CHART_COLORS.length]} onChange={(event) => setSeriesColors((prev) => new Map(prev).set(String(item.itemId), event.target.value))} />
                    <small>{item.itemName || `Item ${index + 1}`}</small>
                  </label>
                ))}
              </div>
              {seriesColors.size > 0 && <button type="button" className="edit-panel-button series-colors-reset" onClick={() => setSeriesColors(new Map())}>Restaurar cores padrão</button>}
              <span className="dialog-hint">Escolha a cor de cada linha do gráfico. O preenchimento sob a curva acompanha a cor escolhida.</span>
            </div>
          )}
          {type === 'availability' && (dashboardType === 'topology' || sectionKind === 'topology') && <>
            <label className="dialog-field"><span>Tipo de equipamento no mapa</span><select value={deviceKind} onChange={(event) => setDeviceKind(event.target.value)}><option value="link">Link</option><option value="switch">Switch</option><option value="router">Roteador</option><option value="vm">Máquina virtual (VM)</option><option value="computer">Computador</option></select><span className="dialog-hint">Escolha um ícone para identificar visualmente este equipamento.</span></label>
            <label className="dialog-field"><span>Tamanho do bloco (px)</span><input type="number" min="56" max="480" step="8" value={mapSizePx} onChange={(event) => setMapSizePx(Math.max(56, Math.min(480, Number(event.target.value) || 56)))} /><span className="dialog-hint">Largura e altura iguais. Padrão: 80 × 80 px.</span></label>
          </>}
          <label className="dialog-field widget-search-field"><span>Buscar item deste equipamento</span><input value={search} onChange={(event) => { setSearch(event.target.value); setItemPage(0); setHasMoreItems(false); setCatalog([]) }} placeholder={type === 'availability' ? 'icmpping, ping, status...' : 'CPU, memória, tráfego enviado/recebido...'} /></label>
          {type === 'timeseries' ? (
            <div className="dialog-field widget-items-field"><span>Itens do gráfico <small>{selectedItemIds.length} de 8 selecionados</small></span>
              <select className="item-picker-select" aria-label="Selecione um item para adicionar ao gráfico" value={itemPickerValue} onChange={(event) => {
                const nextValue = event.target.value
                const item = catalog.find((entry) => String(entry.itemId) === nextValue)
                if (item) toggleItem(item)
                setItemPickerValue('')
              }}>
                <option value="">{itemsLoading ? 'Carregando itens...' : 'Selecione um item...'}</option>
                {catalog.map((item) => {
                  const isSelected = selectedItemIds.includes(item.itemId)
                  return <option key={item.itemId} value={item.itemId} disabled={isSelected || selectedItemIds.length >= 8}>{item.itemName}{item.unit ? ` (${item.unit})` : ''}{isSelected ? ' — já adicionado' : ''}</option>
                })}
                {!catalog.length && !itemsLoading && <option value="" disabled>Nenhum item encontrado</option>}
              </select>
              <div className="selected-item-list" aria-label="Itens selecionados para o gráfico">
                {!selectedItems.length && <span className="item-selection-empty">Os itens escolhidos aparecerão aqui. Pesquise e selecione um item para começar.</span>}
                {selectedItems.map((item) => <div className="selected-item-row" key={item.itemId}>
                  <span className="selected-item-marker" aria-hidden="true" />
                  <span className="selected-item-copy"><strong>{item.itemName}</strong><small>{item.unit || 'sem unidade'} <i>·</i> {item.key || 'chave do Zabbix'}</small></span>
                  <button type="button" onClick={() => toggleItem(item)} aria-label={`Remover ${item.itemName} do gráfico`}>Remover</button>
                </div>)}
              </div>
              <span className="item-picker-hint">Escolha até 8 itens do equipamento. Itens com unidades diferentes recebem escalas próprias no gráfico.</span>
              {hasMoreItems && <button className="catalog-more" type="button" disabled={itemsLoading} onClick={() => { setItemsLoading(true); setItemPage((current) => current + 1) }}>{itemsLoading ? 'Carregando...' : 'Carregar mais itens'}</button>}
            </div>
          ) : (
            <label className="dialog-field"><span>{type === 'availability' ? 'Item de estado (1 = UP, 0 = DOWN)' : 'Item do Zabbix'}</span><select value={itemId} onChange={(event) => { setItemId(event.target.value); setSelectedItemIds(event.target.value ? [Number(event.target.value)] : []); setTitle('') }} required><option value="">{itemsLoading ? 'Carregando itens...' : 'Selecione um item...'}</option>{selected && !catalog.some((item) => String(item.itemId) === itemId) && <option value={selected.itemId}>{selected.itemName}</option>}{catalog.map((item) => <option key={item.itemId} value={item.itemId}>{item.itemName}{item.unit ? ` (${item.unit})` : ''}</option>)}</select></label>
          )}
          {itemError && <p className="dialog-error" role="alert">{itemError}</p>}
          {!itemsLoading && !itemError && !catalog.length && <p className="dialog-hint">Nenhum item numérico disponível para este equipamento.</p>}
        </>}
        <label className="dialog-field widget-title-field"><span>Título do widget</span><input value={title} maxLength={100} onChange={(event) => setTitle(event.target.value)} placeholder={type === 'camera' ? 'Câmera ao vivo' : type === 'ups' ? upsHostName || 'Monitoramento de nobreak' : type === 'incidents' ? 'Incidentes · Zabbix' : selected?.itemName || 'Título personalizado'} /></label>
        {sectionKind !== 'topology' && sectionKind !== 'ups' && !(dashboardType === 'topology' && !widget?.sectionId) && (
          <label className="dialog-field"><span>Coluna inicial na grade</span>
            <select value={col} onChange={(event) => setCol(event.target.value)}>
              <option value="">Automática (o sistema posiciona)</option>
              {[1, 2, 3, 4].filter((option) => option + (widget?.width || (type === 'timeseries' ? 2 : 1)) - 1 <= 4).map((option) => <option key={option} value={option}>Coluna {option}</option>)}
            </select>
            <span className="dialog-hint">Estilo Grafana: escolha em qual das 4 colunas o card começa. Para o tamanho, arraste o canto do card (largura e altura em linhas) ou use os botões +/− (largura).</span>
          </label>
        )}
        {type === 'availability' && <p className="dialog-hint">Use um item como <strong>icmpping</strong> que retorna 1 quando responde e 0 quando cai. A recuperação fica amarela por 30s; quedas ficam vermelhas e oscilações frequentes amarelas.</p>}
        <div className="dialog-actions"><button className="dialog-cancel" type="button" onClick={onClose}>Cancelar</button><button className="dialog-submit" type="submit" disabled={type === 'camera' ? !cameraUrl.trim() : type === 'ups' ? !upsDevices.some((item) => item.host_name === upsHostName) : type === 'incidents' ? false : !selected || hostsLoading || itemsLoading || (type === 'timeseries' && !selectedItems.length)}>{widget ? 'Salvar alterações' : 'Adicionar ao painel'}</button></div>
      </form>
    </div>
  )
}

function DashboardCreateDialog({ onClose, onCreate, defaultVisibility = 'private' }) {
  const [title, setTitle] = useState('')
  const [type, setType] = useState('general')
  const [visibility, setVisibility] = useState(defaultVisibility === 'public' ? 'public' : 'private')

  function submit(event) {
    event.preventDefault()
    const cleanTitle = title.trim()
    if (cleanTitle) onCreate({ title: cleanTitle, type, visibility })
  }

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <form className="section-dialog" role="dialog" aria-modal="true" aria-labelledby="new-dashboard-title" onSubmit={submit}>
        <div className="dialog-heading"><div><span className="eyebrow">NOVO PAINEL</span><h2 id="new-dashboard-title">Criar painel</h2></div><button className="dialog-close" type="button" aria-label="Fechar" onClick={onClose}><Icon name="close" size={17} /></button></div>
        <label className="dialog-field"><span>Nome do painel</span><input autoFocus maxLength={100} value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Ex.: Rede e conectividade" required /></label>
        <label className="dialog-field"><span>Tipo de painel</span><select value={type} onChange={(event) => setType(event.target.value)}><option value="general">Geral — indicadores e gráficos</option><option value="network">Rede — disponibilidade e tráfego</option><option value="topology">Mapa — hosts e gráficos organizáveis</option></select></label>
        <fieldset className="dialog-field visibility-field" aria-label="Visibilidade do painel">
          <span>Visibilidade</span>
          <div className="visibility-options" role="radiogroup">
            <label><input type="radio" name="dashboard-visibility" checked={visibility === 'private'} onChange={() => setVisibility('private')} /><span><strong>Privado</strong><small>Somente você e os administradores veem e usam este painel.</small></span></label>
            <label><input type="radio" name="dashboard-visibility" checked={visibility === 'public'} onChange={() => setVisibility('public')} /><span><strong>Público</strong><small>Todos os usuários autenticados veem este painel na lista de painéis.</small></span></label>
          </div>
        </fieldset>
        <p className="dialog-hint">{type === 'topology' ? 'Você pode criar vários mapas independentes. Cada um começa vazio e pode ter seus próprios equipamentos, ícones, enlaces e métricas.' : type === 'network' ? 'O painel começará vazio. Adicione cards UP/DOWN e gráficos de uma ou mais interfaces.' : 'O painel começará vazio e aceitará indicadores de valor e gráficos.'} A visibilidade pode ser trocada a qualquer momento na biblioteca de painéis.</p>
        <div className="dialog-actions"><button className="dialog-cancel" type="button" onClick={onClose}>Cancelar</button><button className="dialog-submit" type="submit">Criar painel</button></div>
      </form>
    </div>
  )
}

const ROLE_LABELS = {
  administrator: 'Administrator · acesso total',
  moderator: 'Moderador · adiciona e move',
  view: 'Visualizador · painéis visíveis e próprios',
}

// Faixa de ajuste do controle de tamanho do modo apresentação (em %).
// Intenção explícita de login: marcada pelo botão "Entrar" (e por redirecionamentos
// de páginas administrativas). Sem ela, um visitante anônimo cuja URL esteja salva
// em #/login ou #/unauthorized (o caso da TV) cai direto no painel — a TV nunca
// fica presa na tela de autenticação.
const LOGIN_INTENT_STORAGE_KEY = 'nti-login-intent'
let loginIntentFallback = false
function hasLoginIntent() {
  try {
    if (window.sessionStorage.getItem(LOGIN_INTENT_STORAGE_KEY) === '1') return true
  } catch {
    // sessionStorage indisponível: usa o fallback em memória.
  }
  return loginIntentFallback
}
function markLoginIntent() {
  loginIntentFallback = true
  try {
    window.sessionStorage.setItem(LOGIN_INTENT_STORAGE_KEY, '1')
  } catch {
    // ignorado: o fallback em memória já foi marcado acima
  }
}
function clearLoginIntent() {
  loginIntentFallback = false
  try {
    window.sessionStorage.removeItem(LOGIN_INTENT_STORAGE_KEY)
  } catch {
    // ignorado: o fallback em memória já foi limpo acima
  }
}

const KIOSK_ZOOM_MIN = 90
const KIOSK_ZOOM_MAX = 260
const KIOSK_ZOOM_STEP = 10
const KIOSK_ZOOM_STORAGE_KEY = 'nti-kiosk-zoom'

// Faixa de ajuste do controle de tamanho da página fora do modo apresentação
// (TV e telas largas): permite reduzir o zoom para caber mais cards por tela.
const PAGE_ZOOM_MIN = 60
const PAGE_ZOOM_MAX = 160
const PAGE_ZOOM_STEP = 5
const PAGE_ZOOM_STORAGE_KEY = 'nti-page-zoom'

// Zoom padrão do modo apresentação por largura de viewport, em %. Espelha
// os breakpoints do CSS (.kiosk-mode em App.css): 1.05 a partir de 2560px
// e 0.9 nos demais casos (10% menor que o layout normal para caber mais).
function autoKioskZoomPercent() {
  if (window.matchMedia('(min-width: 2560px)').matches) return 105
  return 90
}

function LoginScreen({ onLogin, loading, error }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')

  function submit(event) {
    event.preventDefault()
    onLogin(username, password)
  }

  return (
    <main className="login-screen">
      <div className="login-glow" />
      <form className="login-card" onSubmit={submit}>
        <div className="brand login-brand"><span className="brand-symbol"><Icon name="activity" size={21} /></span><span className="brand-name">NTIBIX<small>MONITORAMENTO E OBSERVABILIDADE</small></span></div>
        <div className="eyebrow"><span className="eyebrow-line" />ACESSO SEGURO · NTI</div>
        <h1>Bem-vindo de volta</h1>
        <p>Entre para acessar os painéis de monitoramento.</p>
        <label className="dialog-field"><span>Usuário</span><input autoComplete="username" autoFocus value={username} onChange={(event) => setUsername(event.target.value)} placeholder="Seu usuário" required /></label>
        <label className="dialog-field"><span>Senha</span><input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder="Sua senha" required /></label>
        {error && <p className="dialog-error" role="alert">{error}</p>}
        <button className="dialog-submit login-submit" type="submit" disabled={loading}>{loading ? 'Entrando...' : 'Entrar'}</button>
        <small className="login-footnote">Acesso monitorado · NTIBIX</small>
      </form>
    </main>
  )
}

function UserAdministration({ dashboards, currentUser }) {
  const [users, setUsers] = useState([])
  const [drafts, setDrafts] = useState({})
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState('view')
  const [dashboardIds, setDashboardIds] = useState([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [userToDelete, setUserToDelete] = useState(null)

  const fetchUsers = useCallback(async (signal) => {
    const response = await fetch('/api/users', { signal })
    const payload = await parseApiResponse(response)
    if (!response.ok) throw new Error(payload.error || 'Não foi possível carregar os usuários.')
    return payload
  }, [])

  const loadUsers = useCallback(async () => {
    try {
      const payload = await fetchUsers()
      setUsers(payload)
      setDrafts(Object.fromEntries(payload.map((user) => [user.id, {
        role: user.role,
        dashboardIds: user.dashboardIds,
        password: '',
      }])))
      setError('')
    } catch (requestError) {
      setError(normalizeApiError(requestError, 'Não foi possível carregar os usuários.'))
    } finally { setLoading(false) }
  }, [fetchUsers])

  useEffect(() => {
    const controller = new AbortController()
    fetchUsers(controller.signal)
      .then((payload) => {
        if (controller.signal.aborted) return
        setUsers(payload)
        setDrafts(Object.fromEntries(payload.map((user) => [user.id, {
          role: user.role,
          dashboardIds: user.dashboardIds,
          password: '',
        }])))
      })
      .catch((requestError) => {
        if (requestError.name !== 'AbortError') setError(normalizeApiError(requestError, 'Não foi possível carregar os usuários.'))
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [fetchUsers])

  const toggleDashboard = (ids, targetId) => ids.includes(targetId)
    ? ids.filter((id) => id !== targetId)
    : [...ids, targetId]

  async function createUser(event) {
    event.preventDefault()
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch('/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, role, dashboardIds: role === 'view' ? dashboardIds : [] }),
      })
      const payload = await parseApiResponse(response)
      if (!response.ok) throw new Error(payload.error || 'Não foi possível criar o usuário.')
      setUsername('')
      setPassword('')
      setDashboardIds([])
      setNotice(`Usuário ${payload.username} criado.`)
      await loadUsers()
    } catch (requestError) {
      setError(normalizeApiError(requestError, 'Não foi possível criar o usuário.'))
    } finally {
      setSaving(false)
    }
  }

  async function saveUser(user) {
    const draft = drafts[user.id]
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch(`/api/users/${encodeURIComponent(user.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: draft.role,
          dashboardIds: draft.dashboardIds,
          password: draft.password,
        }),
      })
      const payload = await parseApiResponse(response)
      if (!response.ok) throw new Error(payload.error || 'Não foi possível salvar o usuário.')
      setNotice(`Permissões de ${payload.username} atualizadas.`)
      await loadUsers()
    } catch (requestError) {
      setError(normalizeApiError(requestError, 'Não foi possível salvar o usuário.'))
    } finally {
      setSaving(false)
    }
  }

  async function deleteUser(user) {
    setSaving(true)
    setError('')
    try {
      const response = await fetch(`/api/users/${encodeURIComponent(user.id)}`, { method: 'DELETE' })
      const payload = await parseApiResponse(response)
      if (!response.ok) throw new Error(payload.error || 'Não foi possível excluir o usuário.')
      setNotice(`Usuário ${user.username} excluído.`)
      await loadUsers()
    } catch (requestError) {
      setError(normalizeApiError(requestError, 'Não foi possível excluir o usuário.'))
    } finally {
      setSaving(false)
    }
  }

  async function setUserDisabled(user, disabled) {
    setSaving(true)
    setError('')
    try {
      const response = await fetch(`/api/users/${encodeURIComponent(user.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ disabled }),
      })
      const payload = await parseApiResponse(response)
      if (!response.ok) throw new Error(payload.error || 'Não foi possível alterar o estado do usuário.')
      setNotice(`Conta ${payload.disabled ? 'desativada' : 'ativada'}: ${payload.username}.`)
      await loadUsers()
    } catch (requestError) {
      setError(normalizeApiError(requestError, 'Não foi possível alterar o usuário.'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="content-section user-admin">
      <div className="user-admin-intro"><div><h2>Contas e grupos de acesso</h2><p>Controle quem pode administrar, organizar ou apenas visualizar cada painel.</p></div><span className="user-admin-badge">{users.length} usuários</span></div>
      {error && <div className="error-banner" role="alert"><Icon name="alert" size={18} /><div><strong>Não foi possível atualizar as contas</strong><span>{error}</span></div></div>}
      {notice && <p className="user-admin-notice" role="status">{notice}</p>}
      <form className="user-create-form" onSubmit={createUser}>
        <h3>Criar usuário</h3>
        <div className="user-create-fields">
          <label className="dialog-field"><span>Nome de usuário</span><input minLength="3" maxLength="40" autoComplete="off" value={username} onChange={(event) => setUsername(event.target.value)} placeholder="ex.: operador-01" required /></label>
          <label className="dialog-field"><span>Senha inicial · mínimo 8 caracteres</span><input type="password" minLength="8" maxLength="200" autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} required /></label>
          <label className="dialog-field"><span>Grupo</span><select value={role} onChange={(event) => { setRole(event.target.value); setDashboardIds([]) }}>{Object.entries(ROLE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        </div>
        {role === 'view' && <fieldset className="dashboard-permissions"><legend>Painéis que este usuário poderá visualizar</legend>{dashboards.map((dashboard) => <label key={dashboard.id}><input type="checkbox" checked={dashboardIds.includes(dashboard.id)} onChange={() => setDashboardIds((current) => toggleDashboard(current, dashboard.id))} />{dashboard.title}</label>)}</fieldset>}
        <button className="edit-panel-button" type="submit" disabled={saving}>{saving ? 'Salvando...' : 'Criar usuário'}</button>
      </form>
      <div className="user-list">
        {loading ? <div className="loading-banner"><span className="loading-spinner" /><div><strong>Carregando usuários</strong></div></div> : users.map((user) => {
          const draft = drafts[user.id] || { role: user.role, dashboardIds: user.dashboardIds, password: '' }
          const isSelf = user.id === currentUser.id
          return (
            <article className="user-row" key={user.id}>
              <div className="user-row-heading"><span className={`user-state ${user.disabled ? 'disabled' : ''}`} /><div><strong>{user.username}</strong><small>{user.disabled ? 'Conta desativada' : ROLE_LABELS[user.role]}</small></div>{isSelf && <span className="user-self-tag">Sua conta</span>}</div>
              <div className="user-row-edit">
                <label className="dialog-field"><span>Grupo</span><select value={draft.role} disabled={isSelf} onChange={(event) => setDrafts((current) => ({ ...current, [user.id]: { ...current[user.id], role: event.target.value, dashboardIds: event.target.value === 'view' ? current[user.id].dashboardIds : [] } }))}>{Object.entries(ROLE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
                <label className="dialog-field"><span>Redefinir senha (opcional)</span><input type="password" minLength="8" maxLength="200" autoComplete="new-password" value={draft.password} placeholder="Mínimo 8 caracteres" onChange={(event) => setDrafts((current) => ({ ...current, [user.id]: { ...current[user.id], password: event.target.value } }))} /></label>
              </div>
              {draft.role === 'view' && <fieldset className="dashboard-permissions"><legend>Painéis atribuídos</legend>{dashboards.map((dashboard) => <label key={dashboard.id}><input type="checkbox" checked={draft.dashboardIds.includes(dashboard.id)} onChange={() => setDrafts((current) => ({ ...current, [user.id]: { ...current[user.id], dashboardIds: toggleDashboard(current[user.id].dashboardIds, dashboard.id) } }))} />{dashboard.title}</label>)}</fieldset>}
              <div className="user-row-actions"><button className="edit-panel-button" type="button" disabled={saving} onClick={() => saveUser(user)}>Salvar permissões</button>{!isSelf && <><button className="section-action" type="button" disabled={saving} onClick={() => setUserDisabled(user, !user.disabled)}>{user.disabled ? 'Ativar conta' : 'Desativar conta'}</button><button className="section-action section-delete" type="button" disabled={saving} onClick={() => setUserToDelete(user)} aria-label={`Excluir ${user.username}`}><Icon name="trash" size={14} /></button></>}</div>
            </article>
          )
        })}
      </div>
      {userToDelete && <ConfirmDialog title="Excluir usuário?" message={`A conta de ${userToDelete.username} será removida. Esta ação não pode ser desfeita.`} onCancel={() => setUserToDelete(null)} onConfirm={async () => {
        const target = userToDelete
        setUserToDelete(null)
        await deleteUser(target)
      }} busy={saving} />}
    </section>
  )
}

function App() {
  const [authUser, setAuthUser] = useState(null)
  const [authLoading, setAuthLoading] = useState(true)
  const [loginLoading, setLoginLoading] = useState(false)
  const [authError, setAuthError] = useState('')
  const [dashboard, setDashboard] = useState({ icmp: [], servers: [], ups: [], alerts: [], updatedAt: null })
  const [alertToast, setAlertToast] = useState(null)
  const [alertCenterOpen, setAlertCenterOpen] = useState(false)
  const [seenAlertIds, setSeenAlertIds] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [search, setSearch] = useState('')
  const [lastUpdated, setLastUpdated] = useState(null)
  const [clockNow, setClockNow] = useState(0)
  const [editMode, setEditMode] = useState(false)
  const [layout, setLayout] = useState(EMPTY_LAYOUT)
  const [layoutLoaded, setLayoutLoaded] = useState(false)
  const [configLoading, setConfigLoading] = useState(true)
  const [configReload, setConfigReload] = useState(0)
  const [configOwnerId, setConfigOwnerId] = useState(null)
  const [configConflict, setConfigConflict] = useState(false)
  const [config, setConfig] = useState(null)
  const [page, setPage] = useState('overview')
  const [sidebarHidden, setSidebarHidden] = useState(false)
  const [widgetDialog, setWidgetDialog] = useState(null)
  const [connectionDialog, setConnectionDialog] = useState(null)
  const [dashboardCreateOpen, setDashboardCreateOpen] = useState(false)
  const [alertFilter, setAlertFilter] = useState('all')
  const [severityFilter, setSeverityFilter] = useState('all')
  const [alertPeriod, setAlertPeriod] = useState('all')
  const [kioskMode, setKioskMode] = useState(false)
  const [kioskPaused, setKioskPaused] = useState(false)
  const [kioskMapHeight, setKioskMapHeight] = useState(30)
  const [kioskZoom, setKioskZoom] = useState(() => {
    const stored = Number(window.localStorage.getItem(KIOSK_ZOOM_STORAGE_KEY))
    return Number.isFinite(stored) && stored >= KIOSK_ZOOM_MIN && stored <= KIOSK_ZOOM_MAX ? stored : null
  })
  const kioskZoomEffective = kioskZoom ?? autoKioskZoomPercent()
  const changeKioskZoom = (delta) => {
    const next = Math.min(KIOSK_ZOOM_MAX, Math.max(KIOSK_ZOOM_MIN, kioskZoomEffective + delta))
    setKioskZoom(next)
    window.localStorage.setItem(KIOSK_ZOOM_STORAGE_KEY, String(next))
  }
  const [pageZoom, setPageZoom] = useState(() => {
    const stored = Number(window.localStorage.getItem(PAGE_ZOOM_STORAGE_KEY))
    return Number.isFinite(stored) && stored >= PAGE_ZOOM_MIN && stored <= PAGE_ZOOM_MAX ? stored : null
  })
  const pageZoomEffective = pageZoom ?? 100
  const changePageZoom = (delta) => {
    const next = Math.min(PAGE_ZOOM_MAX, Math.max(PAGE_ZOOM_MIN, pageZoomEffective + delta))
    setPageZoom(next)
    window.localStorage.setItem(PAGE_ZOOM_STORAGE_KEY, String(next))
  }
  const [floatingCamera, setFloatingCamera] = useState(null)
  const [floatingCameraPosition, setFloatingCameraPosition] = useState({ x: 24, y: 90 })
  const [floatingCameraWidth, setFloatingCameraWidth] = useState(640)
  const [configError, setConfigError] = useState('')
  const [sectionDialog, setSectionDialog] = useState(null)
  const [confirmation, setConfirmation] = useState(null)
  const [mapClipboard, setMapClipboard] = useState(null)
  const [widgetHistories, setWidgetHistories] = useState({})
  const [saveNotice, setSaveNotice] = useState(null)
  const [backupBusy, setBackupBusy] = useState(false)
  const [backupNotice, setBackupNotice] = useState('')
  const [backupError, setBackupError] = useState('')
  const [importSource, setImportSource] = useState(null)
  const backupFileInputRef = useRef(null)
  const dashboardRef = useRef(dashboard)
  const floatingCameraRef = useRef(null)
  const cameraDragOffset = useRef(null)
  const requestInProgress = useRef(false)
  const configSaveQueue = useRef(Promise.resolve())
  const saveRevision = useRef(0)
  const lastPersistedSnapshot = useRef('')
  const lastPersistedConfig = useRef(null)
  const [isConfigDirty, setIsConfigDirty] = useState(false)
  const [configSaveNonce, setConfigSaveNonce] = useState(0)
  const immediateSaveRef = useRef(false)
  const configSavePendingRef = useRef(0)
  const configSyncBusy = useRef(false)
  const liveLayoutRef = useRef(null)
  const liveConfigRef = useRef(null)
  const isAdministrator = authUser?.role === 'administrator'
  const canEditDashboard = authUser?.role === 'administrator' || authUser?.role === 'moderator'
  // Contas visualizadoras administram por completo (edição, organização e
  // visibilidade) apenas o painel ativo quando o criaram.
  const ownsThisDashboard = authUser?.role === 'view' && Boolean(layout?.ownerId) && layout?.ownerId === authUser?.id
  const canEditThisDashboard = canEditDashboard || ownsThisDashboard
  const canManageWidgets = isAdministrator || ownsThisDashboard
  const activeLayout = useMemo(() => page === 'connectivity'
    ? { ...EMPTY_CONNECTIVITY_LAYOUT, ...config?.connectivityLayout }
    : page === 'servers'
      ? { ...EMPTY_SERVER_LAYOUT, ...config?.serverLayout }
      : { ...EMPTY_LAYOUT, ...layout }, [config?.connectivityLayout, config?.serverLayout, layout, page])

  const updateActiveLayout = (updater) => {
    if (page === 'connectivity' || page === 'servers') {
      setConfig((current) => ({
        ...current,
        ...(page === 'connectivity'
          ? { connectivityLayout: updater(current.connectivityLayout || EMPTY_CONNECTIVITY_LAYOUT) }
          : { serverLayout: updater(current.serverLayout || EMPTY_SERVER_LAYOUT) }),
      }))
    } else {
      setLayout(updater)
    }
  }

  const refreshSeconds = config?.preferences?.refreshSeconds || 30
  const autoRefresh = config?.preferences?.autoRefresh !== false
  const widgetItemIdsKey = useMemo(
    () => {
      const metricWidgets = layout.widgets.filter((widget) => !['camera', 'ups', 'map-label'].includes(widget.type))
      const trafficConnections = getConnectionTrafficItems(layout.connections)
      const ranges = [...new Set([
        ...metricWidgets.map((widget) => widget.range || '1h'),
        ...(trafficConnections.length ? ['15m'] : []),
      ])].sort()
      if (!ranges.length) return ''
      return JSON.stringify(Object.fromEntries(ranges.map((range) => [
        range,
        [...new Set([
          ...metricWidgets
          .filter((widget) => (widget.range || '1h') === range)
          .flatMap((widget) => widget.itemIds || [widget.itemId])
          .map(Number)
          .filter((id) => Number.isSafeInteger(id) && id > 0),
          ...(range === '15m'
            ? trafficConnections.map((trafficItem) => Number(trafficItem.itemId))
              .filter((id) => Number.isSafeInteger(id) && id > 0)
            : []),
        ])].sort((a, b) => a - b),
      ])))
    },
    [layout.connections, layout.widgets],
  )
  const connectionTraffic = useMemo(() => Object.fromEntries(layout.connections.map((connection) => {
    const configuredItems = connection.trafficItems || (connection.trafficItem
      ? { [getTrafficDirection(connection.trafficItem.key) === 'ENVIADO' ? 'sent' : 'received']: connection.trafficItem }
      : {})
    return [connection.id, Object.fromEntries(Object.entries(configuredItems).map(([direction, trafficItem]) => {
      const history = widgetHistories[`15m:${trafficItem.itemId}`]?.history
      return [direction, {
        value: connectionTrafficMbps(history?.points, history?.item?.unit || trafficItem.unit),
        title: `${trafficItem.hostName} · ${trafficItem.itemName}`,
      }]
    }))]
  })), [layout.connections, widgetHistories])

  const loadDashboard = useCallback(async (signal) => {
    try {
      const response = await fetch('/api/dashboard', { signal })
      const payload = await parseApiResponse(response)
      if (!response.ok) throw new Error(payload.error || 'Não foi possível carregar os dados.')
      const previousAlertIds = new Set(dashboardRef.current.alerts
        .filter((alert) => alert.status === 'active')
        .map((alert) => alert.id))
      const newlyOpenedAlerts = (payload.alerts || [])
        .filter((alert) => alert.status === 'active' && !previousAlertIds.has(alert.id))
      const nextDashboard = { ...dashboardRef.current, ...payload }
      dashboardRef.current = nextDashboard
      setDashboard(nextDashboard)
      if (newlyOpenedAlerts.length) {
        const highestPriorityAlert = newlyOpenedAlerts.sort((first, second) => (
          (first.severity === 'critical' ? 0 : 1) - (second.severity === 'critical' ? 0 : 1)
          || new Date(second.startedAt) - new Date(first.startedAt)
        ))[0]
        setAlertToast(highestPriorityAlert)
      }
      setError('')
      setLastUpdated(new Date(payload.updatedAt || Date.now()))
    } catch (requestError) {
      if (requestError.name !== 'AbortError') {
        console.error('Falha ao carregar os dados de monitoramento:', requestError)
        setError(normalizeApiError(requestError, 'Falha ao conectar à API de monitoramento. Verifique a conexão e tente novamente.'))
      }
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!alertToast) return undefined
    const timeout = window.setTimeout(() => setAlertToast(null), 10_000)
    return () => window.clearTimeout(timeout)
  }, [alertToast, authUser])

  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/auth/me', { signal: controller.signal })
      .then(async (response) => {
        const payload = await parseApiResponse(response)
        if (!response.ok) {
          const error = new Error(payload.error || 'Sua sessão não está autenticada.')
          error.status = response.status
          throw error
        }
        setAuthUser(payload.user)
      })
      .catch((requestError) => {
        if (requestError.name !== 'AbortError') {
          // Sem sessão basta seguir anônimo: navegar entre dashboards e
          // painéis é público; o login só entra para alterar/configurar.
          console.warn('Navegação anônima (sessão inicial não autenticada):', requestError.message)
          setAuthUser(null)
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setAuthLoading(false)
      })
    return () => controller.abort()
  }, [])

  const handleLogin = async (username, password) => {
    setLoginLoading(true)
    setAuthError('')
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      })
      const payload = await parseApiResponse(response)
      if (!response.ok) throw new Error(payload.error || 'Não foi possível entrar.')
      setConfigLoading(true)
      setConfigOwnerId(null)
      lastPersistedConfig.current = null
      setConfigConflict(false)
      const emptyDashboard = { icmp: [], servers: [], ups: [], alerts: [], updatedAt: null }
      dashboardRef.current = emptyDashboard
      setDashboard(emptyDashboard)
      setAlertToast(null)
      setAlertCenterOpen(false)
      setSeenAlertIds([])
      setLastUpdated(null)
      setAuthUser(payload.user)
      clearLoginIntent()
      const nextRoute = payload.user.role === 'view'
        ? payload.user.dashboardIds[0] ? `#/dashboard/${payload.user.dashboardIds[0]}` : '#/dashboards'
        : '#/overview'
      window.location.hash = nextRoute
    } catch (requestError) {
      setAuthError(normalizeApiError(requestError, 'Não foi possível entrar.'))
    } finally {
      setLoginLoading(false)
    }
  }

  const handleLogout = useCallback(async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST' })
    } catch (requestError) {
      console.error('Falha ao encerrar a sessão no servidor:', requestError)
    } finally {
      setAuthUser(null)
      setConfig(null)
      setConfigOwnerId(null)
      lastPersistedConfig.current = null
      setConfigConflict(false)
      setConfigLoading(true)
      setLayoutLoaded(false)
      const emptyDashboard = { icmp: [], servers: [], ups: [], alerts: [], updatedAt: null }
      dashboardRef.current = emptyDashboard
      setDashboard(emptyDashboard)
      setAlertToast(null)
      setAlertCenterOpen(false)
      setSeenAlertIds([])
      setLastUpdated(null)
      window.location.hash = '#/login'
    }
  }, [])
  const goToLogin = useCallback(() => {
    markLoginIntent()
    window.location.hash = '#/login'
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const refresh = async () => {
      if (requestInProgress.current) return
      requestInProgress.current = true
      try {
        await loadDashboard(controller.signal)
      } finally {
        requestInProgress.current = false
      }
    }
    const initialLoad = window.setTimeout(refresh, 0)
    const interval = autoRefresh ? window.setInterval(refresh, refreshSeconds * 1000) : null
    return () => {
      controller.abort()
      window.clearTimeout(initialLoad)
      if (interval) window.clearInterval(interval)
    }
  }, [authUser, autoRefresh, refreshSeconds, loadDashboard])

  useEffect(() => {
    if (configOwnerId !== (authUser?.id ?? null) || page !== 'dashboard' || !widgetItemIdsKey) return undefined
    const itemsByRange = JSON.parse(widgetItemIdsKey)
    const itemKeys = Object.entries(itemsByRange).flatMap(([range, itemIds]) => itemIds.map((itemId) => `${range}:${itemId}`))
    let active = true
    let inFlight = false
    let controller

    const refreshWidgetHistories = async () => {
      if (inFlight) return
      inFlight = true
      controller = new AbortController()
      const loaded = {}
      try {
        for (const [range, itemIds] of Object.entries(itemsByRange)) {
          for (let offset = 0; offset < itemIds.length; offset += 100) {
            const batch = itemIds.slice(offset, offset + 100)
            const params = new URLSearchParams({ itemIds: batch.join(','), range })
            const response = await fetch(`/api/history?${params}`, { signal: controller.signal })
            const payload = await parseApiResponse(response)
            if (!response.ok) throw new Error(payload.error || 'Não foi possível carregar o histórico dos indicadores.')
            for (const itemId of batch) {
              if (payload[itemId]) loaded[`${range}:${itemId}`] = payload[itemId]
            }
          }
        }
        if (active) {
          setWidgetHistories((current) => {
            const next = Object.fromEntries(Object.entries(current).filter(([key]) => itemKeys.includes(key)))
            for (const key of itemKeys) {
              next[key] = loaded[key]
                ? { history: loaded[key], error: '' }
                : { history: null, error: 'O item não está mais disponível no Zabbix.' }
            }
            return next
          })
        }
      } catch (requestError) {
        if (active && requestError.name !== 'AbortError') {
          console.error('Falha ao carregar os históricos dos indicadores:', requestError)
          const message = normalizeApiError(requestError, 'Não foi possível conectar ao serviço de histórico.')
          setWidgetHistories((current) => Object.fromEntries(itemKeys.map((key) => [
            key,
            { history: current[key]?.history || null, error: message },
          ])))
        }
      } finally {
        inFlight = false
      }
    }

    refreshWidgetHistories()
    if (!autoRefresh) return () => {
      active = false
      controller?.abort()
    }
    const interval = window.setInterval(refreshWidgetHistories, refreshSeconds * 1000)
    return () => {
      active = false
      controller?.abort()
      window.clearInterval(interval)
    }
  }, [authUser, autoRefresh, configOwnerId, page, refreshSeconds, widgetItemIdsKey])

  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/dashboard-config', { signal: controller.signal })
      .then(async (response) => {
        const payload = await parseApiResponse(response)
        if (!response.ok) throw new Error(payload.error || 'Não foi possível carregar as configurações.')
        const dashboards = Array.isArray(payload.dashboards) ? payload.dashboards : []
        const routeDashboardId = window.location.hash.startsWith('#/dashboard/')
          ? window.location.hash.slice('#/dashboard/'.length).split(/[?&]/)[0]
          : null
        const active = dashboards.find((item) => item.id === routeDashboardId)
          || dashboards.find((item) => item.id === payload.defaultDashboardId)
          || dashboards.find((item) => item.id === payload.activeDashboardId)
          || dashboards[0]
        if (!active) {
          if (!authUser) {
            // Anônimo: o painel pedido é privado (ou não existe) e não há
            // nenhum público para abrir — login é necessário.
            markLoginIntent()
            window.location.hash = '#/login'
            return
          }
          if (dashboards.length === 0 && authUser?.role === 'view') {
            // Conta ainda sem painéis visíveis: entra na biblioteca vazia,
            // onde é liberado o botão para criar o primeiro painel.
            const emptyConfig = { ...payload, activeDashboardId: '' }
            lastPersistedSnapshot.current = JSON.stringify(emptyConfig)
            lastPersistedConfig.current = emptyConfig
            setConfig(emptyConfig)
            setConfigOwnerId(authUser.id)
            setLayout(EMPTY_LAYOUT)
            setConfigError('')
            setLayoutLoaded(true)
            if (window.location.hash === '#/dashboards') setPage('dashboards')
            else window.location.hash = '#/dashboards'
            return
          }
          throw new Error('Nenhum dashboard válido foi encontrado na configuração.')
        }
        const loadedConfig = { ...payload, activeDashboardId: active.id }
        lastPersistedSnapshot.current = JSON.stringify(loadedConfig)
        lastPersistedConfig.current = loadedConfig
        setConfig(loadedConfig)
        setConfigOwnerId(authUser?.id ?? null)
        setLayout({ ...active, widgets: resolveLayoutMapPositions(active) })
        setConfigError('')
        setLayoutLoaded(true)
        if (window.location.hash.startsWith('#/')) setPage(window.location.hash.slice(2).split('/')[0])
        else {
          setPage('dashboard')
          window.location.hash = `#/dashboard/${active.id}`
        }
      })
      .catch((requestError) => {
        if (requestError.name !== 'AbortError') {
          console.error('Falha ao carregar as configurações do painel:', requestError)
          setConfigError(normalizeApiError(requestError, 'Não foi possível conectar ao serviço de configurações.'))
          setLayoutLoaded(true)
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setConfigLoading(false)
      })
    return () => controller.abort()
  }, [authUser, configReload])

  async function exportDashboards() {
    setBackupBusy(true)
    setBackupError('')
    setBackupNotice('')
    try {
      const response = await fetch('/api/backup/export')
      const payload = await parseApiResponse(response)
      if (!response.ok) throw new Error(payload.error || 'Não foi possível exportar os painéis.')
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
      const disposition = response.headers.get('Content-Disposition') || ''
      const fileName = disposition.match(/filename="([^"]+)"/)?.[1] || `ntibix-paineis-${new Date().toISOString().slice(0, 10)}.json`
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = fileName
      document.body.appendChild(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(url)
      setBackupNotice(`Arquivo ${fileName} gerado com ${payload.dashboardCount} painel(is). Use "Importar painéis" no novo ambiente para concluir a migração.`)
    } catch (requestError) {
      setBackupError(normalizeApiError(requestError, 'Não foi possível exportar os painéis.'))
    } finally {
      setBackupBusy(false)
    }
  }

  function handleImportFileChosen(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      let parsed
      try {
        parsed = JSON.parse(String(reader.result))
      } catch {
        setImportSource(null)
        setBackupError('O arquivo selecionado não é um JSON válido.')
        return
      }
      if (!parsed || parsed.format !== 'ntibix-config'
        || !parsed.config || !Array.isArray(parsed.config.dashboards) || parsed.config.dashboards.length === 0) {
        setImportSource(null)
        setBackupError('Arquivo inválido: selecione o JSON gerado pelo botão "Exportar painéis".')
        return
      }
      setBackupError('')
      setBackupNotice('')
      setImportSource({ ...parsed, fileName: file.name })
    }
    reader.onerror = () => setBackupError('Não foi possível ler o arquivo selecionado.')
    reader.readAsText(file)
  }

  async function confirmImport(mode) {
    const source = importSource
    setImportSource(null)
    if (!source) return
    setBackupBusy(true)
    setBackupError('')
    setBackupNotice('')
    try {
      const response = await fetch('/api/backup/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...source, mode }),
      })
      const payload = await parseApiResponse(response)
      if (!response.ok) throw new Error(payload.error || 'Não foi possível importar os painéis.')
      setBackupNotice(`Importação concluída: ${mode === 'replace' ? 'os painéis atuais foram substituídos' : 'os painéis foram mesclados com os atuais'} (${payload.dashboards} painel(is) no ambiente).`)
      setConfig(null)
      setConfigOwnerId(null)
      setLayoutLoaded(false)
      setConfigConflict(false)
      setConfigError('')
      setConfigLoading(true)
      setConfigReload((revision) => revision + 1)
    } catch (requestError) {
      setBackupError(normalizeApiError(requestError, 'Não foi possível importar os painéis.'))
    } finally {
      setBackupBusy(false)
    }
  }

  useEffect(() => {
    if (!authUser || !layoutLoaded || !config || configOwnerId !== authUser.id) return undefined
    const revision = ++saveRevision.current
    const persistedConfig = {
      ...config,
      activeDashboardId: layout.id,
      dashboards: config.dashboards.map((item) => item.id === layout.id ? layout : item),
    }
    const snapshot = JSON.stringify(persistedConfig)
    setIsConfigDirty(snapshot !== lastPersistedSnapshot.current)
    if (snapshot === lastPersistedSnapshot.current) {
      const timeout = window.setTimeout(() => {
        if (revision === saveRevision.current) setSaveNotice(null)
      }, 0)
      return () => window.clearTimeout(timeout)
    }
    const timeout = window.setTimeout(() => {
      immediateSaveRef.current = false
      setSaveNotice({ type: 'saving', message: 'Salvando configurações...' })
      configSavePendingRef.current += 1
      configSaveQueue.current = configSaveQueue.current
        .catch(() => {})
        .then(async () => {
          const baseConfig = lastPersistedConfig.current
          const response = await fetch('/api/dashboard-config', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...persistedConfig, baseConfig }),
          })
          const payload = await parseApiResponse(response)
          if (!response.ok) {
            const requestError = new Error(payload.error || 'Não foi possível salvar o dashboard.')
            requestError.status = response.status
            throw requestError
          }
          lastPersistedConfig.current = payload
          lastPersistedSnapshot.current = JSON.stringify(payload)
          if (revision === saveRevision.current) {
            setConfig(payload)
            setLayout(payload.dashboards.find((item) => item.id === layout.id) || layout)
          } else {
            setConfig((current) => {
              if (!current) return payload
              const sentDashboards = new Map(persistedConfig.dashboards.map((item) => [item.id, item]))
              const localDashboards = new Map(current.dashboards.map((item) => [item.id, item]))
              const savedDashboards = new Map(payload.dashboards.map((item) => [item.id, item]))
              const dashboardIds = [...current.dashboards, ...payload.dashboards]
                .map((item) => item.id)
                .filter((id, index, ids) => ids.indexOf(id) === index)
              const dashboards = dashboardIds.flatMap((id) => {
                const local = localDashboards.get(id)
                const sent = sentDashboards.get(id)
                const saved = savedDashboards.get(id)
                if (JSON.stringify(local) === JSON.stringify(sent)) return saved ? [saved] : []
                return local ? [local] : []
              })
              const merged = { ...current, dashboards }
              for (const key of Object.keys(payload)) {
                if (key === 'dashboards') continue
                if (JSON.stringify(current[key]) === JSON.stringify(persistedConfig[key])) {
                  merged[key] = payload[key]
                }
              }
              return merged
            })
            setLayout((current) => {
              const sent = persistedConfig.dashboards.find((item) => item.id === current.id)
              const saved = payload.dashboards.find((item) => item.id === current.id)
              return saved && JSON.stringify(current) === JSON.stringify(sent) ? saved : current
            })
          }
          if (revision === saveRevision.current) {
            setConfigError('')
            setSaveNotice({ type: 'success', message: 'Configurações salvas com sucesso.' })
          }
        })
        .catch((requestError) => {
          console.error('Falha ao salvar as configurações do painel:', requestError)
          const message = normalizeApiError(requestError, 'Não foi possível conectar ao serviço para salvar as alterações.')
          if (revision === saveRevision.current) {
            setConfigError(message)
            setConfigConflict(requestError.status === 409 || requestError.status === 428)
            setSaveNotice({ type: 'error', message: 'Não foi possível salvar as configurações.' })
          }
        })
        .finally(() => { configSavePendingRef.current = Math.max(0, configSavePendingRef.current - 1) })
    }, immediateSaveRef.current ? 0 : 250)
    return () => window.clearTimeout(timeout)
  }, [authUser, layout, config, configOwnerId, layoutLoaded, configSaveNonce])

  // "Salvar tudo": persiste na hora (sem esperar o debounce) e, como o
  // servidor é a fonte da verdade, as outras telas abertas aplicam a
  // mudança no próximo ciclo de sincronização.
  function handleSaveAll() {
    if (!authUser || !layoutLoaded || !config) return
    if (!isConfigDirty) {
      setSaveNotice({ type: 'success', message: 'Tudo já está salvo e sincronizado.' })
      return
    }
    if (configSavePendingRef.current > 0) {
      setSaveNotice({ type: 'saving', message: 'Salvando configurações...' })
      return
    }
    immediateSaveRef.current = true
    setConfigSaveNonce((nonce) => nonce + 1)
  }

  // Sincronização entre telas: o layout não muda só quando alguém clica em
  // "Salvar tudo" — cada tela que não tem edição pendente aplica a mudança
  // do servidor no próprio ciclo de atualização (sem F5, sem recarregar).
  useEffect(() => {
    if (!autoRefresh || !layoutLoaded) return undefined
    let active = true
    const poll = async () => {
      if (configSyncBusy.current || configSavePendingRef.current > 0) return
      configSyncBusy.current = true
      const controller = new AbortController()
      try {
        const response = await fetch('/api/dashboard-config', { signal: controller.signal })
        if (!response.ok) return
        const payload = await parseApiResponse(response)
        if (!active) return
        const serverDashboards = Array.isArray(payload.dashboards) ? payload.dashboards : []
        if (!serverDashboards.length) return
        const baseline = lastPersistedConfig.current
        // Compara a configuração inteira (painéis, preferências etc.), ignorando
        // o activeDashboardId, que é local de cada cliente.
        const withoutActive = (item) => JSON.stringify({ ...item, activeDashboardId: undefined })
        if (withoutActive(payload) === withoutActive(baseline || {})) return
        const localLayout = liveLayoutRef.current
        const localConfig = liveConfigRef.current
        if (!localLayout || !localConfig) return
        // Edição local pendente: não sobrescrever o que o usuário está fazendo.
        // Snapshot local diferente do último persistido = há edição não salva.
        const currentSnapshot = JSON.stringify({
          ...localConfig,
          activeDashboardId: localLayout.id,
          dashboards: localConfig.dashboards.map((item) => (item.id === localLayout.id ? localLayout : item)),
        })
        if (currentSnapshot !== lastPersistedSnapshot.current) return
        const nextDashboard = serverDashboards.find((item) => item.id === localLayout.id)
          || serverDashboards.find((item) => item.id === payload.activeDashboardId)
          || serverDashboards[0]
        const synced = { ...payload, activeDashboardId: nextDashboard.id }
        lastPersistedConfig.current = synced
        lastPersistedSnapshot.current = JSON.stringify(synced)
        setConfig(synced)
        setLayout({ ...nextDashboard, widgets: resolveLayoutMapPositions(nextDashboard) })
        if (nextDashboard.id !== localLayout.id && window.location.hash.startsWith('#/dashboard/')) {
          window.location.hash = `#/dashboard/${nextDashboard.id}`
        }
        setSaveNotice({ type: 'success', message: 'Painel atualizado a partir de outra tela.' })
      } catch (requestError) {
        if (requestError.name !== 'AbortError') console.warn('Falha ao sincronizar as configurações do painel:', requestError)
      } finally {
        configSyncBusy.current = false
      }
    }
    const interval = window.setInterval(poll, refreshSeconds * 1000)
    return () => {
      active = false
      window.clearInterval(interval)
    }
  }, [authUser, autoRefresh, layoutLoaded, refreshSeconds])

  useEffect(() => { liveLayoutRef.current = layout }, [layout])
  useEffect(() => { liveConfigRef.current = config }, [config])

  useEffect(() => {
    if (saveNotice?.type !== 'success') return undefined
    const timeout = window.setTimeout(() => setSaveNotice(null), 3500)
    return () => window.clearTimeout(timeout)
  }, [saveNotice])

  useEffect(() => {
    const onHashChange = () => {
      const [nextPage, dashboardId] = window.location.hash.slice(2).split('/')
      if (!authUser) {
        // Anônimo navega livre entre dashboards e painéis; páginas
        // administrativas (configurações/usuários) exigem login.
        if (nextPage === 'settings' || nextPage === 'users') {
          markLoginIntent()
          window.location.hash = '#/login'
          return
        }
        if (dashboardId && config) {
          const selected = config.dashboards.find((item) => item.id === dashboardId)
          if (!selected) {
            // Painel privado (ou inexistente): anônimo precisa de login.
            markLoginIntent()
            window.location.hash = '#/login'
            return
          }
          setLayout({ ...selected, widgets: resolveLayoutMapPositions(selected) })
          setConfig((current) => ({ ...current, activeDashboardId: selected.id }))
        }
        setPage(nextPage || 'overview')
        return
      }
      if (authUser.role === 'view') {
        if (nextPage === 'login' || nextPage === 'unauthorized') return
        if (nextPage !== 'dashboard' && nextPage !== 'dashboards') {
          window.location.hash = authUser.dashboardIds[0]
            ? `#/dashboard/${authUser.dashboardIds[0]}`
            : '#/dashboards'
          return
        }
      }
      setPage(nextPage || 'overview')
      if (dashboardId && config) {
        const selected = config.dashboards.find((item) => item.id === dashboardId)
        if (selected) {
          setLayout({ ...selected, widgets: resolveLayoutMapPositions(selected) })
          setConfig((current) => ({ ...current, activeDashboardId: selected.id }))
        } else if (authUser.role === 'view') {
          window.location.hash = authUser.dashboardIds[0]
            ? `#/dashboard/${authUser.dashboardIds[0]}`
            : '#/dashboards'
        }
      }
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [authUser, config])

  useEffect(() => {
    if (!authUser) {
      // Anônimo navega apenas entre dashboards e painéis públicos; as
      // páginas legadas de operação e o gerenciamento exigem login.
      // (Espera o config carregar: no mount inicial a página ainda é o
      // padrão 'overview' e o roteamento do config decide o destino.)
      if (page === 'settings' || page === 'users') {
        markLoginIntent()
        window.location.hash = '#/login'
        return
      }
      if (layoutLoaded && !['dashboard', 'dashboards', 'login', 'unauthorized'].includes(page)) {
        window.location.hash = '#/dashboards'
      }
      return
    }
    if (authUser.role === 'view' && !authUser.dashboardIds.length) {
      if (page !== 'dashboards') window.location.hash = '#/dashboards'
      return
    }
    if (page === 'login' || page === 'unauthorized') {
      window.location.hash = authUser.role === 'view'
        ? (authUser.dashboardIds[0] ? `#/dashboard/${authUser.dashboardIds[0]}` : '#/dashboards')
        : '#/overview'
      return
    }
    if (authUser.role === 'view' && !['dashboard', 'dashboards'].includes(page)) {
      window.location.hash = authUser.dashboardIds[0] ? `#/dashboard/${authUser.dashboardIds[0]}` : '#/dashboards'
      return
    }
    if (page === 'users' && !isAdministrator) window.location.hash = '#/overview'
    if (page === 'settings' && !isAdministrator) window.location.hash = '#/overview'
  }, [authUser, isAdministrator, page, layoutLoaded])

  // URL salva em rota de autenticação (a TV pode abrir direto em #/login):
  // sem intenção explícita de entrar, o visitante anônimo vai ao painel —
  // a TV nunca fica pedindo login sozinha.
  useEffect(() => {
    if (authUser) return
    const route = window.location.hash.split('?')[0]
    if (route !== '#/login' && route !== '#/unauthorized') return
    if (hasLoginIntent()) return
    if (config?.activeDashboardId) window.location.hash = `#/dashboard/${config.activeDashboardId}`
  }, [authUser, config])

  useEffect(() => {
    if (!authUser) return undefined
    const interval = window.setInterval(async () => {
      try {
        const response = await fetch('/api/auth/me')
        if (response.status === 401) {
          // Sessão expirou: a tela continua navegando de forma anônima
          // (leitura é pública). Só páginas administrativas exigem login.
          setAuthUser(null)
        }
      } catch (requestError) {
        console.error('Falha ao validar a sessão:', requestError)
      }
    }, 60_000)
    return () => window.clearInterval(interval)
  }, [authUser])

  useEffect(() => {
    if (!kioskMode || kioskPaused || !config?.preferences.kiosk.rotationEnabled) return undefined
    const rotationIds = (config.preferences.kiosk.dashboardIds.length
      ? config.preferences.kiosk.dashboardIds
      : config.dashboards.map((item) => item.id)
    ).filter((id) => config.dashboards.some((item) => item.id === id))
    if (rotationIds.length < 2) return undefined
    const interval = window.setInterval(() => {
      const currentIndex = rotationIds.indexOf(layout.id)
      const nextId = rotationIds[(currentIndex + 1 + rotationIds.length) % rotationIds.length]
      window.location.hash = `#/dashboard/${nextId}`
    }, config.preferences.kiosk.secondsPerDashboard * 1000)
    return () => window.clearInterval(interval)
  }, [config, kioskMode, kioskPaused, layout.id])

  useEffect(() => {
    const handleFullscreen = () => {
      if (!document.fullscreenElement) setKioskMode(false)
    }
    document.addEventListener('fullscreenchange', handleFullscreen)
    return () => document.removeEventListener('fullscreenchange', handleFullscreen)
  }, [])

  useEffect(() => {
    const moveCameraWindow = (event) => {
      if (!cameraDragOffset.current) return
      const bounds = floatingCameraRef.current?.getBoundingClientRect()
      const width = bounds?.width || Math.min(640, window.innerWidth - 24)
      const height = bounds?.height || Math.min(460, window.innerHeight - 24)
      setFloatingCameraPosition({
        x: Math.max(12, Math.min(window.innerWidth - width - 12, event.clientX - cameraDragOffset.current.x)),
        y: Math.max(12, Math.min(window.innerHeight - height - 12, event.clientY - cameraDragOffset.current.y)),
      })
    }
    const stopCameraWindowDrag = () => { cameraDragOffset.current = null }
    window.addEventListener('pointermove', moveCameraWindow)
    window.addEventListener('pointerup', stopCameraWindowDrag)
    window.addEventListener('pointercancel', stopCameraWindowDrag)
    return () => {
      window.removeEventListener('pointermove', moveCameraWindow)
      window.removeEventListener('pointerup', stopCameraWindowDrag)
      window.removeEventListener('pointercancel', stopCameraWindowDrag)
    }
  }, [])

  useEffect(() => {
    const updateNow = () => setClockNow(Date.now())
    const initial = window.setTimeout(updateNow, 0)
    const interval = window.setInterval(updateNow, 10_000)
    return () => {
      window.clearTimeout(initial)
      window.clearInterval(interval)
    }
  }, [])

  useEffect(() => {
    document.documentElement.dataset.theme = config?.preferences.theme || 'dark'
  }, [config?.preferences.theme])

  const icmpHosts = useMemo(
    () => orderVisible(dashboard.icmp, activeLayout.orderIcmp, activeLayout.hiddenIcmp)
      .filter((host) => host.host_name.toLowerCase().includes(search.toLowerCase())),
    [dashboard.icmp, activeLayout, search],
  )
  const servers = useMemo(
    () => orderVisible(dashboard.servers, activeLayout.orderServers, activeLayout.hiddenServers)
      .filter((server) => server.host_name.toLowerCase().includes(search.toLowerCase())),
    [dashboard.servers, activeLayout, search],
  )
  const cardsForSection = (section) => {
    const isIcmp = section.kind === 'icmp'
    const items = isIcmp ? icmpHosts : servers
    const order = isIcmp ? activeLayout.orderIcmp : activeLayout.orderServers
    const hidden = isIcmp ? activeLayout.hiddenIcmp : activeLayout.hiddenServers
    const defaultSection = isIcmp ? 'network' : 'servers'
    const assigned = items.filter((item) => (
      page === 'connectivity'
        ? activeLayout.assignments[item.host_name] === section.id
        : (activeLayout.assignments[item.host_name] || item.default_section_id || defaultSection) === section.id
    ))
    return orderVisible(assigned, order, hidden)
  }

  const availableForSection = (section) => {
    const isIcmp = section.kind === 'icmp'
    const items = isIcmp ? dashboard.icmp : dashboard.servers
    if (page === 'connectivity' || page === 'servers') {
      const assignedHosts = new Set(Object.keys(activeLayout.assignments))
      return items.filter((item) => !assignedHosts.has(item.host_name))
    }
    const hidden = isIcmp ? activeLayout.hiddenIcmp : activeLayout.hiddenServers
    const defaultSection = isIcmp ? 'network' : 'servers'
    const alreadyInSection = new Set(items
      .filter((item) => !hidden.includes(item.host_name)
        && (activeLayout.assignments[item.host_name] || item.default_section_id || defaultSection) === section.id)
      .map((item) => item.host_name))
    return items.filter((item) => !alreadyInSection.has(item.host_name))
  }

  const handleRemoveCard = (kind, hostName) => {
    if (page === 'connectivity') {
      updateActiveLayout((current) => {
        const assignments = { ...current.assignments }
        delete assignments[hostName]
        return { ...current, assignments }
      })
      return
    }
    if (page === 'servers') {
      updateActiveLayout((current) => {
        const assignments = { ...current.assignments }
        if (assignments[hostName]) {
          delete assignments[hostName]
          return { ...current, assignments }
        }
        return { ...current, hiddenServers: [...new Set([...current.hiddenServers, hostName])] }
      })
      return
    }
    const hiddenKey = kind === 'icmp' ? 'hiddenIcmp' : 'hiddenServers'
    updateActiveLayout((current) => ({
      ...current,
      [hiddenKey]: [...new Set([...current[hiddenKey], hostName])],
    }))
  }

  const handleAddCard = (section, hostName) => {
    if (page === 'connectivity' || page === 'servers') {
      updateActiveLayout((current) => ({
        ...current,
        ...(page === 'servers' ? { hiddenServers: current.hiddenServers.filter((name) => name !== hostName) } : {}),
        assignments: { ...current.assignments, [hostName]: section.id },
      }))
      return
    }
    const hiddenKey = section.kind === 'icmp' ? 'hiddenIcmp' : 'hiddenServers'
    updateActiveLayout((current) => ({
      ...current,
      [hiddenKey]: current[hiddenKey].filter((name) => name !== hostName),
      assignments: { ...current.assignments, [hostName]: section.id },
    }))
  }

  const handleDragStart = (event, section, hostName) => {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', `${section.kind}:${section.id}:${hostName}`)
  }

  const handleDrop = (event, targetSection, targetName) => {
    event.preventDefault()
    const [sourceKind, sourceSectionId, sourceName] = event.dataTransfer.getData('text/plain').split(':')
    if (sourceKind !== targetSection.kind || !sourceName) return
    const orderKey = sourceKind === 'icmp' ? 'orderIcmp' : 'orderServers'
    const targetNames = cardsForSection(targetSection).map((item) => item.host_name)
    const fromIndex = targetNames.indexOf(sourceName)
    const toIndex = targetName ? targetNames.indexOf(targetName) : targetNames.length
    if (sourceSectionId === targetSection.id && (fromIndex < 0 || toIndex < 0 || sourceName === targetName)) return
    if (sourceSectionId !== targetSection.id && toIndex < 0 && targetName) return
    if (fromIndex >= 0) targetNames.splice(fromIndex, 1)
    const insertAt = targetName ? Math.max(0, targetNames.indexOf(targetName)) : targetNames.length
    targetNames.splice(insertAt, 0, sourceName)

    updateActiveLayout((current) => ({
      ...current,
      [orderKey]: [...targetNames, ...current[orderKey].filter((name) => !targetNames.includes(name))],
      assignments: { ...current.assignments, [sourceName]: targetSection.id },
    }))
  }

  const handleSaveSection = (dialog) => {
    if (dialog.mode === 'create') {
      updateActiveLayout((current) => ({
        ...current,
        sections: [...current.sections, { id: createId(), title: dialog.title, kind: dialog.kind }],
      }))
    } else {
      updateActiveLayout((current) => ({
        ...current,
        sections: current.sections.map((section) => section.id === dialog.id
          ? { ...section, title: dialog.title }
          : section),
      }))
    }
    setSectionDialog(null)
  }

  const handleDeleteSection = (section) => {
    setConfirmation({
      title: 'Excluir seção?',
      message: section.kind === 'topology'
        ? `A seção "${section.title}" e os equipamentos e enlaces do mapa associados serão removidos. Esta ação não pode ser desfeita.`
        : `A seção "${section.title}" será removida. Os cards ou indicadores associados serão realocados para outra seção do mesmo tipo, se houver.`,
      onConfirm: () => {
        const fallback = activeLayout.sections.find((candidate) => candidate.kind === section.kind && candidate.id !== section.id)
        setConfigError('')
        updateActiveLayout((current) => {
          const assignments = { ...current.assignments }
          for (const [hostName, sectionId] of Object.entries(assignments)) {
            if (sectionId !== section.id) continue
            if (fallback) assignments[hostName] = fallback.id
            else delete assignments[hostName]
          }
          return {
            ...current,
            sections: current.sections.filter((candidate) => candidate.id !== section.id),
            assignments,
            widgets: current.widgets.map((widget) => {
              if (widget.sectionId !== section.id) return widget
              if (section.kind === 'topology' && !fallback) return null
              if (fallback) return { ...widget, sectionId: fallback.id }
              return Object.fromEntries(Object.entries(widget).filter(([key]) => key !== 'sectionId'))
            }).filter(Boolean),
            ...(section.kind === 'topology' && !fallback
              ? { connections: (current.connections || []).filter((connection) => {
                const widgetIds = new Set(current.widgets
                  .filter((widget) => widget.sectionId === section.id)
                  .map((widget) => widget.id))
                return !widgetIds.has(connection.source) && !widgetIds.has(connection.target)
              }) }
              : {}),
          }
        })
      },
    })
  }

  const createDashboard = ({ title, type, visibility }) => {
    const next = {
      ...EMPTY_LAYOUT,
      id: `dashboard-${createId()}`,
      title,
      type,
      favorite: false,
      visibility: visibility === 'public' ? 'public' : 'private',
      ownerId: authUser?.id || null,
      sections: [],
      hiddenIcmp: [],
      hiddenServers: [],
      orderIcmp: [],
      orderServers: [],
      assignments: {},
      widgets: [],
    }
    setConfig((current) => ({
      ...current,
      dashboards: [...current.dashboards, next],
      activeDashboardId: next.id,
    }))
    setLayout(next)
    setDashboardCreateOpen(false)
    window.location.hash = `#/dashboard/${next.id}`
  }

  const duplicateDashboard = (source) => {
    const widgetIds = new Map(source.widgets.map((widget) => [widget.id, createId()]))
    const copy = {
      ...source,
      id: `dashboard-${createId()}`,
      title: `${source.title} (cópia)`,
      favorite: false,
      sections: source.sections.map((section) => ({ ...section })),
      assignments: { ...source.assignments },
      widgets: source.widgets.map((widget) => ({ ...widget, id: widgetIds.get(widget.id) })),
      connections: (source.connections || []).map((connection) => ({
        ...connection,
        id: createId(),
        source: widgetIds.get(connection.source),
        target: widgetIds.get(connection.target),
      })),
    }
    setConfig((current) => ({ ...current, dashboards: [...current.dashboards, copy] }))
  }

  const renameDashboard = (target) => {
    const title = window.prompt('Novo nome do painel', target.title)?.trim()
    if (!title) return
    const renamed = { ...target, title: title.slice(0, 100) }
    setConfig((current) => ({
      ...current,
      dashboards: current.dashboards.map((item) => item.id === target.id ? renamed : item),
    }))
    if (layout.id === target.id) setLayout(renamed)
  }

  const toggleDashboardVisibility = (target) => {
    const nextVisibility = target.visibility === 'private' ? 'public' : 'private'
    setConfig((current) => ({
      ...current,
      dashboards: current.dashboards.map((item) => item.id === target.id ? { ...item, visibility: nextVisibility } : item),
    }))
    if (layout?.id === target.id) setLayout((current) => ({ ...current, visibility: nextVisibility }))
  }

  const deleteDashboard = (target) => {
    // O administrador vê a lista completa, então guarda o mínimo de painéis.
    // As demais contas veem apenas os painéis visíveis; o servidor valida o
    // mínimo real sobre a configuração completa.
    if (isAdministrator && config.dashboards.length <= 1) {
      setConfigError('Mantenha pelo menos um painel.')
      return
    }
    setConfirmation({
      title: 'Excluir painel?',
      message: `O painel "${target.title}" e suas configurações serão removidos. Esta ação não pode ser desfeita.`,
      onConfirm: () => {
        const remaining = config.dashboards.filter((item) => item.id !== target.id)
        const next = remaining[0]
        setConfig((current) => ({
          ...current,
          dashboards: remaining,
          activeDashboardId: target.id === layout.id ? next.id : current.activeDashboardId,
          defaultDashboardId: target.id === current.defaultDashboardId ? next.id : current.defaultDashboardId,
          preferences: {
            ...current.preferences,
            kiosk: { ...current.preferences.kiosk, dashboardIds: current.preferences.kiosk.dashboardIds.filter((id) => id !== target.id) },
          },
        }))
        if (target.id === layout.id) {
          setLayout(next)
          window.location.hash = `#/dashboard/${next.id}`
        }
      },
    })
  }

  const copyMap = () => {
    setMapClipboard({
      title: layout.title,
      widgets: resolveMapPositions(layout.widgets),
      connections: layout.connections || [],
    })
    setSaveNotice({ type: 'success', message: `Mapa "${layout.title}" copiado.` })
  }

  const pasteMap = () => {
    if (!mapClipboard?.widgets.length) return
    setLayout((current) => {
      const destinationBottom = Math.max(0, ...resolveMapPositions(current.widgets).map((item) => item.mapY + item.height)) + 24
      const sourceTop = Math.min(...mapClipboard.widgets.map((item) => item.mapY))
      const verticalOffset = destinationBottom - sourceTop
      const widgets = mapClipboard.widgets.map((widget) => {
        return { ...widget, id: createId(), mapY: widget.mapY + verticalOffset }
      })
      const widgetIds = new Map(mapClipboard.widgets.map((widget, index) => [widget.id, widgets[index].id]))
      const connections = mapClipboard.connections.map((connection) => ({
        ...connection,
        id: createId(),
        source: widgetIds.get(connection.source),
        target: widgetIds.get(connection.target),
      }))
      return {
        ...current,
        widgets: [...current.widgets, ...widgets],
        connections: [...(current.connections || []), ...connections],
      }
    })
    setSaveNotice({ type: 'success', message: `Mapa "${mapClipboard.title}" adicionado ao painel.` })
  }

  const toggleFavorite = (target) => {
    const updated = { ...target, favorite: !target.favorite }
    setConfig((current) => ({
      ...current,
      dashboards: current.dashboards.map((item) => item.id === target.id ? updated : item),
    }))
    if (layout.id === target.id) setLayout(updated)
  }

  const setDefaultDashboard = (target) => {
    setConfig((current) => ({ ...current, defaultDashboardId: target.id }))
  }

  const saveWidget = (widget) => {
    setLayout((current) => {
      const widgets = current.widgets.some((item) => item.id === widget.id)
        ? current.widgets.map((item) => item.id === widget.id ? widget : item)
        : [...current.widgets, widget]
      const next = { ...current, widgets }
      return { ...next, widgets: resolveLayoutMapPositions(next) }
    })
    setWidgetDialog(null)
  }

  const configureWidget = (widget) => {
    setWidgetDialog(widget)
  }

  const moveWidget = (id, offset) => {
    setLayout((current) => {
      const target = current.widgets.find((item) => item.id === id)
      if (!target) return current
      const group = current.widgets.filter((item) => item.sectionId === target.sectionId)
      const index = group.findIndex((item) => item.id === id)
      const destination = index + offset
      if (destination < 0 || destination >= group.length) return current
      const [moved] = group.splice(index, 1)
      group.splice(destination, 0, moved)
      let groupIndex = 0
      return {
        ...current,
        widgets: current.widgets.map((item) => item.sectionId === target.sectionId ? group[groupIndex++] : item),
      }
    })
  }

  const resizeWidget = (id, offset) => {
    setLayout((current) => ({
      ...current,
      widgets: current.widgets.map((widget) => widget.id === id
        ? current.type === 'topology' && widget.type === 'availability'
          ? { ...widget, mapSizePx: Math.max(56, Math.min(480, (widget.mapSizePx || 80) + offset * 16)) }
          : current.type === 'topology'
            ? { ...widget, mapCols: Math.max(2, Math.min(24, (widget.mapCols || 4) + offset)), mapRows: Math.max(4, Math.min(24, (widget.mapRows || 4) + offset)) }
            : { ...widget, width: Math.max(1, Math.min(4, (widget.width || 1) + offset)) }
        : widget),
    }))
  }

  const resizeGridItemByDrag = (event, onResize) => {
    event.preventDefault()
    event.stopPropagation()
    const grid = event.currentTarget.closest('.icmp-grid, .server-grid, .section-ups-grid, .custom-widget-grid:not(.topology-map)')
    if (!grid) return
    const style = window.getComputedStyle(grid)
    const columns = style.gridTemplateColumns.split(' ').filter(Boolean)
    const columnWidth = columns.length ? Number.parseFloat(columns[0]) + Number.parseFloat(style.columnGap || 0) : 280
    const rowHeight = Number.parseFloat(style.gridAutoRows) || 150
    const maxWidth = Math.min(columns.length || 4, 4)
    const startX = event.clientX
    const startY = event.clientY
    const update = (moveEvent) => {
      onResize(
        Math.round((moveEvent.clientX - startX) / columnWidth),
        Math.round((moveEvent.clientY - startY) / rowHeight),
        maxWidth,
      )
    }
    const stop = () => {
      window.removeEventListener('pointermove', update)
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
    }
    window.addEventListener('pointermove', update)
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
  }

  const resizeWidgetByDrag = (event, widget) => {
    const startWidth = widget.width || 1
    const startHeight = widget.height || (widget.type === 'timeseries' ? 2 : 1)
    let currentWidth = startWidth
    let currentHeight = startHeight
    resizeGridItemByDrag(event, (widthDelta, heightDelta, maxWidth) => {
      const minHeight = widget.type === 'timeseries' ? 2 : 1
      const width = Math.max(1, Math.min(maxWidth, startWidth + widthDelta))
      const height = Math.max(minHeight, Math.min(8, startHeight + heightDelta))
      if (width === currentWidth && height === currentHeight) return
      currentWidth = width
      currentHeight = height
      setLayout((current) => ({
        ...current,
        widgets: current.widgets.map((item) => item.id === widget.id
          ? { ...item, width, height }
          : item),
      }))
    })
  }

  const resizeHostCardByDrag = (event, kind, hostName) => {
    const sizeKey = `${kind}:${hostName}`
    const size = activeLayout.cardSizes[sizeKey] || { width: 1, height: kind === 'servers' ? 3 : 1 }
    let currentWidth = size.width
    let currentHeight = size.height
    resizeGridItemByDrag(event, (widthDelta, heightDelta, maxWidth) => {
      const width = Math.max(1, Math.min(maxWidth, size.width + widthDelta))
      const height = Math.max(1, Math.min(8, size.height + heightDelta))
      if (width === currentWidth && height === currentHeight) return
      currentWidth = width
      currentHeight = height
      updateActiveLayout((current) => ({
        ...current,
        cardSizes: {
          ...current.cardSizes,
          [sizeKey]: { width, height },
        },
      }))
    })
  }

  const resizeMapWidgetByDrag = (event, widget) => {
    event.preventDefault()
    event.stopPropagation()
    const startX = event.clientX
    const startY = event.clientY
    const startCols = widget.mapCols || 4
    const startRows = widget.mapRows || 4
    const updateSize = (moveEvent) => {
      const mapCols = Math.max(2, Math.min(24, startCols + Math.round((moveEvent.clientX - startX) / 80)))
      const mapRows = Math.max(4, Math.min(24, startRows + Math.round((moveEvent.clientY - startY) / 80)))
      setLayout((current) => ({
        ...current,
        widgets: current.widgets.map((item) => item.id === widget.id ? { ...item, mapCols, mapRows } : item),
      }))
    }
    const stopResize = () => {
      window.removeEventListener('pointermove', updateSize)
      window.removeEventListener('pointerup', stopResize)
      window.removeEventListener('pointercancel', stopResize)
    }
    window.addEventListener('pointermove', updateSize)
    window.addEventListener('pointerup', stopResize)
    window.addEventListener('pointercancel', stopResize)
  }

  const acknowledgeAlert = async (alert) => {
    try {
      const response = await fetch(`/api/alerts/${encodeURIComponent(alert.id)}/acknowledge`, { method: 'POST' })
      const payload = await parseApiResponse(response)
      if (!response.ok) throw new Error(payload.error || 'Não foi possível reconhecer o alerta.')
      setDashboard((current) => ({
        ...current,
        alerts: current.alerts.map((item) => item.id === alert.id ? payload.alert : item),
      }))
      setSaveNotice({ type: 'success', message: `Alerta de ${alert.hostName} reconhecido${authUser ? ` por ${authUser.username}` : ''}.` })
    } catch (requestError) {
      console.error('Falha ao reconhecer o alerta:', requestError)
      setConfigError(normalizeApiError(requestError, 'Não foi possível conectar ao serviço de alertas.'))
      setSaveNotice({
        type: 'error',
        message: normalizeApiError(
          requestError,
          'Não foi possível reconhecer o alerta. Verifique a sessão e tente novamente.',
        ),
      })
    }
  }

  const updatePreference = (key, value) => {
    setConfig((current) => ({
      ...current,
      preferences: { ...current.preferences, [key]: value },
    }))
  }

  const updateAlertRule = (key, value) => {
    const number = Number(value)
    if (!Number.isFinite(number) || number < 0) return
    setConfig((current) => ({
      ...current,
      alertRules: { ...current.alertRules, [key]: number },
    }))
  }

  const onlineCount = dashboard.icmp.filter((host) => (
    host.status_text === 'ONLINE' && !(Number(host.icmp_loss) > 0)
  )).length
    + dashboard.servers.filter((server) => server.status_text === 'ONLINE').length
  const activeAlerts = dashboard.alerts.filter((item) => item.status !== 'resolved')
  const seenAlertIdSet = new Set([...seenAlertIds, ...readSeenAlertIds(authUser?.id ?? 'anonimo')])
  const unreadAlertCount = activeAlerts.filter((alert) => !seenAlertIdSet.has(alert.id)).length
  const sortedActiveAlerts = [...activeAlerts].sort((first, second) => (
    (first.severity === 'critical' ? 0 : 1) - (second.severity === 'critical' ? 0 : 1)
    || new Date(second.startedAt) - new Date(first.startedAt)
  ))
  const alertsByHost = new Map()
  for (const alert of activeAlerts) {
    const hostAlerts = alertsByHost.get(alert.hostName) || []
    hostAlerts.push(alert)
    alertsByHost.set(alert.hostName, hostAlerts)
  }

  function openCameraWidget(widget) {
    const width = Math.min(640, window.innerWidth - 24)
    setFloatingCamera(widget)
    setFloatingCameraWidth(width)
    setFloatingCameraPosition({
      x: Math.max(12, window.innerWidth - width - 24),
      y: 82,
    })
  }

  function resizeFloatingCamera(direction) {
    const minWidth = Math.min(360, window.innerWidth - 24)
    const maxWidth = Math.min(1200, window.innerWidth - 24)
    const nextWidth = Math.max(minWidth, Math.min(maxWidth, floatingCameraWidth + direction * 160))
    const nextHeight = Math.min(window.innerHeight - 24, nextWidth * 9 / 16 + 76)
    setFloatingCameraWidth(nextWidth)
    setFloatingCameraPosition((position) => ({
      x: Math.max(12, Math.min(window.innerWidth - nextWidth - 12, position.x)),
      y: Math.max(12, Math.min(window.innerHeight - nextHeight - 12, position.y)),
    }))
  }

  function startCameraWindowDrag(event) {
    if (event.button !== 0 || event.target.closest('button, input')) return
    const bounds = floatingCameraRef.current?.getBoundingClientRect()
    if (!bounds) return
    cameraDragOffset.current = { x: event.clientX - bounds.left, y: event.clientY - bounds.top }
    event.preventDefault()
  }

  function toggleAlertCenter() {
    const open = !alertCenterOpen
    if (open) {
      const storageKey = `nti-seen-alerts:${authUser?.id ?? 'anonimo'}`
      let storedIds = seenAlertIds
      try {
        const savedIds = JSON.parse(window.localStorage.getItem(storageKey) || '[]')
        if (Array.isArray(savedIds)) storedIds = savedIds.filter((id) => typeof id === 'string')
      } catch (storageError) {
        console.error('Não foi possível ler o estado dos alertas visualizados:', storageError)
      }
      const nextSeenIds = [...new Set([
        ...storedIds,
        ...activeAlerts.map((alert) => alert.id),
      ])]
      setSeenAlertIds(nextSeenIds)
      try {
        window.localStorage.setItem(storageKey, JSON.stringify(nextSeenIds))
      } catch (storageError) {
        console.error('Não foi possível salvar o estado dos alertas visualizados:', storageError)
      }
    }
    setAlertCenterOpen(open)
  }
  const filteredAlerts = dashboard.alerts.filter((alert) => {
    if (alertFilter !== 'all' && alert.status !== alertFilter) return false
    if (severityFilter !== 'all' && alert.severity !== severityFilter) return false
    if (search && !`${alert.hostName} ${alert.description}`.toLowerCase().includes(search.toLowerCase())) return false
    if (alertPeriod !== 'all') {
      const age = clockNow - new Date(alert.startedAt).getTime()
      if (age > Number(alertPeriod) * 86400000) return false
    }
    return true
  }).sort((a, b) => new Date(b.lastOccurrence) - new Date(a.lastOccurrence))
  const criticalAlerts = activeAlerts.filter((item) => item.severity === 'critical').length
  const warningAlerts = activeAlerts.filter((item) => item.severity === 'warning').length
  const unknownHosts = dashboard.icmp.filter((host) => host.status_text === 'SEM DADOS' || host.status_text === 'PING SEM DADOS').length
    + dashboard.servers.filter((server) => server.status_text !== 'ONLINE').length
  const offlineHosts = dashboard.icmp.filter((host) => host.status_text === 'OFFLINE').length
  const degradedLinks = dashboard.icmp.filter((host) => (
    ['ONLINE', 'ALERTA'].includes(host.status_text)
    && (host.status_text === 'ALERTA' || Number(host.icmp_loss) > 0)
  )).length
  const highCpuServers = dashboard.servers.filter((server) => Number(server.cpu_pct) >= (config?.alertRules.cpuPct || 90)).length
  const highMemoryServers = dashboard.servers.filter((server) => Number(server.ram_pct) >= (config?.alertRules.memoryPct || 90)).length
  const fullDisks = dashboard.servers.flatMap((server) => server.disks.map((disk) => ({ ...disk, host_name: server.host_name })))
    .filter((disk) => Number(disk.used_pct) >= (config?.alertRules.diskWarningPct || 80))
  const pageHeadings = {
    overview: ['Visão geral', 'Saúde operacional da infraestrutura e incidentes prioritários.'],
    dashboards: ['Painéis', 'Crie, organize e personalize painéis independentes.'],
    dashboard: [layout.title, layout.type === 'topology'
      ? 'Conecte equipamentos e indicadores com enlaces direcionais; mova, amplie e navegue pelo mapa.'
      : layout.type === 'network'
        ? 'Disponibilidade e tráfego de rede monitorados em tempo real.'
        : 'Painel personalizado com métricas reais do Zabbix.'],
    connectivity: ['Conectividade', 'Disponibilidade, latência e perda de pacotes dos links monitorados.'],
    servers: ['Servidores', 'Recursos de CPU, memória e armazenamento disponíveis no Zabbix.'],
    ups: ['Nobreaks', 'Energia, autonomia, bateria e falhas reportadas pelos triggers do Zabbix.'],
    alerts: ['Central de alertas', 'Incidentes ativos, reconhecidos e resolvidos com histórico.'],
    settings: ['Configurações', 'Atualização, apresentação e limites de detecção de anomalias.'],
    users: ['Usuários', 'Contas, grupos e acesso individual aos painéis.'],
  }
  const [headingTitle, headingDescription] = pageHeadings[page] || pageHeadings.overview
  const averageLatency = dashboard.icmp.length
    ? dashboard.icmp.reduce((sum, host) => sum + (Number(host.icmp_ms) || 0), 0) / dashboard.icmp.length
    : null
  const averageCpu = dashboard.servers.length
    ? dashboard.servers.reduce((sum, server) => sum + (Number(server.cpu_pct) || 0), 0) / dashboard.servers.length
    : null

  const updatedLabel = lastUpdated
    ? new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(lastUpdated)
    : 'aguardando dados'
  const dataIsStale = Boolean(error || (lastUpdated && clockNow - lastUpdated.getTime() > refreshSeconds * 2000))

  const removeWidget = (widget) => setConfirmation({
    title: 'Excluir indicador?',
    message: `O indicador "${widget.title}" será removido deste painel. Esta ação não pode ser desfeita.`,
    onConfirm: () => setLayout((current) => ({
      ...current,
      widgets: current.widgets.filter((item) => item.id !== widget.id),
      connections: (current.connections || []).filter((connection) => (
        connection.source !== widget.id && connection.target !== widget.id
      )),
    })),
  })

  // Posição explícita em coluna (estilo Grafana): só vale se o card couber na grade de 4 colunas
  const widgetGridPlacement = (widget) => {
    const width = widget.width || 1
    if (!widget.col || widget.col < 1 || widget.col > 4 || widget.col + width - 1 > 4) return null
    return { gridColumn: `${widget.col} / span ${width}` }
  }

  const renderDashboardWidget = (widget, index, isTopology = false) => {
    const isMapHost = isTopology && widget.type === 'availability'
    const isMapLabel = isTopology && widget.type === 'map-label'
    const mapSize = widget.mapSizePx || 80
    const mapCols = widget.mapCols || 4
    const mapRows = widget.mapRows || 4
    const widgetCount = layout.widgets.filter((item) => !item.sectionId).length
    return (
      <div
        className={`custom-widget-wrap ${isTopology
          ? `topology-widget-wrap ${isMapHost ? 'topology-host-wrap' : isMapLabel ? 'topology-label-wrap' : 'topology-chart-wrap'}`
          : `widget-width-${widget.width || 1}`}`}
        style={isTopology
          ? { '--map-size': `${mapSize}px`, width: '100%', height: '100%' }
          : { '--widget-height': widget.height || (widget.type === 'timeseries' ? 2 : 1), ...(widgetGridPlacement(widget) || {}) }}
        key={widget.id}
        draggable={!isTopology && canEditThisDashboard}
        onDragStart={!isTopology && canEditThisDashboard ? (event) => event.dataTransfer.setData('text/plain', widget.id) : undefined}
        onDragOver={!isTopology && canEditThisDashboard ? (event) => event.preventDefault() : undefined}
        onDrop={!isTopology && canEditThisDashboard ? (event) => {
          event.preventDefault()
          const draggedId = event.dataTransfer.getData('text/plain')
          const fromIndex = layout.widgets.findIndex((item) => item.id === draggedId)
          const toIndex = layout.widgets.findIndex((item) => item.id === widget.id)
          if (fromIndex >= 0 && toIndex >= 0 && fromIndex !== toIndex) {
            const reordered = [...layout.widgets]
            const [dragged] = reordered.splice(fromIndex, 1)
            reordered.splice(toIndex, 0, dragged)
            setLayout((current) => ({ ...current, widgets: reordered }))
          }
        } : undefined}
      >
        {isMapLabel
          ? <div className="topology-label-node"><Icon name="network" size={15} /><strong>{widget.title}</strong></div>
          : <MetricWidget widget={{ ...widget, dashboardType: isTopology ? 'topology' : layout.type }} data={widgetHistories} upsDevices={dashboard.ups} onOpenCamera={openCameraWidget} floatingCameraId={floatingCamera?.id} alerts={dashboard.alerts} onAcknowledge={acknowledgeAlert} canAcknowledge={authUser ? authUser.role !== 'view' : false} updatedAt={dashboard.updatedAt} />}
        {canEditThisDashboard && <div className={`widget-controls nodrag ${canManageWidgets ? '' : 'moderator-controls'}`} role="group" aria-label={`Controles de ${widget.title}`}>
          {canManageWidgets && <><button type="button" onClick={() => configureWidget(widget)} aria-label={`Configurar ${widget.title}`} title="Configurar"><Icon name="edit" size={13} /></button><span className="widget-control-divider" /></>}
          {!isTopology && <>
            <button type="button" onClick={() => moveWidget(widget.id, -1)} disabled={index === 0} aria-label={`Mover ${widget.title} para esquerda`} title="Mover para esquerda"><Icon name="chevron" size={14} className="chevron-left" /></button>
            <button type="button" onClick={() => moveWidget(widget.id, 1)} disabled={index === widgetCount - 1} aria-label={`Mover ${widget.title} para direita`} title="Mover para direita"><Icon name="chevron" size={14} /></button>
          </>}
          {canManageWidgets && <>
            <span className="widget-control-divider" />
            <button type="button" onClick={() => resizeWidget(widget.id, -1)} disabled={isTopology ? (isMapLabel ? true : isMapHost ? mapSize <= 56 : mapCols <= 2 && mapRows <= 4) : (widget.width || 1) <= 1} aria-label={`Reduzir tamanho de ${widget.title}`} title={isMapHost ? 'Diminuir bloco' : 'Diminuir tamanho'}>−</button>
            <button type="button" onClick={() => resizeWidget(widget.id, 1)} disabled={isTopology ? (isMapLabel ? true : isMapHost ? mapSize >= 480 : mapCols >= 24 && mapRows >= 24) : (widget.width || 1) >= 4} aria-label={`Aumentar tamanho de ${widget.title}`} title={isMapHost ? 'Aumentar bloco' : 'Aumentar tamanho'}>+</button>
            <button type="button" className="widget-remove-button" onClick={() => removeWidget(widget)} aria-label={`Remover ${widget.title}`} title="Remover"><Icon name="close" size={13} /></button>
          </>}
        </div>}
        {canManageWidgets && isTopology && !['availability', 'map-label'].includes(widget.type) && <button className="widget-resize-handle nodrag" type="button" onPointerDown={(event) => resizeMapWidgetByDrag(event, widget)} aria-label={`Arraste para redimensionar ${widget.title}`} title="Arraste para redimensionar"><Icon name="grip" size={14} /></button>}
        {canManageWidgets && !isTopology && <button className="widget-resize-handle nodrag" type="button" onPointerDown={(event) => resizeWidgetByDrag(event, widget)} aria-label={`Arraste para redimensionar ${widget.title}`} title="Arraste para redimensionar"><Icon name="grip" size={14} /></button>}
      </div>
    )
  }

  const renderTopologyCanvas = (sectionId = null) => {
    const mapWidgets = layout.widgets.filter((widget) => (
      sectionId ? widget.sectionId === sectionId : !widget.sectionId
    ))
    const positions = resolveMapPositions(mapWidgets)
    const widgetIds = new Set(mapWidgets.map((widget) => widget.id))
    const connections = (layout.connections || []).filter((connection) => (
      widgetIds.has(connection.source) && widgetIds.has(connection.target)
    ))
    const height = Math.max(360, ...positions.map((widget) => widget.mapY + widget.height + 24))

    return (
      <div className="topology-section-canvas">
        {editMode && canEditThisDashboard && <p className="topology-map-hint">Clique em um bloco para editar o equipamento. Arraste para posicionar; crie enlaces arrastando de uma alça azul a outro equipamento. Selecione um enlace para configurar o tráfego em Mbps.</p>}
        <Suspense fallback={<div className="topology-map-loading" role="status">Carregando mapa interativo...</div>}>
          <TopologyMap
            nodes={positions.map((widget, index) => ({
              id: widget.id,
              type: 'topologyWidget',
              position: { x: widget.mapX, y: widget.mapY },
              style: { width: widget.width, height: widget.height },
              data: {
                editable: canEditThisDashboard && editMode,
                isHost: widget.type === 'availability',
                availability: widget.type === 'availability'
                  ? getAvailabilityStatus(widgetHistories[`${widget.range || '1h'}:${(widget.itemIds || [widget.itemId])[0]}`]?.history?.points)
                  : null,
                widget,
                content: renderDashboardWidget(widget, index, true),
              },
            }))}
            connections={connections}
            connectionTraffic={connectionTraffic}
            editable={canEditThisDashboard && editMode}
            height={`${height}px`}
            kioskMode={kioskMode}
            kioskMapHeight={kioskMapHeight}
            onNodeMove={(id, position) => setLayout((current) => ({
              ...current,
              widgets: current.widgets.map((widget) => widget.id === id
                ? { ...widget, mapX: Math.max(0, Math.round(position.x)), mapY: Math.max(0, Math.round(position.y)) }
                : widget),
            }))}
            onConfigureNode={configureWidget}
            onConnectionsChange={(nextConnections) => setLayout((current) => ({
              ...current,
              connections: [
                ...(current.connections || []).filter((connection) => (
                  !connections.some((existing) => existing.id === connection.id)
                )),
                ...nextConnections,
              ],
            }))}
            onConfigureConnection={setConnectionDialog}
          />
        </Suspense>
        {!mapWidgets.length && <div className="topology-section-empty">
          <span className="blank-dashboard-icon"><Icon name="network" size={23} /></span>
          <div><strong>Mapa pronto para configurar</strong><span>Adicione equipamentos para desenhar a topologia desta seção.</span></div>
        </div>}
      </div>
    )
  }

  if (authLoading) {
    return <main className="login-screen"><div className="loading-banner"><span className="loading-spinner" /><div><strong>Carregando NTIBIX</strong><span>Preparando o painel de monitoramento…</span></div></div></main>
  }
  if (!authUser) {
    const route = window.location.hash.split('?')[0]
    if (route === '#/login' || route === '#/unauthorized') {
      if (hasLoginIntent()) {
        return <LoginScreen onLogin={handleLogin} loading={loginLoading} error={authError} />
      }
      // Sem login basta seguir anônimo: o painel abre em modo visualização;
      // alterações e configurações continua exigindo conta autenticada.
      // Uma URL salva em rota de autenticação (TV) não prende o visitante
      // na tela de login — o redirecionamento leva ao painel em seguida.
      if (!configError) {
        return <main className="login-screen"><div className="loading-banner"><span className="loading-spinner" /><div><strong>Carregando NTIBIX</strong><span>Abrindo o painel de monitoramento…</span></div></div></main>
      }
    }
  }
  if (!config || (authUser && configOwnerId !== authUser.id)) {
    return (
      <main className="login-screen">
        {configLoading || (authUser && configOwnerId !== authUser.id)
          ? <div className="loading-banner" role="status" aria-live="polite"><span className="loading-spinner" /><div><strong>Carregando configurações</strong><span>Buscando os painéis e preferências salvos...</span></div></div>
          : <div className="error-banner config-error" role="alert"><Icon name="alert" size={18} /><div><strong>Não foi possível carregar os painéis</strong><span>{configError || 'Tente novamente em alguns instantes.'}</span><button className="config-retry-button" type="button" onClick={() => { setConfigError(''); setConfigLoading(true); setConfigReload((revision) => revision + 1) }}><Icon name="refresh" size={14} />Tentar novamente</button></div></div>}
      </main>
    )
  }

  return (
    <div
      className={`app-shell ${kioskMode ? 'kiosk-mode' : ''} ${sidebarHidden ? 'sidebar-hidden' : ''}`}
      style={kioskMode ? (kioskZoom != null ? { zoom: String(kioskZoom / 100) } : undefined) : (pageZoom != null ? { zoom: String(pageZoom / 100) } : undefined)}
    >
      <div className="ambient ambient-one" />
      <div className="ambient ambient-two" />
      <aside className="sidebar">
        <a className="brand" href="#/overview" aria-label="NTIBIX - início">
          <span className="brand-symbol"><Icon name="activity" size={21} /></span>
          <span className="brand-name">NTIBIX<small>MONITORAMENTO E OBSERVABILIDADE</small></span>
        </a>

        <div className="nav-label">MONITORAMENTO</div>
        <nav className="main-nav" aria-label="Navegação principal">
          {authUser && authUser.role !== 'view' && <a className={`nav-link ${page === 'overview' ? 'active' : ''}`} href="#/overview"><Icon name="dashboard" /><span>Visão geral</span><span className="nav-active-mark" /></a>}
          <a className={`nav-link ${page === 'dashboards' || page === 'dashboard' ? 'active' : ''}`} href="#/dashboards"><Icon name="dashboard" /><span>Painéis</span><span className="nav-count">{config?.dashboards.length ?? '—'}</span></a>
          {authUser && authUser.role !== 'view' && <>
            <a className={`nav-link ${page === 'connectivity' ? 'active' : ''}`} href="#/connectivity"><Icon name="network" /><span>Conectividade</span><span className="nav-count">{dashboard.icmp.length || '—'}</span></a>
            <a className={`nav-link ${page === 'servers' ? 'active' : ''}`} href="#/servers"><Icon name="server" /><span>Servidores</span><span className="nav-count">{dashboard.servers.length || '—'}</span></a>
            <a className={`nav-link ${page === 'ups' ? 'active' : ''}`} href="#/ups"><Icon name="battery" /><span>Nobreaks</span><span className="nav-count">{dashboard.ups.length || '—'}</span></a>
            <a className={`nav-link ${page === 'alerts' ? 'active' : ''}`} href="#/alerts"><Icon name="alert" /><span>Alertas</span><span className="nav-count">{dashboard.alerts.filter((item) => item.status !== 'resolved').length || '0'}</span></a>
          </>}
        </nav>
        {isAdministrator && <>
          <div className="nav-label nav-label-secondary">PREFERÊNCIAS</div>
          <nav className="main-nav" aria-label="Preferências">
            <a className={`nav-link ${page === 'settings' ? 'active' : ''}`} href="#/settings"><Icon name="edit" /><span>Configurações</span></a>
            <a className={`nav-link ${page === 'users' ? 'active' : ''}`} href="#/users"><Icon name="shield" /><span>Usuários e acesso</span></a>
          </nav>
        </>}

        <div className="sidebar-bottom">
          <div className="sidebar-status">
            <span className={`connection-dot ${error ? 'disconnected' : dashboard.icmp.length || dashboard.servers.length || dashboard.ups.length ? '' : 'waiting'}`} />
            <div><strong>{error ? 'API indisponível' : dashboard.icmp.length || dashboard.servers.length || dashboard.ups.length ? 'Monitoramento ativo' : 'Aguardando conexão'}</strong><span>Origem: Zabbix SQL</span></div>
          </div>
          <div className="sidebar-version"><Icon name="shield" size={14} /> Acesso seguro · NTI</div>
        </div>
      </aside>

      <main className="main-content" id="overview">
        <header className="topbar">
          <div className="topbar-leading">
            <button className="icon-button sidebar-toggle" type="button" aria-label={sidebarHidden ? 'Mostrar menu lateral' : 'Ocultar menu lateral'} aria-expanded={!sidebarHidden} onClick={() => setSidebarHidden((hidden) => !hidden)} title={sidebarHidden ? 'Mostrar menu lateral' : 'Ocultar menu lateral'}><Icon name="panel" size={17} /></button>
            <div className="breadcrumb"><span>NTI</span><Icon name="chevron" size={14} /><strong>{headingTitle}</strong></div>
          </div>
          <div className="topbar-actions">
            <label className="search-box">
              <Icon name="search" size={17} />
              <input aria-label="Buscar equipamento" placeholder="Buscar equipamento..." value={search} onChange={(event) => setSearch(event.target.value)} />
              <kbd>/</kbd>
            </label>
            <div className={`update-info ${dataIsStale ? 'is-stale' : ''}`}><span className={`pulse-dot ${error ? 'is-error' : ''}`} /><span>{dataIsStale ? 'Dados desatualizados' : 'Atualizado'} <strong>{updatedLabel}</strong></span></div>
            <button className="icon-button" type="button" aria-label="Atualizar agora" onClick={() => loadDashboard()}><Icon name="refresh" size={17} /></button>
            <div className="global-alerts">
              <button
                className={`icon-button alert-center-button ${unreadAlertCount ? 'has-alerts' : ''}`}
                type="button"
                aria-label={`${unreadAlertCount} alertas não visualizados`}
                aria-expanded={alertCenterOpen}
                aria-controls="global-alert-popover"
                title="Alertas ativos"
                onClick={toggleAlertCenter}
              >
                <Icon name="bell" size={17} />
                {unreadAlertCount > 0 && <span className="alert-center-count">{unreadAlertCount > 99 ? '99+' : unreadAlertCount}</span>}
              </button>
            </div>
            {kioskMode && <button className="icon-button" type="button" onClick={() => setKioskPaused((value) => !value)} aria-label={kioskPaused ? 'Retomar rotação' : 'Pausar rotação'}>{kioskPaused ? '▶' : 'Ⅱ'}</button>}
            {kioskMode && <div className="kiosk-zoom-control" role="group" aria-label="Tamanho da tela de apresentação">
              <span>TAMANHO {kioskZoomEffective}%</span>
              <button type="button" aria-label="Diminuir tamanho" title="Diminuir tamanho" onClick={() => changeKioskZoom(-KIOSK_ZOOM_STEP)} disabled={kioskZoomEffective <= KIOSK_ZOOM_MIN}>−</button>
              <button type="button" aria-label="Aumentar tamanho" title="Aumentar tamanho" onClick={() => changeKioskZoom(KIOSK_ZOOM_STEP)} disabled={kioskZoomEffective >= KIOSK_ZOOM_MAX}>+</button>
            </div>}
            {!kioskMode && <div className="kiosk-zoom-control" role="group" aria-label="Tamanho da página">
              <span>TAMANHO {pageZoomEffective}%</span>
              <button type="button" aria-label="Diminuir tamanho" title="Diminuir tamanho" onClick={() => changePageZoom(-PAGE_ZOOM_STEP)} disabled={pageZoomEffective <= PAGE_ZOOM_MIN}>−</button>
              <button type="button" aria-label="Aumentar tamanho" title="Aumentar tamanho" onClick={() => changePageZoom(PAGE_ZOOM_STEP)} disabled={pageZoomEffective >= PAGE_ZOOM_MAX}>+</button>
            </div>}
            {authUser ? <>
              <span className="user-role-label">{ROLE_LABELS[authUser.role]?.split(' · ')[0]}</span>
              <button
                className="user-avatar"
                type="button"
                aria-label={`Sair da conta ${authUser.username}`}
                title={`Sair · ${authUser.username}`}
                onClick={() => setConfirmation({
                  title: 'Deseja realmente sair?',
                  message: `Você está conectado como ${authUser.username}. Confirma o encerramento da sessão?`,
                  confirmLabel: 'Sair',
                  onConfirm: handleLogout,
                })}
              >
                {authUser.username.slice(0, 2).toUpperCase()}
              </button>
            </> : (
              <button
                className="edit-panel-button"
                type="button"
                onClick={goToLogin}
                title="Entrar para alterar painéis e configurações"
              >
                <Icon name="shield" size={14} />Entrar
              </button>
            )}
          </div>
        </header>

        <div className="dashboard-body">
          <section className="page-heading">
            <div className="page-heading-copy">
              <div className="eyebrow"><span className="eyebrow-line" />CENTRO DE OPERAÇÕES · NTI</div>
              <h1>{headingTitle}<span>{page === 'overview' ? ' em tempo real.' : ''}</span></h1>
              <p>{headingDescription}</p>
            </div>
            <div className="heading-actions">
              <div className="refresh-chip"><Icon name="clock" size={15} /><span>{autoRefresh ? 'Atualização automática' : 'Atualização pausada'}</span><strong>{refreshSeconds >= 60 ? `${refreshSeconds / 60}min` : `${refreshSeconds}s`}</strong></div>
              {page === 'dashboards' && <>
                {authUser && <button className="edit-panel-button" type="button" onClick={() => setDashboardCreateOpen(true)}><Icon name="plus" size={15} />Novo painel</button>}
                {isAdministrator && <>
                  <button className="edit-panel-button" type="button" onClick={exportDashboards} disabled={backupBusy} title="Baixa um JSON com todos os painéis, seções, indicadores, mapas e preferências para uso na migração"><Icon name="download" size={15} />Exportar painéis</button>
                  <button className="edit-panel-button" type="button" onClick={() => backupFileInputRef.current?.click()} disabled={backupBusy} title="Importa um JSON exportado para migrar os painéis para este ambiente"><Icon name="upload" size={15} />Importar painéis</button>
                  <input ref={backupFileInputRef} type="file" accept=".json,application/json" style={{ display: 'none' }} aria-label="Arquivo de painéis para importação" onChange={handleImportFileChosen} />
                </>}
              </>}
              {page === 'dashboard' && canEditThisDashboard && <button className="edit-panel-button" type="button" onClick={() => setWidgetDialog({})}><Icon name="plus" size={15} />{['network', 'topology'].includes(layout.type) ? 'Adicionar host ou gráfico' : 'Adicionar indicador'}</button>}
              {page === 'dashboard' && layout.type === 'topology' && canEditThisDashboard && <>
                <button className="edit-panel-button" type="button" onClick={copyMap} disabled={!layout.widgets.length}>Copiar mapa</button>
                {mapClipboard && <button className="edit-panel-button" type="button" onClick={pasteMap}>Colar mapa · {mapClipboard.widgets.length}</button>}
              </>}
              {(page === 'overview' || page === 'dashboard' || page === 'connectivity' || page === 'servers') && <>
                {editMode && canEditThisDashboard && <button className="edit-panel-button" type="button" onClick={() => setSectionDialog({
                  mode: 'create',
                  title: '',
                  kind: page === 'servers' ? 'servers' : 'icmp',
                  connectivity: page === 'connectivity',
                  fixedKind: page === 'connectivity' || page === 'servers',
                })}><Icon name="plus" size={15} />Nova seção</button>}
                {canEditThisDashboard && <button className={`edit-panel-button ${editMode ? 'is-editing' : ''}`} type="button" onClick={() => setEditMode((value) => !value)}>
                  <Icon name={editMode ? 'check' : 'edit'} size={15} />{editMode ? 'Concluir' : 'Editar painel'}
                </button>}
                {canEditThisDashboard && <button
                  className={`edit-panel-button save-all-button ${isConfigDirty ? 'is-dirty' : ''}`}
                  type="button"
                  onClick={handleSaveAll}
                  disabled={!layoutLoaded || saveNotice?.type === 'saving'}
                  title={isConfigDirty ? 'Salva as alterações agora e sincroniza nas outras telas abertas.' : 'Salva tudo. As alterações sincronizam automaticamente nas outras telas abertas.'}
                ><Icon name="save" size={15} />Salvar tudo{isConfigDirty && <span className="save-all-dot" aria-hidden="true" />}</button>}
              </>}
              {!kioskMode && <button className="edit-panel-button" type="button" onClick={async () => {
                try {
                  await document.documentElement.requestFullscreen()
                  setKioskMode(true)
                } catch (requestError) {
                  console.error('Falha ao ativar a tela cheia:', requestError)
                  setConfigError('Não foi possível ativar a tela cheia. Verifique as permissões do navegador.')
                }
              }}>Modo apresentação</button>}
            </div>
          </section>

          {configError && (
            <div className="error-banner config-error" role="alert">
              <Icon name="alert" size={18} />
              <div><strong>Configuração do painel</strong><span>{configError}</span>{configConflict && <button className="config-retry-button" type="button" onClick={() => {
                setConfig(null)
                setConfigOwnerId(null)
                setLayoutLoaded(false)
                setConfigConflict(false)
                setConfigLoading(true)
                setConfigError('')
                setConfigReload((revision) => revision + 1)
              }}><Icon name="refresh" size={14} />Recarregar versão salva</button>}</div>
              <button type="button" onClick={() => setConfigError('')} aria-label="Fechar aviso"><Icon name="close" size={16} /></button>
            </div>
          )}

          {error && (
            <div className="error-banner" role="alert">
              <Icon name="alert" size={18} />
              <div><strong>Problema na conexão ou no serviço</strong><span>{error}</span></div>
              <button type="button" onClick={() => loadDashboard()} aria-label="Tentar novamente"><Icon name="refresh" size={16} /></button>
            </div>
          )}
          {loading && !lastUpdated && !error && (
            <div className="loading-banner" role="status" aria-live="polite">
              <span className="loading-spinner" aria-hidden="true" />
              <div><strong>Aguardando conexão</strong><span>Conectando ao Zabbix e carregando os dados de monitoramento...</span></div>
            </div>
          )}

          {page === 'ups' && <>
            <section className="metrics-grid ups-overview-metrics" aria-label="Resumo dos nobreaks">
              <MetricCard label="NOBREAKS MONITORADOS" value={dashboard.ups.length} suffix="" detail="Equipamentos ativos no Zabbix" icon="battery" tone="violet" />
              <MetricCard label="ONLINE" value={dashboard.ups.filter((item) => item.status_text === 'ONLINE').length} suffix="" detail="Respondendo e sem triggers ativos" icon="check" tone="green" />
              <MetricCard label="PROBLEMAS ATIVOS" value={dashboard.ups.reduce((total, item) => total + item.triggers.length, 0)} suffix="" detail="Triggers abertos no Zabbix" icon="alert" tone={dashboard.ups.some((item) => item.triggers.length) ? 'amber' : 'green'} />
              <MetricCard label="BATERIA BAIXA" value={dashboard.ups.filter((item) => item.battery_pct !== null && item.battery_pct < 25).length} suffix="" detail="Carga abaixo de 25%" icon="battery" tone={dashboard.ups.some((item) => item.battery_pct !== null && item.battery_pct < 25) ? 'amber' : 'green'} />
            </section>
            <section className="content-section" aria-label="Cards de monitoramento dos nobreaks">
              <div className="section-title-row">
                <div className="section-title"><span className="section-icon server-icon"><Icon name="battery" size={18} /></span><div><h2>Proteção de energia</h2><p>Carga, autonomia, temperatura e problemas reportados por cada nobreak</p></div></div>
                <span className="section-counter">{dashboard.ups.length} equipamentos</span>
              </div>
              {dashboard.ups.length
                ? <div className="ups-grid">{dashboard.ups.map((ups) => <UpsCard key={ups.host_name} ups={ups} />)}</div>
                : <EmptyState title="Nenhum nobreak encontrado" detail="A API procura hosts ativos com nome NOBREAK- e itens UPS configurados no Zabbix." />}
            </section>
          </>}

          {page === 'overview' && <>
            <section className="metrics-grid executive-metrics" aria-label="Resumo do monitoramento">
              <a href="#/connectivity"><MetricCard label="EQUIPAMENTOS MONITORADOS" value={dashboard.icmp.length + dashboard.servers.length} suffix="" detail={`${onlineCount} disponíveis · ${degradedLinks} degradados · ${offlineHosts} indisponíveis · ${unknownHosts} sem dados`} icon="network" tone="blue" /></a>
              <a href="#/connectivity"><MetricCard label="LINKS DEGRADADOS" value={degradedLinks} suffix={` / ${dashboard.icmp.length}`} detail={`${offlineHosts} indisponíveis · ${onlineCount} disponíveis`} icon="activity" tone="amber" /></a>
              <a href="#/servers"><MetricCard label="DISCOS ≥ 80%" value={fullDisks.length} suffix="" detail={`${fullDisks.filter((disk) => Number(disk.used_pct) >= (config?.alertRules.diskCriticalPct || 90)).length} críticos`} icon="disk" tone={fullDisks.length ? 'amber' : 'green'} /></a>
              <a href="#/servers"><MetricCard label="CPU / MEMÓRIA ELEVADA" value={highCpuServers + highMemoryServers} suffix="" detail={`${highCpuServers} CPU · ${highMemoryServers} memória`} icon="cpu" tone={highCpuServers + highMemoryServers ? 'amber' : 'green'} /></a>
              <a href="#/alerts"><MetricCard label="ALERTAS CRÍTICOS" value={criticalAlerts} suffix="" detail="Ativos e não resolvidos" icon="alert" tone="amber" /></a>
              <a href="#/alerts"><MetricCard label="ALERTAS DE AVISO" value={warningAlerts} suffix="" detail="Ativos e não resolvidos" icon="alert" tone="violet" /></a>
              <a href="#/connectivity"><MetricCard label="LATÊNCIA MÉDIA" value={averageLatency === null ? '—' : formatNumber(averageLatency, 1)} suffix={averageLatency === null ? '' : ' ms'} detail="Links monitorados via ICMP" icon="activity" tone="violet" /></a>
              <a href="#/servers"><MetricCard label="CPU MÉDIA" value={averageCpu === null ? '—' : formatNumber(averageCpu)} suffix={averageCpu === null ? '' : '%'} detail={`${dashboard.servers.length} servidores monitorados`} icon="cpu" tone="green" /></a>
            </section>
            <section className="overview-columns">
              <div className="overview-panel">
                <div className="section-title-row"><div className="section-title"><span className="section-icon network-icon"><Icon name="alert" size={17} /></span><div><h2>Incidentes prioritários</h2><p>Alertas ativos ordenados por severidade</p></div></div><a className="text-link" href="#/alerts">Ver todos →</a></div>
                {activeAlerts.length ? <div className="priority-list">{[...activeAlerts].sort((a, b) => (a.severity === 'critical' ? 0 : 1) - (b.severity === 'critical' ? 0 : 1)).slice(0, 5).map((alert) => <div className="priority-row" key={alert.id}><span className={`severity-dot ${alert.severity}`} /><div><strong>{alert.hostName}</strong><span>{alert.description}</span></div><time>{new Date(alert.startedAt).toLocaleTimeString('pt-BR')}</time></div>)}</div> : <EmptyState title="Nenhum alerta ativo" detail="As condições detectadas pelo sistema aparecerão aqui após persistirem pelo tempo configurado." />}
              </div>
              <div className="overview-panel">
                <div className="section-title-row"><div className="section-title"><span className="section-icon server-icon"><Icon name="clock" size={17} /></span><div><h2>Eventos recentes</h2><p>Alterações e recuperações automáticas</p></div></div><a className="text-link" href="#/alerts">Histórico →</a></div>
                {dashboard.alertEvents?.length ? <div className="priority-list">{[...dashboard.alertEvents].slice(-5).reverse().map((event) => <div className="priority-row" key={event.id}><span className="event-mark" /><div><strong>{alertEventLabel(event.action)}</strong><span>{event.message}</span></div><time>{new Date(event.at).toLocaleTimeString('pt-BR')}</time></div>)}</div> : <EmptyState title="Sem eventos recentes" detail="O histórico de alertas será exibido quando uma condição for detectada." />}
              </div>
            </section>
          </>}

          {page === 'dashboards' && (
            <section className="content-section">
              <div className="section-title-row"><div className="section-title"><span className="section-icon network-icon"><Icon name="dashboard" size={17} /></span><div><h2>Biblioteca de painéis</h2><p>Painéis independentes com endereço e configurações persistentes</p></div></div><span className="section-counter">{config?.dashboards.length || 0} painéis</span></div>
              {backupNotice && <p className="user-admin-notice" role="status">{backupNotice}</p>}
              {backupError && <div className="error-banner" role="alert"><Icon name="alert" size={18} /><div><strong>Exportação/importação de painéis</strong><span>{backupError}</span></div><button type="button" onClick={() => setBackupError('')} aria-label="Fechar aviso"><Icon name="close" size={16} /></button></div>}
              <div className="dashboard-library">
                {config?.dashboards.map((item) => {
                  const ownedByMe = Boolean(item.ownerId) && item.ownerId === authUser?.id
                  const manageable = isAdministrator || ownedByMe
                  return <article className="dashboard-tile" key={item.id}>
                  <div className="dashboard-tile-icon"><Icon name="dashboard" size={21} /></div>
                  <div className="dashboard-tile-copy"><span>{item.type === 'topology' ? 'Mapa · ' : item.type === 'network' ? 'Rede · ' : ''}{item.widgets.length} indicadores · {item.sections.length} seções{item.id === config.defaultDashboardId ? ' · Inicial' : ''}</span><h3>{item.title}</h3><small>Endereço: #/dashboard/{item.id}</small>
                    <span className={`visibility-badge ${item.visibility === 'private' ? 'visibility-private' : 'visibility-public'}`} title={item.visibility === 'private' ? 'Somente você e os administradores veem este painel' : 'Todos os usuários autenticados veem este painel'}>
                      <Icon name={item.visibility === 'private' ? 'lock' : 'globe'} size={11} />
                      {item.visibility === 'private' ? 'Privado' : 'Público'}{ownedByMe && !isAdministrator ? ' · Seu painel' : ''}
                    </span>
                  </div>
                  <div className="dashboard-tile-actions">
                    <a className="edit-panel-button" href={`#/dashboard/${item.id}`}>Abrir</a>
                    {manageable && <button className={`section-action ${item.visibility === 'private' ? '' : 'is-public'}`} type="button" title={item.visibility === 'private' ? 'Tornar público: todos os usuários passam a ver este painel' : 'Tornar privado: só você e os administradores continuam a ver'} aria-label={item.visibility === 'private' ? `Tornar ${item.title} público` : `Tornar ${item.title} privado`} aria-pressed={item.visibility === 'public'} onClick={() => toggleDashboardVisibility(item)}><Icon name={item.visibility === 'private' ? 'globe' : 'lock'} size={13} /></button>}
                    {manageable && <button className="section-action" type="button" aria-label="Renomear painel" onClick={() => renameDashboard(item)}><Icon name="edit" size={13} /></button>}
                    {manageable && <button className="section-action" type="button" aria-label="Duplicar painel" onClick={() => duplicateDashboard(item)}><Icon name="plus" size={13} /></button>}
                    {manageable && <button className="section-action section-delete" type="button" aria-label="Excluir painel" onClick={() => deleteDashboard(item)}><Icon name="trash" size={13} /></button>}
                    {isAdministrator && <>
                      <button className={`section-action ${item.favorite ? 'is-favorite' : ''}`} type="button" title={item.favorite ? 'Remover dos favoritos' : 'Adicionar aos favoritos'} aria-label={item.favorite ? 'Remover dos favoritos' : 'Adicionar aos favoritos'} aria-pressed={item.favorite} onClick={() => toggleFavorite(item)}>★</button>
                      <button className={`section-action ${item.id === config.defaultDashboardId ? 'is-favorite' : ''}`} type="button" title={item.id === config.defaultDashboardId ? 'Painel inicial' : 'Definir como painel inicial'} aria-label={item.id === config.defaultDashboardId ? 'Painel inicial selecionado' : 'Definir como painel inicial'} aria-pressed={item.id === config.defaultDashboardId} disabled={item.id === config.defaultDashboardId} onClick={() => setDefaultDashboard(item)}><Icon name="home" size={13} /></button>
                    </>}
                  </div>
                </article>
                })}
              </div>
              {!config?.dashboards.length && (
                <div className="blank-dashboard">
                  <span className="blank-dashboard-icon"><Icon name="dashboard" size={23} /></span>
                  <h2>Nenhum painel por aqui</h2>
                  <p>Crie o seu painel (privado ou público) ou peça a um administrador para tornar um painel público.</p>
                  <button className="edit-panel-button" type="button" onClick={() => setDashboardCreateOpen(true)}><Icon name="plus" size={15} />Criar painel</button>
                </div>
              )}
            </section>
          )}

          {page === 'alerts' && (
            <section className="content-section">
              <div className="section-title-row"><div className="section-title"><span className="section-icon network-icon"><Icon name="alert" size={17} /></span><div><h2>Alertas e histórico</h2><p>Reconhecer não resolve o incidente; a resolução é automática após normalização.</p></div></div><span className="section-counter">{filteredAlerts.length} resultados</span></div>
              <div className="alert-filters">
                <label>Estado<select value={alertFilter} onChange={(event) => setAlertFilter(event.target.value)}><option value="all">Todos</option><option value="active">Ativos</option><option value="acknowledged">Reconhecidos</option><option value="resolved">Resolvidos</option></select></label>
                <label>Severidade<select value={severityFilter} onChange={(event) => setSeverityFilter(event.target.value)}><option value="all">Todas</option><option value="critical">Crítica</option><option value="warning">Aviso</option></select></label>
                <label>Período<select value={alertPeriod} onChange={(event) => setAlertPeriod(event.target.value)}><option value="all">Todo o histórico</option><option value="1">Últimas 24 horas</option><option value="7">Últimos 7 dias</option><option value="30">Últimos 30 dias</option></select></label>
              </div>
              {filteredAlerts.length ? <div className="alert-table-wrap"><table className="alert-table"><thead><tr><th>Severidade</th><th>Equipamento / Link</th><th>Problema</th><th>Valor / Limite</th><th>Início / última ocorrência</th><th>Estado</th><th>Ação</th></tr></thead><tbody>{filteredAlerts.map((alert) => <tr key={alert.id}>
                <td><span className={`severity-pill ${alert.severity}`}>{alert.severity === 'critical' ? 'Crítica' : 'Aviso'}</span></td>
                <td>{alert.hostName}</td><td>{alert.description}</td><td>{alert.value === null ? '—' : `${formatNumber(alert.value, 2)} / ${formatNumber(alert.threshold, 2)}`}</td>
                <td>{new Date(alert.startedAt).toLocaleString('pt-BR')}<small>{new Date(alert.lastOccurrence).toLocaleString('pt-BR')}</small></td>
                <td><span className={`alert-status ${alert.status}`}>{alert.status === 'active' ? 'Ativo' : alert.status === 'acknowledged' ? 'Reconhecido' : 'Resolvido'}</span></td>
                <td>{alert.status === 'active' && <button className="edit-panel-button" type="button" onClick={() => acknowledgeAlert(alert)}>Reconhecer</button>}</td>
              </tr>)}</tbody></table></div> : <EmptyState title="Nenhum alerta neste filtro" detail="Ajuste os filtros ou aguarde a próxima avaliação das métricas." />}
              <div className="overview-panel alert-events-panel"><h2>Histórico de alterações</h2>{dashboard.alertEvents?.length ? [...dashboard.alertEvents].slice(-50).reverse().map((event) => <div className="event-line" key={event.id}><span>{new Date(event.at).toLocaleString('pt-BR')}</span><strong>{alertEventLabel(event.action)}</strong><span>{event.message}</span></div>) : <p className="empty-inline">Ainda não há eventos de alerta registrados.</p>}</div>
            </section>
          )}

          {page === 'users' && isAdministrator && config && <UserAdministration dashboards={config.dashboards} currentUser={authUser} />}

          {page === 'settings' && config && (
            <section className="content-section settings-grid">
              <div className="settings-panel"><h2>Atualização dos dados</h2><p>A consulta periódica dos dados é independente da rotação entre painéis.</p>
                <label className="settings-toggle"><span>Atualização automática</span><input type="checkbox" checked={config.preferences.autoRefresh} onChange={(event) => updatePreference('autoRefresh', event.target.checked)} /></label>
                <label className="settings-field"><span>Intervalo</span><select value={[5, 10, 15, 30, 60, 300].includes(config.preferences.refreshSeconds) ? config.preferences.refreshSeconds : 'custom'} onChange={(event) => updatePreference('refreshSeconds', event.target.value === 'custom' ? 45 : Number(event.target.value))}><option value={5}>5 segundos</option><option value={10}>10 segundos</option><option value={15}>15 segundos</option><option value={30}>30 segundos</option><option value={60}>1 minuto</option><option value={300}>5 minutos</option><option value="custom">Personalizado</option></select></label>
                {![5, 10, 15, 30, 60, 300].includes(config.preferences.refreshSeconds) && <label className="settings-field"><span>Intervalo personalizado (segundos)</span><input type="number" min="5" max="3600" value={config.preferences.refreshSeconds} onChange={(event) => updatePreference('refreshSeconds', Number(event.target.value))} /></label>}
                <label className="settings-field"><span>Painel inicial</span><select value={config.defaultDashboardId} onChange={(event) => setConfig((current) => ({ ...current, defaultDashboardId: event.target.value }))}>{config.dashboards.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label>
                <label className="settings-field"><span>Aparência</span><select value={config.preferences.theme} onChange={(event) => updatePreference('theme', event.target.value)}><option value="dark">Escuro</option><option value="light">Claro</option><option value="high-contrast">Alto contraste</option></select></label>
              </div>
              <div className="settings-panel"><h2>Detecção de alertas</h2><p>Alertas só abrem após a condição persistir pelo tempo mínimo.</p>
                {[['minDurationSeconds', 'Persistência mínima (segundos)'], ['staleSeconds', 'Coleta considerada ausente (segundos)'], ['diskWarningPct', 'Aviso de disco (%)'], ['diskCriticalPct', 'Crítico de disco (%)'], ['packetLossPct', 'Perda de pacotes (%)'], ['latencyWarningMs', 'Aviso de latência (ms)'], ['latencyCriticalMs', 'Crítico de latência (ms)'], ['cpuPct', 'CPU elevada (%)'], ['memoryPct', 'Memória elevada (%)'], ['recurrenceSeconds', 'Intervalo de recorrência (segundos)']].map(([key, label]) => <label className="settings-field" key={key}><span>{label}</span><input type="number" min="0" max="86400" value={config.alertRules[key]} onChange={(event) => updateAlertRule(key, event.target.value)} /></label>)}
              </div>
              <div className="settings-panel"><h2>Modo apresentação para TV</h2><p>Configure os painéis e o tempo de exibição de cada tela. Use o botão Modo apresentação para ativar a tela cheia.</p>
                <label className="settings-toggle"><span>Alternância automática entre painéis</span><input type="checkbox" checked={config.preferences.kiosk.rotationEnabled} onChange={(event) => updatePreference('kiosk', { ...config.preferences.kiosk, rotationEnabled: event.target.checked })} /></label>
                <label className="settings-field"><span>Tempo por painel (segundos)</span><input type="number" min="5" max="3600" value={config.preferences.kiosk.secondsPerDashboard} onChange={(event) => updatePreference('kiosk', { ...config.preferences.kiosk, secondsPerDashboard: Number(event.target.value) })} /></label>
                <div className="kiosk-dashboard-list">{config.dashboards.map((item) => <label key={item.id}><input type="checkbox" checked={config.preferences.kiosk.dashboardIds.includes(item.id)} onChange={(event) => {
                  const currentIds = config.preferences.kiosk.dashboardIds
                  updatePreference('kiosk', { ...config.preferences.kiosk, dashboardIds: event.target.checked ? [...currentIds, item.id] : currentIds.filter((id) => id !== item.id) })
                }} />{item.title}</label>)}</div>
              </div>
            </section>
          )}

          {page === 'dashboard' && layout.widgets.some((widget) => !widget.sectionId) && (
            layout.type === 'topology'
              ? renderTopologyCanvas()
              : <section className="custom-widget-grid" aria-label="Indicadores personalizados">
                {layout.widgets.filter((widget) => !widget.sectionId).map((widget, index) => renderDashboardWidget(widget, index))}
              </section>
          )}

          {page === 'dashboard' && layout.sections.length === 0 && layout.widgets.length === 0 && (
            <section className="blank-dashboard" aria-label="Painel vazio">
              <span className="blank-dashboard-icon"><Icon name="dashboard" size={23} /></span>
              <h2>Seu painel está vazio</h2>
              <p>{layout.type === 'topology' ? 'Adicione hosts, gráficos e câmeras. Conecte-os arrastando de uma alça a outro bloco.' : 'Adicione as seções e os indicadores que deseja acompanhar.'}</p>
              <div>
                {canEditThisDashboard && <>
                  {layout.type !== 'topology' && <button className="edit-panel-button" type="button" onClick={() => setSectionDialog({ mode: 'create', title: '', kind: 'icmp' })}><Icon name="plus" size={15} />Adicionar seção</button>}
                  <button className="edit-panel-button" type="button" onClick={() => setWidgetDialog({})}><Icon name="plus" size={15} />{layout.type === 'topology' ? 'Adicionar host ou gráfico' : 'Adicionar indicador'}</button>
                </>}
              </div>
            </section>
          )}

          {page === 'connectivity' && activeLayout.sections.length === 0 && (
            <section className="blank-dashboard" aria-label="Conectividade vazia">
              <span className="blank-dashboard-icon"><Icon name="network" size={23} /></span>
              <h2>Conectividade começando do zero</h2>
              <p>Crie uma seção e adicione somente os equipamentos que deseja acompanhar.</p>
              {canEditDashboard && <button className="edit-panel-button" type="button" onClick={() => setSectionDialog({ mode: 'create', title: '', kind: 'icmp', connectivity: true, fixedKind: true })}><Icon name="plus" size={15} />Criar primeira seção</button>}
            </section>
          )}

          {(page === 'overview' || page === 'dashboard' || page === 'connectivity' || page === 'servers') && (
            page === 'connectivity'
              ? activeLayout.sections
              : page === 'servers'
                ? (activeLayout.sections.length
                  ? activeLayout.sections
                  : [{ id: '__all_servers__', title: 'Servidores', kind: 'servers' }])
                : layout.sections
          ).map((section) => {
            const isConsumptionSection = page === 'dashboard' && section.kind === 'consumption'
            const isUpsSection = page === 'dashboard' && section.kind === 'ups'
            const isTopologySection = ['dashboard', 'overview'].includes(page) && section.kind === 'topology'
            const sectionWidgets = layout.widgets.filter((widget) => widget.sectionId === section.id)
            const sectionCards = isUpsSection
              ? dashboard.ups.filter((ups) => ups.host_name.toLowerCase().includes(search.toLowerCase()))
              : page === 'servers' && section.id === '__all_servers__'
              ? orderVisible(dashboard.servers, activeLayout.orderServers, activeLayout.hiddenServers)
                .filter((server) => server.host_name.toLowerCase().includes(search.toLowerCase()))
              : cardsForSection(section)
            const upsCameraWidgets = isUpsSection ? sectionWidgets.filter((widget) => widget.type === 'camera') : []
            const sectionWidgetsToShow = isUpsSection ? sectionWidgets.filter((widget) => widget.type !== 'camera') : sectionWidgets
            const isIcmp = section.kind === 'icmp'
            const isVirtualServerSection = section.id === '__all_servers__'
            const sectionIcon = isTopologySection ? 'network' : isConsumptionSection ? 'activity' : isUpsSection ? 'battery' : isIcmp ? 'network' : 'server'
            const sectionCountLabel = isTopologySection ? 'itens no mapa' : isConsumptionSection ? 'indicadores' : isUpsSection ? 'nobreaks' : isIcmp ? 'sistemas' : 'hosts'
            const cardEmptyTitle = loading
              ? (isUpsSection ? 'Carregando nobreaks...' : isIcmp ? 'Conectando ao Zabbix...' : 'Carregando servidores...')
              : search
                ? 'Nenhum host encontrado'
                : 'Seção sem cards'
            const cardEmptyDetail = loading
              ? 'Os indicadores aparecerão assim que os dados forem carregados.'
              : search
                ? 'Tente outro nome de host.'
                : isUpsSection
                  ? 'Nenhum nobreak ativo foi encontrado no Zabbix.'
                  : 'Ative a edição do painel e adicione ou mova cards para esta seção.'

            return (
              <section className={`content-section${isTopologySection ? ' topology-content-section' : ''}`} id={section.id} key={section.id}>
                <div className="section-title-row">
                  <div className="section-title">
                    <span className={`section-icon ${isTopologySection ? 'network-icon' : isConsumptionSection ? 'consumption-icon' : isIcmp ? 'network-icon' : 'server-icon'}`}><Icon name={sectionIcon} size={17} /></span>
                    <div><h2>{section.title}</h2><p>{isTopologySection ? 'Topologia visual, equipamentos e enlaces de rede' : isConsumptionSection ? 'Tráfego, volume e consumo ao longo do tempo' : isUpsSection ? 'Bateria, carga, autonomia e alertas de energia' : isIcmp ? 'Disponibilidade, latência e perda de pacotes' : 'Uso de CPU, memória e armazenamento'}</p></div>
                  </div>
                  <div className="section-actions">
                    <span className="section-counter">{isConsumptionSection || isTopologySection ? sectionWidgets.length : sectionCards.length} {sectionCountLabel}{!isConsumptionSection && !isTopologySection && sectionWidgets.length ? ` · ${sectionWidgets.length} indicador(es)` : ''}</span>
                    {kioskMode && isTopologySection && <div className="kiosk-map-size-control" role="group" aria-label="Altura do mapa na tela">
                      <span>MAPA {kioskMapHeight}%</span>
                      <button type="button" aria-label="Diminuir altura do mapa" title="Diminuir altura" onClick={() => setKioskMapHeight((height) => Math.max(25, height - 10))} disabled={kioskMapHeight <= 25}>−</button>
                      <button type="button" aria-label="Aumentar altura do mapa" title="Aumentar altura" onClick={() => setKioskMapHeight((height) => Math.min(90, height + 10))} disabled={kioskMapHeight >= 90}>+</button>
                    </div>}
                    {editMode && canEditThisDashboard && <button className="edit-panel-button consumption-add-button" type="button" onClick={() => setWidgetDialog({ sectionId: section.id, sectionKind: section.kind })}><Icon name="plus" size={14} />{isConsumptionSection ? 'Adicionar indicador' : isTopologySection ? 'Adicionar equipamento' : isUpsSection ? 'Adicionar câmera' : 'Adicionar câmera ou incidente'}</button>}
                    {editMode && canManageWidgets && !isVirtualServerSection && !isUpsSection && <>
                      <button className="section-action" type="button" aria-label={`Renomear ${section.title}`} onClick={() => setSectionDialog({ mode: 'rename', id: section.id, title: section.title, kind: section.kind })}><Icon name="edit" size={13} /></button>
                      <button className="section-action section-delete" type="button" aria-label={`Excluir ${section.title}`} onClick={() => handleDeleteSection(section)}><Icon name="trash" size={13} /></button>
                    </>}
                  </div>
                </div>
                {editMode && !isVirtualServerSection && !isConsumptionSection && !isUpsSection && !isTopologySection && (
                  <div className="layout-toolbar">
                    <span><Icon name="grip" size={15} />Arraste para organizar; use a alça no canto do card para redimensionar</span>
                    <HostPicker hosts={availableForSection(section)} onAdd={(name) => handleAddCard(section, name)} />
                  </div>
                )}
                <>
                {isTopologySection ? (
                  renderTopologyCanvas(section.id)
                ) : isUpsSection ? (
                  sectionCards.length || upsCameraWidgets.length ? (
                    <div className="ups-grid section-ups-grid">
                      {sectionCards.map((ups) => <UpsCard key={ups.host_name} ups={ups} />)}
                      {upsCameraWidgets.map((widget) => (
                        <div className={`custom-widget-wrap ups-camera-slot widget-width-${widget.width || 2}`} style={{ '--widget-height': widget.height || 3 }} key={widget.id}>
                          <MetricWidget widget={{ ...widget, dashboardType: layout.type }} data={widgetHistories} upsDevices={dashboard.ups} onOpenCamera={openCameraWidget} floatingCameraId={floatingCamera?.id} alerts={dashboard.alerts} onAcknowledge={acknowledgeAlert} canAcknowledge={authUser ? authUser.role !== 'view' : false} updatedAt={dashboard.updatedAt} />
                          {canEditThisDashboard && <div className="widget-controls" role="group" aria-label={`Controles de ${widget.title}`}>
                            {canManageWidgets && <><button type="button" onClick={() => configureWidget(widget)} aria-label={`Configurar ${widget.title}`} title="Configurar"><Icon name="edit" size={13} /></button><span className="widget-control-divider" /></>}
                            {canManageWidgets && <button type="button" className="widget-remove-button" onClick={() => removeWidget(widget)} aria-label={`Remover ${widget.title}`} title="Remover"><Icon name="close" size={13} /></button>}
                          </div>}
                          {canManageWidgets && <button className="widget-resize-handle" type="button" onPointerDown={(event) => resizeWidgetByDrag(event, widget)} aria-label={`Arraste para redimensionar ${widget.title}`} title="Arraste para redimensionar"><Icon name="grip" size={14} /></button>}
                        </div>
                      ))}
                      {upsCameraWidgets.length === 0 && <div className="ups-camera-slot-empty" title="Espaço reservado para câmera: adicione um indicador do tipo Câmera nesta seção">
                        <span className="ups-camera-slot-mark"><Icon name="monitor" size={20} /></span>
                        <strong>ESPAÇO PARA CÂMERA</strong>
                        <span>Adicione um indicador do tipo "Câmera" nesta seção</span>
                      </div>}
                    </div>
                  ) : sectionWidgetsToShow.length ? null : <EmptyState title={cardEmptyTitle} detail={cardEmptyDetail} />
                ) : isConsumptionSection ? (
                  sectionWidgets.length ? (
                    <div className="custom-widget-grid consumption-widget-grid">
                      {sectionWidgets.map((widget, index) => (
                        <div className={`custom-widget-wrap widget-width-${widget.width || 1}`} style={{ '--widget-height': widget.height || 2, ...(widgetGridPlacement(widget) || {}) }} key={widget.id}>
                          <MetricWidget widget={{ ...widget, dashboardType: layout.type }} data={widgetHistories} upsDevices={dashboard.ups} onOpenCamera={openCameraWidget} floatingCameraId={floatingCamera?.id} alerts={dashboard.alerts} onAcknowledge={acknowledgeAlert} canAcknowledge={authUser ? authUser.role !== 'view' : false} updatedAt={dashboard.updatedAt} />
                          {canEditThisDashboard && <div className={`widget-controls ${canManageWidgets ? '' : 'moderator-controls'}`} role="group" aria-label={`Controles de ${widget.title}`}>
                            {isAdministrator && <><button type="button" onClick={() => configureWidget(widget)} aria-label={`Configurar ${widget.title}`} title="Configurar"><Icon name="edit" size={13} /></button><span className="widget-control-divider" /></>}
                            <button type="button" onClick={() => moveWidget(widget.id, -1)} disabled={index === 0} aria-label={`Mover ${widget.title} para esquerda`} title="Mover para esquerda"><Icon name="chevron" size={14} className="chevron-left" /></button>
                            <button type="button" onClick={() => moveWidget(widget.id, 1)} disabled={index === sectionWidgets.length - 1} aria-label={`Mover ${widget.title} para direita`} title="Mover para direita"><Icon name="chevron" size={14} /></button>
                            {canManageWidgets && <><span className="widget-control-divider" /><button type="button" className="widget-remove-button" onClick={() => setConfirmation({
                              title: 'Excluir indicador?',
                              message: `O indicador "${widget.title}" será removido deste painel. Esta ação não pode ser desfeita.`,
                              onConfirm: () => setLayout((current) => ({
                                ...current,
                                widgets: current.widgets.filter((item) => item.id !== widget.id),
                                connections: (current.connections || []).filter((connection) => connection.source !== widget.id && connection.target !== widget.id),
                              })),
                            })} aria-label={`Remover ${widget.title}`} title="Remover"><Icon name="close" size={13} /></button></>}
                          </div>}
                          {canManageWidgets && <button className="widget-resize-handle" type="button" onPointerDown={(event) => resizeWidgetByDrag(event, widget)} aria-label={`Arraste para redimensionar ${widget.title}`} title="Arraste para redimensionar"><Icon name="grip" size={14} /></button>}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="consumption-empty">
                      <span className="consumption-empty-mark"><Icon name="activity" size={19} /></span>
                      <div><strong>Nenhum indicador de consumo</strong><span>Adicione um item numérico do Zabbix e escolha o período que deseja acompanhar.</span></div>
                      {editMode && canEditDashboard && <button className="edit-panel-button" type="button" onClick={() => setWidgetDialog({ sectionId: section.id })}><Icon name="plus" size={14} />Adicionar métrica</button>}
                    </div>
                  )
                ) : sectionCards.length ? (
                  <div
                    className={`${isIcmp ? 'icmp-grid' : 'server-grid'} ${editMode ? 'grid-editing' : ''} ${isIcmp && section.id === 'applications' ? 'icmp-grid-single-row' : ''}`}
                    style={isIcmp && section.id === 'applications' ? { '--single-row-cols': sectionCards.length } : undefined}
                    onDragOver={(event) => { if (editMode) event.preventDefault() }}
                    onDrop={(event) => handleDrop(event, section, null)}
                  >
                    {sectionCards.map((item) => (
                      isIcmp
                        ? <IcmpCard key={item.host_name} host={item} alerts={alertsByHost.get(item.host_name)} size={activeLayout.cardSizes[`icmp:${item.host_name}`]} onResize={resizeHostCardByDrag} editMode={editMode} canDelete={canManageWidgets} onRemove={handleRemoveCard} onDragStart={(event, _kind, name) => handleDragStart(event, section, name)} onDragOver={(event) => { if (editMode) event.preventDefault() }} onDrop={(event, _kind, name) => handleDrop(event, section, name)} />
                        : <ServerCard key={item.host_name} server={item} alerts={alertsByHost.get(item.host_name)} diskWarningPct={config?.alertRules.diskWarningPct ?? 80} diskCriticalPct={config?.alertRules.diskCriticalPct ?? 90} size={activeLayout.cardSizes[`servers:${item.host_name}`]} onResize={resizeHostCardByDrag} editMode={editMode} canDelete={canManageWidgets} onRemove={handleRemoveCard} onDragStart={(event, _kind, name) => handleDragStart(event, section, name)} onDragOver={(event) => { if (editMode) event.preventDefault() }} onDrop={(event, _kind, name) => handleDrop(event, section, name)} />
                    ))}
                  </div>
                ) : (
                  sectionWidgets.length ? null : <EmptyState title={cardEmptyTitle} detail={cardEmptyDetail} />
                )}
                {!isConsumptionSection && !isTopologySection && sectionWidgetsToShow.length > 0 && (
                  <div className="custom-widget-grid section-camera-grid">
                    {sectionWidgetsToShow.map((widget) => (
                      <div className={`custom-widget-wrap widget-width-${widget.width || 2}`} style={{ '--widget-height': widget.height || 3, ...(widgetGridPlacement(widget) || {}) }} key={widget.id}>
                        <MetricWidget widget={{ ...widget, dashboardType: layout.type }} data={widgetHistories} upsDevices={dashboard.ups} onOpenCamera={openCameraWidget} floatingCameraId={floatingCamera?.id} alerts={dashboard.alerts} onAcknowledge={acknowledgeAlert} canAcknowledge={authUser ? authUser.role !== 'view' : false} updatedAt={dashboard.updatedAt} />
                        {canEditThisDashboard && <div className="widget-controls" role="group" aria-label={`Controles de ${widget.title}`}>
                          {canManageWidgets && <><button type="button" onClick={() => configureWidget(widget)} aria-label={`Configurar ${widget.title}`} title="Configurar"><Icon name="edit" size={13} /></button><span className="widget-control-divider" /></>}
                          {canManageWidgets && <>
                            <button type="button" onClick={() => resizeWidget(widget.id, -1)} disabled={(widget.width || 2) <= 1} aria-label={`Reduzir tamanho de ${widget.title}`} title="Diminuir tamanho">−</button>
                            <button type="button" onClick={() => resizeWidget(widget.id, 1)} disabled={(widget.width || 2) >= 4} aria-label={`Aumentar tamanho de ${widget.title}`} title="Aumentar tamanho">+</button>
                            <button type="button" className="widget-remove-button" onClick={() => removeWidget(widget)} aria-label={`Remover ${widget.title}`} title="Remover"><Icon name="close" size={13} /></button>
                          </>}
                        </div>}
                        {isAdministrator && <button className="widget-resize-handle" type="button" onPointerDown={(event) => resizeWidgetByDrag(event, widget)} aria-label={`Arraste para redimensionar ${widget.title}`} title="Arraste para redimensionar"><Icon name="grip" size={14} /></button>}
                      </div>
                    ))}
                  </div>
                )}
                </>
              </section>
            )
          })}

          <footer className="page-footer"><span>NTIBIX <i>·</i> MONITORAMENTO E OBSERVABILIDADE</span><span>Dados fornecidos pelo Zabbix <span className="footer-live" /></span></footer>
        </div>
      </main>
      {alertCenterOpen && createPortal(
        <section className="global-alert-popover" id="global-alert-popover" aria-label="Alertas ativos">
          <header><div><strong>Alertas ativos</strong><span>{activeAlerts.length} em acompanhamento</span></div><button type="button" aria-label="Fechar alertas" onClick={() => setAlertCenterOpen(false)}><Icon name="close" size={15} /></button></header>
          <div className="global-alert-list">
            {sortedActiveAlerts.length ? sortedActiveAlerts.slice(0, 8).map((alert) => (
              <button
                className={`global-alert-item ${alert.severity}`}
                key={alert.id}
                type="button"
                title={`${alert.hostName}: ${alert.description}`}
                onClick={() => {
                  setAlertCenterOpen(false)
                  if (!authUser) return
                  window.location.hash = authUser.role === 'view'
                    ? `#/dashboard/${authUser.dashboardIds[0]}`
                    : '#/alerts'
                }}
              >
                <span className={`severity-dot ${alert.severity}`} />
                <span><strong>{alert.hostName}</strong><small>{alert.description}</small></span>
                <time>{new Date(alert.startedAt).toLocaleTimeString('pt-BR')}</time>
              </button>
            )) : <p className="global-alert-empty">Nenhum alerta ativo no momento.</p>}
          </div>
          {authUser && authUser.role !== 'view' && <a className="global-alert-footer" href="#/alerts" onClick={() => setAlertCenterOpen(false)}>Abrir central de alertas <span>→</span></a>}
        </section>,
        document.body,
      )}
      {alertToast && (
        createPortal(<aside className={`alert-toast ${alertToast.severity}`} role="alert" aria-live="assertive">
          <button
            className="alert-toast-content"
            type="button"
            onClick={() => {
              setAlertToast(null)
              if (!authUser) return
              window.location.hash = authUser.role === 'view'
                ? `#/dashboard/${authUser.dashboardIds[0]}`
                : '#/alerts'
            }}
          >
            <Icon name="alert" size={18} />
            <span><strong>{alertToast.severity === 'critical' ? 'Alerta crítico' : 'Novo alerta'} · {alertToast.hostName}</strong><small>{alertToast.description}</small></span>
          </button>
          <button className="alert-toast-close" type="button" aria-label="Dispensar alerta" onClick={() => setAlertToast(null)}><Icon name="close" size={15} /></button>
        </aside>, document.body)
      )}
      {floatingCamera && createPortal(
        <aside
          className="floating-camera-window"
          ref={floatingCameraRef}
          style={{ left: `${floatingCameraPosition.x}px`, top: `${floatingCameraPosition.y}px`, width: `${floatingCameraWidth}px` }}
          aria-label={`Janela flutuante: ${floatingCamera.title}`}
        >
          <header className="floating-camera-header" onPointerDown={startCameraWindowDrag}>
            <div><span>CÂMERA AO VIVO</span><strong>{floatingCamera.title}</strong></div>
            <div className="floating-camera-controls">
              <button type="button" aria-label="Diminuir tamanho da câmera" title="Diminuir tamanho" disabled={floatingCameraWidth <= Math.min(360, window.innerWidth - 24)} onClick={() => resizeFloatingCamera(-1)}>−</button>
              <span>{floatingCameraWidth}px</span>
              <button type="button" aria-label="Aumentar tamanho da câmera" title="Aumentar tamanho" disabled={floatingCameraWidth >= Math.min(1200, window.innerWidth - 24)} onClick={() => resizeFloatingCamera(1)}>+</button>
              <button type="button" aria-label="Fechar janela da câmera" title="Fechar" onClick={() => setFloatingCamera(null)}><Icon name="close" size={15} /></button>
            </div>
          </header>
          <FloatingCameraStream widget={floatingCamera} />
        </aside>,
        document.body,
      )}
      {saveNotice && (
        <div className={`save-toast ${saveNotice.type}`} role={saveNotice.type === 'error' ? 'alert' : 'status'} aria-live="polite">
          {saveNotice.type === 'saving'
            ? <span className="loading-spinner" aria-hidden="true" />
            : <Icon name={saveNotice.type === 'success' ? 'check' : 'alert'} size={17} />}
          <strong>{saveNotice.message}</strong>
          {saveNotice.type !== 'saving' && <button type="button" onClick={() => setSaveNotice(null)} aria-label="Fechar notificação"><Icon name="close" size={14} /></button>}
        </div>
      )}
      {sectionDialog && <SectionDialog dialog={sectionDialog} onClose={() => setSectionDialog(null)} onSave={handleSaveSection} />}
      {dashboardCreateOpen && <DashboardCreateDialog onClose={() => setDashboardCreateOpen(false)} onCreate={createDashboard} defaultVisibility={authUser?.role === 'view' ? 'private' : 'public'} />}
      {widgetDialog && <WidgetDialog
        onClose={() => setWidgetDialog(null)}
        onSave={saveWidget}
        widget={widgetDialog.id ? widgetDialog : null}
        sectionId={widgetDialog.sectionId}
        sectionKind={widgetDialog.sectionKind || layout.sections.find((section) => section.id === widgetDialog.sectionId)?.kind}
        sections={layout.sections}
        dashboardType={layout.type || 'general'}
        upsDevices={dashboard.ups}
      />}
      {connectionDialog && <ConnectionTrafficDialog
        connection={connectionDialog}
        onClose={() => setConnectionDialog(null)}
        onSave={({ trafficItems, healthyColor, edgeStyle }) => {
          setLayout((current) => ({
            ...current,
            connections: current.connections.map((connection) => {
              if (connection.id !== connectionDialog.id) return connection
              const next = { ...connection, healthyColor, edgeStyle }
              if (Object.keys(trafficItems).length) next.trafficItems = trafficItems
              else delete next.trafficItems
              delete next.trafficItem
              return next
            }),
          }))
          setConnectionDialog(null)
        }}
      />}
      {confirmation && <ConfirmDialog title={confirmation.title} message={confirmation.message} confirmLabel={confirmation.confirmLabel} onCancel={() => setConfirmation(null)} onConfirm={() => {
        const action = confirmation.onConfirm
        setConfirmation(null)
        action()
      }} />}
      {importSource && <ImportDialog source={importSource} busy={backupBusy} onCancel={() => setImportSource(null)} onImport={confirmImport} />}
    </div>
  )
}

export default App
