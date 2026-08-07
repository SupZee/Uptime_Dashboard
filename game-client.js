// ===== GameClient =====
// Client-side replacement for server.py's game API polling + build_telemetry()/
// build_save_data()/build_ops(). Runs directly in the browser against the local
// game API (127.0.0.1:9875) -- nothing besides the game itself needs to run on
// the game PC for this. The browser asks once, on the first request, via
// Private Network Access for permission to access the local network.
//
// 1:1 port of the Python logic from server.py (_poll_fast/_poll_medium/_poll_slow,
// _build_*, build_ops/build_telemetry/build_save_data) -- field names and structure
// deliberately kept identical so app.js keeps working unchanged.
(function (global) {
  'use strict';

  function gameApiBase() {
    try {
      return localStorage.getItem('uptime-game-api-base') || 'http://127.0.0.1:9875';
    } catch (e) { return 'http://127.0.0.1:9875'; }
  }

  // ── HTTP client for the game API ────────────────────────────────────────
  async function apiGet(path, params, timeoutMs) {
    let url = gameApiBase() + path;
    if (params) url += '?' + new URLSearchParams(params).toString();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || 2500);
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
      if (!res.ok) return null;
      return await res.json();
    } catch (e) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function apiGetAll(path, pageSize, timeoutMs, maxPages) {
    pageSize = pageSize || 200; maxPages = maxPages || 60;
    const items = [];
    let offset = 0;
    for (let i = 0; i < maxPages; i++) {
      const d = await apiGet(path, { offset, limit: pageSize }, timeoutMs || 3000);
      if (!d || !Array.isArray(d.items)) break;
      const got = d.items;
      items.push(...got);
      const total = (typeof d.total === 'number') ? d.total : items.length;
      offset += got.length;
      if (!got.length || offset >= total) break;
    }
    return items;
  }

  function flt(v, def) {
    def = def === undefined ? 0.0 : def;
    if (v === null || v === undefined) return def;
    const f = Number(v);
    if (Number.isNaN(f)) return def;
    return Math.abs(f) < 1e100 ? f : def;
  }
  const arr = v => Array.isArray(v) ? v : [];
  const obj = v => (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};

  // ── In-memory snapshot + ring-buffer history (sparklines) ──────────────
  const HIST_MAXLEN = 300; // ~5 minutes at 1Hz

  const _snap = {
    connected: false, last_ok_ts: 0,
    world: null, diagnostics: null,
    customers: [], hosts: [], racks: [], switches: [], gateways: [], appliances: [],
    cables: [], segments: [], subnets: [], patch_panels: [], host_pools: [],
    incidents_active: [], incidents_resolved: [], prospects: [], services: [],
    quests: [], staff: [], work_orders: [], events: [], azs: [], regions: [],
  };

  const _hist = new Map(); // path -> {samples: [], unit}

  function _push(path, value, unit) {
    if (value === null || value === undefined) return;
    let s = _hist.get(path);
    if (!s) { s = { samples: [], unit: unit || '' }; _hist.set(path, s); }
    s.samples.push(value);
    if (s.samples.length > HIST_MAXLEN) s.samples.shift();
    s.unit = unit || '';
  }

  const FAST_INTERVAL_MS = 1000;
  const MEDIUM_INTERVAL_S = 3.0;
  const SLOW_INTERVAL_S = 8.0;
  const HISTORY_INTERVAL_S = 60.0; // how often curated KPIs + events get pushed to the backend

  // Must match HISTORY_METRIC_KEYS in server.py / HISTORY_METRICS in app.js 1:1.
  const HISTORY_METRIC_KEYS = [
    'fleet:cash_dollars', 'fleet:reputation_pct', 'fleet:customer_count',
    'fleet:total_rps', 'fleet:power_draw_w', 'fleet:utilization_pct',
    'fleet:uplink_capacity_gbps', 'fleet:heat_load_w', 'fleet:active_ddos_gbps',
  ];

  async function _pollFast() {
    const world = await apiGet('/api/v1/world');
    if (world === null) { _snap.connected = false; return false; }
    const [customers, incidents_active, prospects, services] = await Promise.all([
      apiGetAll('/api/v1/customers'), apiGetAll('/api/v1/incidents'),
      apiGetAll('/api/v1/prospects'), apiGetAll('/api/v1/services'),
    ]);

    const now = Date.now() / 1000;
    const tb = obj(world.topbar);
    const total_rps = customers.reduce((s, c) => s + flt(c.rps), 0);
    _push('fleet:total_rps', Math.round(total_rps * 1000) / 1000, 'RPS');
    _push('fleet:uplink_capacity_gbps', flt(tb.uplink_capacity_total_gbps), 'Gbps');
    _push('fleet:heat_load_w', flt(tb.heat_load_w), 'W');
    _push('fleet:active_ddos_gbps', flt(tb.active_ddos_gbps), 'Gbps');
    _push('fleet:cash_dollars', flt(tb.cash_dollars), '$');
    _push('fleet:reputation_pct', flt(tb.reputation) * 100, '%');
    _push('fleet:customer_count', flt(tb.customer_count), '');

    for (const c of customers) {
      const cid = c.id;
      if (cid === null || cid === undefined) continue;
      _push(`customer:${cid}:rps`, flt(c.rps), 'RPS');
      _push(`customer:${cid}:p50_ms`, flt(c.p50_latency_ms), 'ms');
      _push(`customer:${cid}:p99_ms`, flt(c.p99_latency_ms), 'ms');
      _push(`customer:${cid}:egress_gbps`, flt(c.egress_gbps), 'Gbps');
      _push(`customer:${cid}:ingress_gbps`, flt(c.ingress_gbps), 'Gbps');
      _push(`customer:${cid}:minute_uptime_pct`, flt(c.availability_pct, 100.0), '%');
      _push(`customer:${cid}:failed_per_sec`, flt(c.failed_last_hour) / 3600.0, '');
    }

    _snap.connected = true; _snap.last_ok_ts = now;
    _snap.world = world; _snap.customers = customers;
    _snap.incidents_active = incidents_active; _snap.prospects = prospects;
    _snap.services = services;
    return true;
  }

  async function _pollMedium() {
    const [hosts, racks, switches, gateways, appliances, cables, segments, subnets,
      patch_panels, host_pools, azs, regions] = await Promise.all([
      apiGetAll('/api/v1/hosts'), apiGetAll('/api/v1/racks'),
      apiGetAll('/api/v1/network/switches'), apiGetAll('/api/v1/network/gateways'),
      apiGetAll('/api/v1/network/appliances'), apiGetAll('/api/v1/network/cables'),
      apiGetAll('/api/v1/network/segments'), apiGetAll('/api/v1/network/subnets'),
      apiGetAll('/api/v1/network/patch-panels'), apiGetAll('/api/v1/host-pools'),
      apiGetAll('/api/v1/azs'), apiGetAll('/api/v1/regions'),
    ]);

    for (const h of hosts) {
      const hid = h.id; if (hid === null || hid === undefined) continue;
      _push(`host:${hid}:egress_gbps`, flt(h.egress_gbps), 'Gbps');
      _push(`host:${hid}:ingress_gbps`, flt(h.ingress_gbps), 'Gbps');
      _push(`host:${hid}:cpu_pct`, flt(h.cpu_requested_pct) * 100, '%');
      _push(`host:${hid}:mem_pct`, flt(h.mem_requested_pct) * 100, '%');
    }
    for (const s of switches) {
      const sid = s.id; if (sid === null || sid === undefined) continue;
      _push(`switch:${sid}:egress_gbps`, flt(s.egress_gbps), 'Gbps');
      _push(`switch:${sid}:ingress_gbps`, flt(s.ingress_gbps), 'Gbps');
      const fcap = flt(s.fabric_capacity_gbps);
      _push(`switch:${sid}:fabric_pct`, fcap ? flt(s.fabric_load_gbps) / fcap * 100 : 0.0, '%');
    }
    for (const g of gateways) {
      const gid = g.id; if (gid === null || gid === undefined) continue;
      _push(`gateway:${gid}:egress_gbps`, flt(g.egress_gbps), 'Gbps');
      _push(`gateway:${gid}:ingress_gbps`, flt(g.ingress_gbps), 'Gbps');
      const gcap = flt(g.fabric_capacity_gbps);
      _push(`gateway:${gid}:fabric_pct`, gcap ? flt(g.fabric_load_gbps) / gcap * 100 : 0.0, '%');
    }
    for (const a of appliances) {
      const aid = a.id; if (aid === null || aid === undefined) continue;
      _push(`appliance:${aid}:egress_gbps`, flt(a.egress_gbps), 'Gbps');
      _push(`appliance:${aid}:ingress_gbps`, flt(a.ingress_gbps), 'Gbps');
      const acap = flt(a.fabric_capacity_gbps);
      _push(`appliance:${aid}:fabric_pct`, acap ? flt(a.fabric_load_gbps) / acap * 100 : 0.0, '%');
    }
    for (const r of racks) {
      const rid = r.id; if (rid === null || rid === undefined) continue;
      const power_pct = flt(obj(r.visual).power_pct) * 100;
      _push(`rack:${rid}:power_pct`, power_pct, '%');
    }
    _push('fleet:power_draw_w', Math.round(racks.reduce((s, r) => s + flt(r.power_draw_w), 0) * 10) / 10, 'W');
    for (const az of azs) {
      const aid = az.id; if (aid === null || aid === undefined) continue;
      _push(`az:${aid}:host_count`, flt(az.host_count), '');
    }
    for (const rg of regions) {
      const rgid = rg.id; if (rgid === null || rgid === undefined) continue;
      _push(`region:${rgid}:backbone_load_gbps`, flt(rg.backbone_load_gbps), 'Gbps');
    }

    Object.assign(_snap, { hosts, racks, switches, gateways, appliances, cables,
      segments, subnets, patch_panels, host_pools, azs, regions });
  }

  async function _pollSlow() {
    const [diagnostics, incidents_resolved, quests, staff, work_orders, eventsRes] = await Promise.all([
      apiGet('/api/v1/diagnostics'), apiGetAll('/api/v1/incidents/resolved'),
      apiGetAll('/api/v1/quests'), apiGetAll('/api/v1/staff'), apiGetAll('/api/v1/work-orders'),
      apiGet('/api/v1/events', { limit: 150 }),
    ]);

    const cap = obj(obj(diagnostics).capacity);
    if (Array.isArray(cap.revenue_minute)) {
      const s = { samples: cap.revenue_minute.slice(-HIST_MAXLEN), unit: '$' };
      _hist.set('fleet:revenue_per_min@minute', s);
    }
    if (Array.isArray(cap.cost_minute)) {
      const s = { samples: cap.cost_minute.slice(-HIST_MAXLEN), unit: '$' };
      _hist.set('fleet:cost_per_min@minute', s);
    }
    let util_pct = null;
    if (cap.total_vcpu_milli) {
      const used = flt(cap.total_vcpu_milli) - flt(cap.free_vcpu_milli);
      util_pct = used / flt(cap.total_vcpu_milli, 1.0) * 100.0;
    }
    _push('fleet:utilization_pct', util_pct, '%');

    _snap.diagnostics = diagnostics;
    _snap.incidents_resolved = incidents_resolved || [];
    _snap.quests = quests; _snap.staff = staff; _snap.work_orders = work_orders;
    _snap.events = arr(obj(eventsRes).items);
  }

  function snapshot() { return _snap; }

  // ── Persistent history: push curated KPIs + events to the remote backend
  // periodically (replaces server.py's _poll_history() -> SQLite directly) ─
  async function _pushHistory() {
    const now = Math.floor(Date.now() / 1000);
    const entries = [];
    for (const key of HISTORY_METRIC_KEYS) {
      const s = _hist.get(key);
      if (s && s.samples.length) entries.push({ key, value: s.samples[s.samples.length - 1] });
    }
    const events = _snap.events || [];
    try {
      await fetch('./metric_history', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ts: now, entries, events }),
      });
    } catch (e) { /* backend reachability is optional -- not a hard error for the dashboard */ }
  }

  // ── Poll-Loop ────────────────────────────────────────────────────────
  let _lastMedium = 0, _lastSlow = 0, _lastHistory = 0;
  async function _tick() {
    let ok = false;
    try { ok = await _pollFast(); } catch (e) { console.error('[GameClient] pollFast', e); }
    if (ok) {
      const t0 = Date.now() / 1000;
      try {
        if (t0 - _lastMedium >= MEDIUM_INTERVAL_S) { await _pollMedium(); _lastMedium = t0; }
        if (t0 - _lastSlow >= SLOW_INTERVAL_S) { await _pollSlow(); _lastSlow = t0; }
        if (t0 - _lastHistory >= HISTORY_INTERVAL_S) { await _pushHistory(); _lastHistory = t0; }
      } catch (e) { console.error('[GameClient] pollMedium/Slow/History', e); }
    }
  }

  function startPolling() {
    _tick();
    setInterval(_tick, FAST_INTERVAL_MS);
  }

  // ═════════════════════════════════════════════════════════════════════
  // build_ops / build_telemetry / build_save_data -- 1:1 port of the
  // like-named functions from server.py.
  // ═════════════════════════════════════════════════════════════════════
  function _metricsFromHist() {
    const metrics = {};
    for (const [path, s] of _hist) {
      if (!s.samples.length) continue;
      metrics[path] = { path, scale: 'RawUnit', unit: s.unit, samples_u16: s.samples.slice() };
    }
    return metrics;
  }

  function buildOps() {
    const snap = snapshot();
    if (!snap.connected) return {};
    const world = obj(snap.world), tb = obj(world.topbar), diag = obj(snap.diagnostics);
    const cap = obj(diag.capacity);
    const hosts = snap.hosts, switches = snap.switches, gateways = snap.gateways;
    const appliances = snap.appliances, racks = snap.racks, customers = snap.customers, cables = snap.cables;

    const nameKind = (kind, o) => ({ name: o.display_name || '?', kind,
      egress_gbps: flt(o.egress_gbps), ingress_gbps: flt(o.ingress_gbps) });
    const top_traffic = [...hosts.map(h => nameKind('Host', h)), ...switches.map(s => nameKind('Switch', s)),
      ...gateways.map(g => nameKind('Gateway', g))]
      .sort((a, b) => b.egress_gbps - a.egress_gbps).slice(0, 15);

    const busy_links = [];
    for (const [kind, entities] of [['Host', hosts], ['Switch', switches], ['Gateway', gateways], ['Appliance', appliances]]) {
      for (const e of entities) {
        for (const p of arr(e.ports)) {
          const capv = flt(p.link_capacity_gbps);
          if (!capv) continue;
          const load = Math.max(flt(p.gbps_tx), flt(p.gbps_rx));
          const pct = load / capv * 100;
          if (pct > 30) busy_links.push({ name: e.display_name || '?', kind, load_gbps: load,
            capacity_gbps: capv, pct, saturated: pct > 90 });
        }
      }
    }
    busy_links.sort((a, b) => b.pct - a.pct);

    const failed_cables = cables.filter(c => c.is_failed).length;

    const services = {};
    for (const s of snap.services) {
      const tag = s.class_tag || '?';
      const host_ids = new Set(arr(s.control_plane_host_ids));
      const svc_hosts = hosts.filter(h => arr(h.service_classes).includes(tag) || host_ids.has(h.id));
      const svc_custs = customers.filter(c => arr(c.service_kinds).includes(tag));
      services[tag] = {
        tenants: svc_custs.length, host_count: svc_hosts.length || s.serving_hosts || 0,
        overloaded: !!s.overloaded, degraded: !!s.degraded,
        hosts: svc_hosts.slice(0, 30).map(h => ({ name: h.display_name || '?', sku: h.sku_name || '',
          cpu_pct: flt(h.cpu_requested_pct, 0.0), egress_gbps: flt(h.egress_gbps) })),
        customers: svc_custs.slice(0, 30).map(c => ({ name: c.name || '?', tier: c.tier || '',
          revenue_hr: flt(c.revenue_last_hour_dollars, 0.0) })),
      };
    }

    const pools_map = new Map();
    for (const h of hosts) {
      const pid = h.pool_id || 0;
      if (!pools_map.has(pid)) pools_map.set(pid, { name: `Pool ${pid}`, hosts: 0, _cpu: 0, serves: new Set() });
      const p = pools_map.get(pid);
      p.hosts += 1; p._cpu += flt(h.cpu_requested_pct, 0.0);
      for (const sc of arr(h.service_classes)) p.serves.add(sc);
    }
    const isolation_pools = [...pools_map.values()].map(p => ({ name: p.name, hosts: p.hosts,
      cpu_pct: p.hosts ? p._cpu / p.hosts : 0.0, serves: [...p.serves].sort() }));

    const open_incidents = snap.incidents_active;
    const resolved = snap.incidents_resolved;
    const durations = resolved.map(i => flt(i.duration_seconds, 0.0)).filter(d => d);
    const mttr_min = durations.length ? (durations.reduce((s, d) => s + d, 0) / durations.length / 60.0) : null;
    const avail_list = customers.map(c => flt(c.availability_pct, 100.0));
    const avail_avg = avail_list.length ? (avail_list.reduce((s, v) => s + v, 0) / avail_list.length) : null;

    const attack = obj(diag.active_attack);
    const total_draw_w = racks.reduce((s, r) => s + flt(r.power_draw_w), 0);
    const total_budget_w = racks.reduce((s, r) => s + (parseInt(r.power_budget_w) || 0), 0);

    return {
      map: { live: true, node_count: hosts.length + switches.length + gateways.length + appliances.length },
      network: {
        egress_gbps: flt(tb.uplink_egress_gbps), ingress_gbps: flt(hosts.reduce((s, h) => s + flt(h.ingress_gbps), 0)),
        uplink_egress_gbps: flt(tb.uplink_egress_gbps), uplink_capacity_gbps: flt(tb.uplink_capacity_total_gbps),
        switch_count: switches.length, failed_cables, busy_links: busy_links.slice(0, 20), top_traffic,
      },
      connectivity: {
        status: gateways.length ? 'Online' : 'Offline',
        wan_capacity_gbps: flt(tb.uplink_capacity_total_gbps), wan_used_gbps: flt(tb.uplink_egress_gbps),
        monthly_cost: gateways.reduce((s, g) => s + flt(g.monthly_opex_dollars), 0),
        lines: gateways.map(g => ({ name: g.display_name || '?', edd: '',
          used_gbps: flt(g.wan_egress_gbps !== undefined ? g.wan_egress_gbps : g.egress_gbps),
          capacity_gbps: flt(g.throttled_capacity_gbps !== undefined ? g.throttled_capacity_gbps : g.fabric_capacity_gbps),
          status: g.fabric_saturated ? 'Saturated' : ((g.powered === undefined || g.powered) ? 'OK' : 'Down') })),
      },
      services,
      capacity: {
        total_rack_u: parseInt(cap.total_rack_u) || 0, free_rack_u: parseInt(cap.free_rack_u) || 0,
        free_power_w: flt(cap.free_power_w), free_uplink_gbps: flt(cap.free_uplink_capacity_gbps),
        free_public_ips: parseInt(cap.free_public_ips) || 0,
        free_vcpu: flt(cap.free_vcpu_milli) / 1000.0, total_vcpu: flt(cap.total_vcpu_milli) / 1000.0,
        free_mem_gb: flt(cap.free_mem_mb) / 1024.0, total_mem_gb: flt(cap.total_mem_mb) / 1024.0,
        free_ssd_gb: flt(cap.free_ssd_gb), total_ssd_gb: flt(cap.total_ssd_gb),
        unplaceable_vm_count: parseInt(cap.unplaceable_vm_count) || 0,
      },
      isolation: { pools: isolation_pools },
      power: {
        budget_w: total_budget_w, draw_w: total_draw_w,
        cooling_capacity_w: flt(tb.cooling_capacity_w), heat_load_w: flt(tb.heat_load_w),
        powered_hosts: hosts.filter(h => h.powered === undefined || h.powered).length, total_hosts: hosts.length,
        racks: racks.map(r => {
          const draw = parseInt(r.power_draw_w) || 0, budget = parseInt(r.power_budget_w) || 1;
          return { name: r.name || '?', draw_w: draw, budget_w: budget, pct: draw / budget * 100 };
        }),
      },
      reliability: {
        availability_pct_avg: avail_avg, open_incidents: open_incidents.length, mttr_min,
        anti_affinity: true, reserved_headroom_pct: 0, replication_factor: 1, durability: '',
        auto_failover: true, staff_auto_evacuate: false,
        unplaceable_vm_count: parseInt(cap.unplaceable_vm_count) || 0,
        service_planes: arr(diag.service_planes).map(sp => ({ label: sp.label || '?',
          overloaded: !!sp.overloaded, degraded: !!sp.degraded })),
      },
      security: {
        active: !!attack.active, siem_active: true, storage_used_tb: 0.0, storage_capacity_tb: 0.0,
        summary: attack.summary || '', per_class: arr(attack.per_class),
      },
    };
  }

  function buildTelemetry() {
    const snap = snapshot();
    const connected = !!snap.connected;
    const customers_live = connected ? snap.customers.slice() : [];
    let prospects_live_ids = null, incidents_live_ids = null;
    if (connected) {
      prospects_live_ids = snap.prospects.map(p => p.id);
      incidents_live_ids = snap.incidents_active.map(i => i.id);
    }
    return {
      ts: connected ? (Date.now() / 1000) : (snap.last_ok_ts || 0),
      connected,
      ops: buildOps(),
      metrics: _metricsFromHist(),
      customers_live,
      prospects_live_ids, incidents_live_ids,
    };
  }

  const SVC_SHORT = { vm: 'VM', fn: 'FN', db: 'DB', obj: 'OBJ', lb: 'LB', k8s: 'K8s', cdn: 'CDN' };
  const SYMPTOM_LABELS = {
    Unprovisionable: 'unprovisionable', ServiceDegraded: 'service degraded',
    CustomerUnservable: 'customer unservable', Unreachable: 'unreachable',
    CapacityExhausted: 'capacity exhausted', PowerLoss: 'power loss',
    Overheating: 'overheating', NetworkPartition: 'network partition', SlaBreach: 'SLA breach',
  };

  function _buildCustomers(customers) {
    const out = customers.map(c => ({
      id: c.id, name: c.name || '?', archetype: c.archetype || '', tier: c.tier || '',
      services: arr(c.service_kinds).map(k => SVC_SHORT[k] || k),
      contract_type: 'OnDemand', contract_discount_pct: 0.0, contract_remaining_s: null,
      contract_prepaid_revenue: 0.0, compliance: c.compliance_required || 'None',
      multi_az: !!c.requires_multi_az, dedicated_hosts: !!c.requires_dedicated_hosts,
      redundancy: '', spread_compromise: 'None', lifecycle: c.lifecycle || 'Active',
      health: flt(c.health, 1.0), price_multiplier: 1.0, on_probation: !!c.on_probation,
      sla_credits: Math.round(flt(c.sla_credits_dollars, 0)), over_spend_cap: false, breached: !!c.breached,
      rps: flt(c.rps, 0.0), egress_gbps: flt(c.egress_gbps, 0.0), ingress_gbps: flt(c.ingress_gbps, 0.0),
      recent_availability: flt(c.availability_pct, 100.0) / 100.0,
      outage_minutes: flt(c.sla_period_seconds_over_latency, 0.0) / 60.0,
      baseline_p99_ms: flt(c.sla_p99_budget_ms, 0.0), monthly_spend_cap: 0.0,
      lifetime_revenue: flt(c.revenue_total_dollars, 0.0), last_hour_revenue: flt(c.revenue_last_hour_dollars, 0.0),
      monthly_revenue: flt(c.margin_revenue_dollars, 0.0),
      satisfaction: flt(c.satisfaction, 0.0), satisfaction_label: c.satisfaction_label || '',
      p50_latency_ms: flt(c.p50_latency_ms, 0.0), p99_latency_ms: flt(c.p99_latency_ms, 0.0),
      p99_recent_ms: flt(c.p99_recent_ms, 0.0), cpu_load_pct: flt(c.cpu_load_pct, 0.0),
      vm_count: parseInt(c.vm_count) || 0, vm_distinct_hosts: parseInt(c.vm_distinct_hosts) || 0,
      stranded_vm_count: parseInt(c.stranded_vm_count) || 0, margin_dollars: flt(c.margin_dollars, 0.0),
      margin_cost_dollars: flt(c.margin_cost_dollars, 0.0),
      cost_infrastructure_dollars: flt(c.cost_infrastructure_dollars, 0.0),
      cost_transit_dollars: flt(c.cost_transit_dollars, 0.0), eviction_fee_dollars: flt(c.eviction_fee_dollars, 0.0),
      under_attack: !!c.under_attack, in_latency_spike: !!c.in_latency_spike,
      failed_last_hour: parseInt(c.failed_last_hour) || 0,
      failed_requests_lifetime: parseInt(c.failed_requests_lifetime) || 0,
      total_requests_lifetime: parseInt(c.total_requests_lifetime) || 0,
      requires_gpu: !!c.requires_gpu, requires_fault_isolation: !!c.requires_fault_isolation,
      services_detail: arr(c.services), service_margins: arr(c.service_margins),
    }));
    out.sort((a, b) => b.lifetime_revenue - a.lifetime_revenue);
    return out;
  }

  function _incidentRow(inc, status, custNameById) {
    const affected_ids = inc.affected_customer_ids || inc.affected_customers || [];
    let kind = inc.kind || inc.symptom_kind || inc.symptom || '?';
    if (kind && typeof kind === 'object') { const ks = Object.keys(kind); kind = ks.length ? ks[0] : '?'; }
    const what = inc.summary || inc.description || SYMPTOM_LABELS[String(kind)] || String(kind);
    return {
      id: inc.id, what, status,
      started_at_s: inc.started_at_ns ? flt(inc.started_at_ns) / 1e9 : null,
      resolved_at_s: inc.resolved_at_ns ? flt(inc.resolved_at_ns) / 1e9 : null,
      duration_s: flt(inc.duration_seconds, 0.0),
      affected_count: Array.isArray(affected_ids) ? affected_ids.length : (parseInt(inc.affected_count) || 0),
      affected_names: arr(affected_ids).slice(0, 5).map(cid => custNameById.get(cid) || `#${cid}`),
      affected_ids: arr(affected_ids).slice(0, 20),
      revenue_at_risk_per_hour: flt(inc.revenue_at_risk_per_hour_dollars !== undefined ? inc.revenue_at_risk_per_hour_dollars : inc.revenue_at_risk_per_hour, 0.0),
      max_sla_tier: inc.max_sla_tier_affected || '', redundancy_promise_broken: !!inc.redundancy_promise_broken,
      causes: arr(inc.causes), timeline: arr(inc.timeline),
      affected_host_total: parseInt(inc.affected_host_total) || 0, severity: inc.severity || '',
    };
  }

  function _buildIncidents(incidents_active, incidents_resolved, custNameById) {
    let rows = incidents_active.map(i => _incidentRow(i, 'OPEN', custNameById));
    rows = rows.concat(incidents_resolved.map(i => _incidentRow(i, 'RESOLVED', custNameById)));
    rows.sort((a, b) => {
      const oa = a.status === 'OPEN' ? 0 : 1, ob = b.status === 'OPEN' ? 0 : 1;
      if (oa !== ob) return oa - ob;
      return (b.resolved_at_s || b.started_at_s || 0) - (a.resolved_at_s || a.started_at_s || 0);
    });
    return rows.slice(0, 30);
  }

  function _buildProspects(prospects) {
    const simTimeNs = flt((_snap.world && _snap.world.meta && _snap.world.meta.sim_time_ns) || 0);
    return prospects.map(p => ({
      id: p.id, name: p.name || '?', archetype: p.archetype || '', tier: p.tier || '',
      services: arr(p.service_kinds).map(k => SVC_SHORT[k] || k),
      signup_bonus: flt(p.signup_bonus_dollars, 0.0),
      expires_in_s: p.expires_at_ns ? (flt(p.expires_at_ns) - simTimeNs) / 1e9 : null,
      compliance_required: p.compliance_required || 'None',
      requires_multi_az: !!p.requires_multi_az, requires_private_segment: !!p.requires_private_segment,
      requires_dedicated_hosts: !!p.requires_dedicated_hosts, required_region: p.required_region ?? null,
      redundancy: '',
      vm_spec: {
        target_count: parseInt(p.initial_vm_count) || 0, vcpu: flt(p.vcpu_per_vm, 0),
        memory_mb: flt(p.memory_mb_per_vm, 0), block_gb: flt(p.block_gb_per_vm, 0),
        accelerator: null, rps_per_vm: 0.0,
      },
      fleet_free_vcpu: 0.0, fleet_free_mem_gb: 0.0, fleet_free_disk_tb: 0.0,
      best_host_free_vcpu: 0.0, best_host_free_mem_gb: 0.0, best_host_free_disk_tb: 0.0,
      can_serve_now: p.fit_can_serve_now === undefined ? true : !!p.fit_can_serve_now,
      reservation_discount_pct: 0.0, reservation_term_months: 0,
      estimated_monthly_revenue: flt(p.estimated_monthly_revenue_dollars, 0.0),
      fit_recommendation: p.fit_recommendation || '', fit_over_capacity: !!p.fit_over_capacity,
      fit_oversubscribed: !!p.fit_oversubscribed, requires_gpu: !!p.requires_gpu,
    }));
  }

  function _normPorts(ports) {
    return arr(ports).map(p => ({ port_id: p.port_id, index: p.index, label: p.label,
      media: p.media, state: p.state, link_capacity_gbps: p.link_capacity_gbps,
      gbps_tx: flt(p.gbps_tx), gbps_rx: flt(p.gbps_rx), connected: !!p.peer }));
  }

  function _deviceCommon(kind, d, rackNameById) {
    const rack_id = d.rack_id ?? null;
    return {
      kind, id: d.id, name: d.display_name || `${kind} #${d.id}`,
      sku_name: d.sku_name || '', rack_id,
      rack_name: rack_id !== null ? (rackNameById.get(rack_id) || `Rack #${rack_id}`) : '-',
      start_u: d.start_u, u_size: parseInt(d.u_size) || 1, az_id: d.az_id,
      powered: d.powered === undefined ? true : !!d.powered,
      age_hours: d.age_hours, mtbf_hours: d.mtbf_hours, power_on_hours: d.power_on_hours,
      power_feeds: d.power_feeds, condition_pct: d.condition_pct, resale_dollars: flt(d.resale_dollars, 0.0),
      egress_gbps: flt(d.egress_gbps), ingress_gbps: flt(d.ingress_gbps), ports: _normPorts(d.ports),
    };
  }
  const _kpi = (label, value, sub, color) => ({ label, value, sub, color });
  const _load = (label, pct, color) => ({ label, pct: Math.round(Math.max(0, Math.min(100, flt(pct))) * 10) / 10, color });

  function _buildDevicesFull(hosts, switches, gateways, appliances, customers, rackNameById) {
    const custById = new Map(customers.map(c => [c.id, c]));
    const out = [];

    for (const h of hosts) {
      const dev = _deviceCommon('Host', h, rackNameById);
      const served = arr(h.served_customer_ids);
      const tenants = [];
      for (const cid of served) {
        const c = custById.get(cid); if (!c) continue;
        tenants.push({ id: cid, name: c.name || '?', tier: c.tier || '',
          service_kinds: arr(c.service_kinds), services_detail: arr(c.services),
          cpu_load_pct: flt(c.cpu_load_pct, 0.0), rps: flt(c.rps, 0.0), health: flt(c.health, 1.0) });
      }
      const cpu_pct = flt(h.cpu_requested_pct) * 100, mem_pct = flt(h.mem_requested_pct) * 100, ssd_pct = flt(h.ssd_used_pct) * 100;
      Object.assign(dev, {
        online: h.online === undefined ? true : !!h.online, arch: h.arch || '',
        physical_vcpu: parseInt(h.physical_vcpu) || 0, contention_state: h.contention_state || 'healthy',
        cpu_requested_pct: cpu_pct, mem_requested_pct: mem_pct, ssd_used_pct: ssd_pct,
        free_mem_mb: flt(h.free_mem_mb), free_ssd_gb: flt(h.free_ssd_gb),
        free_vcpu_milli: flt(h.free_vcpu_milli), allocated_millivcpu: flt(h.allocated_millivcpu),
        overcommit_target: flt(h.overcommit_target, 1.0), overcommit_max: flt(h.overcommit_max, 1.0),
        iops_actual: parseInt(h.iops_actual) || 0, iops_capacity: parseInt(h.iops_capacity) || 0,
        vm_count: parseInt(h.vm_count) || 0, stranded_vm_count: parseInt(h.stranded_vm_count) || 0,
        nic_count: parseInt(h.nic_count) || 0, nic_modules_installed: parseInt(h.nic_modules_installed) || 0,
        monthly_cost_dollars: flt(h.monthly_cost_total_dollars, 0.0), inv_status: h.inv_status || '',
        service_classes: arr(h.service_classes), served_customer_ids: served, tenants,
        kpis: [
          _kpi('CPU', `${cpu_pct.toFixed(1)}%`, `${parseInt(h.physical_vcpu) || 0} vCPU`, 'var(--red)'),
          _kpi('RAM', `${mem_pct.toFixed(1)}%`, `${(flt(h.free_mem_mb) / 1024).toFixed(0)} GB free`, 'var(--violet)'),
          _kpi('STORAGE', `${ssd_pct.toFixed(1)}%`, `${flt(h.free_ssd_gb).toLocaleString()} GB free`, 'var(--amber)'),
          _kpi('IOPS', (parseInt(h.iops_actual) || 0).toLocaleString(), `/ ${(parseInt(h.iops_capacity) || 0).toLocaleString()}`, 'var(--cyan)'),
        ],
        loads: [_load('CPU', cpu_pct, 'var(--red)'), _load('Memory', mem_pct, 'var(--violet)'), _load('Storage', ssd_pct, 'var(--amber)')],
        graphs: [
          { label: 'Network Throughput', tx_path: `host:${h.id}:egress_gbps`, rx_path: `host:${h.id}:ingress_gbps`, unit: 'Gbps', color: 'var(--cyan)' },
          { label: 'CPU Live Demand', path: `host:${h.id}:cpu_pct`, unit: '%', color: 'var(--red)' },
          { label: 'Memory Allocation', path: `host:${h.id}:mem_pct`, unit: '%', color: 'var(--violet)' },
        ],
      });
      out.push(dev);
    }

    for (const s of switches) {
      const dev = _deviceCommon('Switch', s, rackNameById);
      const fcap = flt(s.fabric_capacity_gbps);
      const fabric_pct = fcap ? flt(s.fabric_load_gbps) / fcap * 100 : 0.0;
      const used_ports = arr(s.ports).filter(p => p.peer).length;
      const port_count = parseInt(s.port_count) || 0;
      Object.assign(dev, {
        online: s.powered === undefined ? true : !!s.powered, role: s.role || '',
        port_count, used_ports, port_capacity_gbps: flt(s.port_capacity_gbps), uplink_capacity_gbps: flt(s.uplink_capacity_gbps),
        fabric_capacity_gbps: fcap, fabric_load_gbps: flt(s.fabric_load_gbps),
        saturated: !!s.saturated, broadcast_storm: !!s.broadcast_storm,
        monthly_cost_dollars: flt(s.monthly_opex_dollars, 0.0),
        kpis: [
          _kpi('FABRIC', `${fabric_pct.toFixed(1)}%`, `${fcap.toFixed(0)} Gbps cap`, 'var(--red)'),
          _kpi('PORTS', `${used_ports}/${port_count}`, `${flt(s.port_capacity_gbps).toFixed(0)} Gbps/Port`, 'var(--cyan)'),
          _kpi('UPLINK', `${flt(s.uplink_capacity_gbps).toFixed(0)}`, 'Gbps capacity', 'var(--violet)'),
          _kpi('OPEX', `$${flt(s.monthly_opex_dollars, 0).toFixed(0)}`, '/ month', 'var(--amber)'),
        ],
        loads: [_load('Fabric', fabric_pct, 'var(--red)'), _load('Ports used', port_count ? used_ports / port_count * 100 : 0, 'var(--cyan)')],
        graphs: [
          { label: 'Network Throughput', tx_path: `switch:${s.id}:egress_gbps`, rx_path: `switch:${s.id}:ingress_gbps`, unit: 'Gbps', color: 'var(--cyan)' },
          { label: 'Fabric Load', path: `switch:${s.id}:fabric_pct`, unit: '%', color: 'var(--red)' },
        ],
      });
      out.push(dev);
    }

    for (const g of gateways) {
      const dev = _deviceCommon('Gateway', g, rackNameById);
      const fcap = flt(g.fabric_capacity_gbps);
      const fabric_pct = fcap ? flt(g.fabric_load_gbps) / fcap * 100 : 0.0;
      const thr_cap = flt(g.throttled_capacity_gbps);
      const wan_pct = thr_cap ? flt(g.wan_egress_gbps !== undefined ? g.wan_egress_gbps : g.egress_gbps) / thr_cap * 100 : 0.0;
      Object.assign(dev, {
        online: g.powered === undefined ? true : !!g.powered, form: g.form || '',
        bgp_capable: !!g.bgp_capable, bgp_advertising: !!g.bgp_advertising, multi_az_capable: !!g.multi_az_capable,
        wan_egress_gbps: flt(g.wan_egress_gbps), wan_ingress_gbps: flt(g.wan_ingress_gbps),
        lan_egress_gbps: flt(g.lan_egress_gbps), lan_ingress_gbps: flt(g.lan_ingress_gbps),
        lan_port_count: parseInt(g.lan_port_count) || 0, wan_port_count: parseInt(g.wan_port_count) || 0,
        used_ports: parseInt(g.used_ports) || 0, throttled_capacity_gbps: thr_cap,
        fabric_capacity_gbps: fcap, fabric_load_gbps: flt(g.fabric_load_gbps),
        builtin_firewall_enabled: !!g.builtin_firewall_enabled, builtin_firewall: obj(g.builtin_firewall),
        threats: arr(g.threats), security_addons: arr(g.security_addons), wan_policy: g.wan_policy || '',
        monthly_cost_dollars: flt(g.monthly_opex_dollars, 0.0),
        kpis: [
          _kpi('FABRIC', `${fabric_pct.toFixed(1)}%`, `${fcap.toFixed(0)} Gbps cap`, 'var(--red)'),
          _kpi('WAN', `${wan_pct.toFixed(1)}%`, `${thr_cap.toFixed(0)} Gbps cap`, 'var(--cyan)'),
          _kpi('LAN PORTS', `${parseInt(g.used_ports) || 0}/${parseInt(g.lan_port_count) || 0}`, '', 'var(--violet)'),
          _kpi('OPEX', `$${flt(g.monthly_opex_dollars, 0).toFixed(0)}`, '/ month', 'var(--amber)'),
        ],
        loads: [_load('Fabric', fabric_pct, 'var(--red)'), _load('WAN', wan_pct, 'var(--cyan)')],
        graphs: [
          { label: 'WAN Throughput', tx_path: `gateway:${g.id}:egress_gbps`, rx_path: `gateway:${g.id}:ingress_gbps`, unit: 'Gbps', color: 'var(--cyan)' },
          { label: 'Fabric Load', path: `gateway:${g.id}:fabric_pct`, unit: '%', color: 'var(--red)' },
        ],
      });
      out.push(dev);
    }

    for (const a of appliances) {
      const dev = _deviceCommon('Appliance', a, rackNameById);
      const fcap = flt(a.fabric_capacity_gbps);
      const fabric_pct = fcap ? flt(a.fabric_load_gbps) / fcap * 100 : 0.0;
      const icap = flt(a.inspection_capacity_gbps);
      const insp_pct = icap ? flt(a.inspection_load_gbps) / icap * 100 : 0.0;
      Object.assign(dev, {
        online: a.powered === undefined ? true : !!a.powered, appliance_kind: a.appliance_kind || '',
        inspection_enabled: !!a.inspection_enabled, inspection_state: a.inspection_state || '',
        inspection_capacity_gbps: icap, inspection_load_gbps: flt(a.inspection_load_gbps),
        inspection_saturated: !!a.inspection_saturated,
        enabled_functions: arr(a.enabled_functions), owned_functions: arr(a.owned_functions),
        dropped_per_sec: flt(a.dropped_per_sec), events_per_sec: flt(a.events_per_sec),
        scrubbed_gbps: flt(a.scrubbed_gbps), threats: arr(a.threats), gateway_addon: !!a.gateway_addon,
        fabric_capacity_gbps: fcap, fabric_load_gbps: flt(a.fabric_load_gbps),
        monthly_cost_dollars: flt(a.monthly_opex_dollars, 0.0),
        kpis: [
          _kpi('FABRIC', `${fabric_pct.toFixed(1)}%`, `${fcap.toFixed(0)} Gbps cap`, 'var(--red)'),
          _kpi('INSPECTION', `${insp_pct.toFixed(1)}%`, `${icap.toFixed(0)} Gbps cap`, 'var(--cyan)'),
          _kpi('DROPPED', `${flt(a.dropped_per_sec).toFixed(1)}/s`, `${flt(a.events_per_sec).toFixed(1)} events/s`, 'var(--violet)'),
          _kpi('OPEX', `$${flt(a.monthly_opex_dollars, 0).toFixed(0)}`, '/ month', 'var(--amber)'),
        ],
        loads: [_load('Fabric', fabric_pct, 'var(--red)'), _load('Inspection', insp_pct, 'var(--cyan)')],
        graphs: [
          { label: 'Network Throughput', tx_path: `appliance:${a.id}:egress_gbps`, rx_path: `appliance:${a.id}:ingress_gbps`, unit: 'Gbps', color: 'var(--cyan)' },
          { label: 'Fabric Load', path: `appliance:${a.id}:fabric_pct`, unit: '%', color: 'var(--red)' },
        ],
      });
      out.push(dev);
    }

    return out;
  }

  function _buildRacks(racks, hosts, switches, gateways, appliances) {
    const hostsByRack = new Map();
    for (const h of hosts) {
      const rid = h.rack_id; if (rid === null || rid === undefined) continue;
      if (!hostsByRack.has(rid)) hostsByRack.set(rid, []);
      hostsByRack.get(rid).push(h);
    }
    const elevation = new Map();
    const elev = (rid, dev_id, name, kind, start_u, u_size, powered) => {
      if (rid === null || rid === undefined || start_u === null || start_u === undefined) return;
      if (!elevation.has(rid)) elevation.set(rid, []);
      elevation.get(rid).push({ id: dev_id, name, kind, start_u: parseInt(start_u), u_size: parseInt(u_size) || 1,
        powered: !!powered, in_maintenance: false, status_live: true });
    };
    for (const h of hosts) elev(h.rack_id, h.id, h.display_name || `Host #${h.id}`, 'Host', h.start_u, h.u_size ?? 2, h.powered === undefined ? true : h.powered);
    for (const s of switches) elev(s.rack_id, s.id, s.display_name || `Switch #${s.id}`, 'Switch', s.start_u, s.u_size ?? 1, s.powered === undefined ? true : s.powered);
    for (const g of gateways) elev(g.rack_id, g.id, g.display_name || `Gateway #${g.id}`, 'Gateway', g.start_u, g.u_size ?? 1, g.powered === undefined ? true : g.powered);
    for (const a of appliances) elev(a.rack_id, a.id, a.display_name || `Appliance #${a.id}`, 'Appliance', a.start_u, a.u_size ?? 1, a.powered === undefined ? true : a.powered);

    const out = racks.map(r => {
      const rid = r.id;
      const rhosts = hostsByRack.get(rid) || [];
      const capacity_u = parseInt(r.capacity_u) || 42;
      const devs = elevation.get(rid) || [];
      let u_used = rhosts.reduce((s, h) => s + (parseInt(h.u_size) || 2), 0);
      u_used += devs.filter(d => d.kind !== 'Host').reduce((s, d) => s + (parseInt(d.u_size) || 1), 0);
      return {
        id: rid, name: r.name || `Rack #${rid}`, az_id: r.az_id, capacity_u,
        power_budget_w: parseInt(r.power_budget_w) || 0, host_count: rhosts.length,
        hosts_down: rhosts.filter(h => !(h.online === undefined ? true : h.online)).length,
        hosts_contended: rhosts.filter(h => h.contention_state && h.contention_state !== 'healthy').length,
        egress_gbps: Math.round(rhosts.reduce((s, h) => s + flt(h.egress_gbps), 0) * 10000) / 10000,
        ingress_gbps: Math.round(rhosts.reduce((s, h) => s + flt(h.ingress_gbps), 0) * 10000) / 10000,
        vm_used_mb: 0, vm_used_vcpu: Math.round(rhosts.reduce((s, h) => s + flt(h.allocated_millivcpu), 0) / 1000.0 * 100) / 100,
        ssd_used_gb: 0, u_used_est: u_used,
        u_pct_est: capacity_u ? Math.round(Math.min(u_used / capacity_u * 100, 100) * 10) / 10 : 0,
        power_draw_w: parseInt(r.power_draw_w) || 0,
        power_pct: Math.round(flt(obj(r.visual).power_pct) * 100 * 10) / 10,
        devices: devs.slice().sort((a, b) => b.start_u - a.start_u),
        floor_slot: r.floor_slot, held: !!r.held, resale_dollars: flt(r.resale_dollars, 0.0),
      };
    });
    out.sort((a, b) => a.id - b.id);
    return out;
  }

  function _buildNetworkDevices(hosts, switches, gateways, appliances) {
    const ownerLookup = new Map(), portOwner = new Map(), rackNameById = new Map();
    const switch_loads = [], switch_details = {}, gw_loads = [];

    const register = (kind, entities, nameFn) => {
      for (const e of entities) {
        const eid = e.id, name = nameFn(e);
        ownerLookup.set(`${kind}:${eid}`, [name, e.rack_id]);
        for (const p of arr(e.ports)) {
          const pid = p.port_id; if (pid === null || pid === undefined) continue;
          const peer = obj(p.peer);
          let peer_pid = null, peer_kind = null;
          const peerKeys = Object.keys(peer);
          if (peerKeys.length) { peer_kind = peerKeys[0]; peer_pid = obj(peer[peer_kind]).port; }
          portOwner.set(pid, {
            owner_kind: kind, owner_id: eid, owner_name: name, rack_id: e.rack_id,
            index: p.index, kind: p.kind || 'Data', media: p.media, state: p.state,
            link_capacity_gbps: p.link_capacity_gbps, connected: !!peerKeys.length,
            gbps_tx: flt(p.gbps_tx), gbps_rx: flt(p.gbps_rx),
            peer_kind, peer_ref: peer_kind ? peer[peer_kind] : null,
          });
        }
      }
    };
    register('Host', hosts, h => h.display_name || `Host #${h.id}`);
    register('Switch', switches, s => s.display_name || `Switch #${s.id}`);
    register('Gateway', gateways, g => g.display_name || `Gateway #${g.id}`);
    register('Appliance', appliances, a => a.display_name || `Appliance #${a.id}`);

    for (const s of switches) {
      switch_loads.push({ name: s.display_name || '?', egress_gbps: flt(s.egress_gbps),
        ingress_gbps: flt(s.ingress_gbps), saturated: !!s.saturated });
      switch_details[String(s.id)] = {
        id: s.id, name: s.display_name || '?', sku_name: s.sku_name || '', role: s.role || '',
        switch_class: s.role || '', port_count: parseInt(s.port_count) || 0,
        port_capacity_gbps: flt(s.port_capacity_gbps), fabric_capacity_gbps: flt(s.fabric_capacity_gbps),
        power_w: 0, u_size: parseInt(s.u_size) || 1, psu_count: parseInt(s.power_feeds) || 0, fan_count: 0,
        rack_id: s.rack_id, egress_gbps: flt(s.egress_gbps), ingress_gbps: flt(s.ingress_gbps),
        fabric_load_gbps: flt(s.fabric_load_gbps), fabric_saturated: !!s.fabric_saturated,
        saturated: !!s.saturated, powered: s.powered === undefined ? true : !!s.powered,
        condition_pct: flt(s.condition_pct, 100), age_hours: parseInt(s.age_hours) || 0,
      };
    }
    switch_loads.sort((a, b) => b.egress_gbps - a.egress_gbps);

    for (const g of gateways) {
      gw_loads.push({ name: g.display_name || '?', egress_gbps: flt(g.egress_gbps),
        ingress_gbps: flt(g.ingress_gbps), saturated: !!g.fabric_saturated });
    }

    const port_map = {};
    for (const [pid, info] of portOwner) {
      const rack_id = info.rack_id;
      port_map[String(pid)] = {
        owner_kind: info.owner_kind, owner_id: info.owner_id, owner_name: info.owner_name,
        rack_id, rack_name: rack_id !== null && rack_id !== undefined ? (rackNameById.get(rack_id) || `Rack #${rack_id}`) : '-',
        index: info.index, kind: info.kind, media: info.media, state: info.state,
        link_capacity_gbps: info.link_capacity_gbps, connected: info.connected,
      };
    }

    return { switch_loads: switch_loads.slice(0, 20), switch_details, gw_loads: gw_loads.slice(0, 10), port_map };
  }

  function _buildTopology(hosts, switches, gateways, appliances, racks) {
    const rackNameById = new Map(racks.map(r => [r.id, r.name || `Rack #${r.id}`]));
    const entityLookup = new Map();
    const rackDevices = new Map();

    const register = (kind, entities, nameFn) => {
      for (const e of entities) {
        const eid = e.id, rack_id = e.rack_id;
        entityLookup.set(`${kind}:${eid}`, [nameFn(e), rack_id]);
        const ports = arr(e.ports);
        if (rack_id !== null && rack_id !== undefined) {
          if (!rackDevices.has(rack_id)) rackDevices.set(rack_id, new Map());
          const kdMap = rackDevices.get(rack_id);
          if (!kdMap.has(kind)) kdMap.set(kind, { count: 0, capacity_gbps: 0, media: {} });
          const kd = kdMap.get(kind);
          kd.count += 1;
          for (const p of ports) {
            const cap = flt(p.link_capacity_gbps), media = p.media || '?';
            kd.capacity_gbps += cap;
            kd.media[media] = (kd.media[media] || 0) + 1;
          }
        }
      }
    };
    register('Host', hosts, h => h.display_name || `Host #${h.id}`);
    register('Switch', switches, s => s.display_name || `Switch #${s.id}`);
    register('Gateway', gateways, g => g.display_name || `Gateway #${g.id}`);
    register('Appliance', appliances, a => a.display_name || `Appliance #${a.id}`);

    const PEER_ID_KEY = { SwitchPort: 'switch_id', HostPort: 'host_id', GatewayPort: 'gateway_id',
      AppliancePort: 'appliance_id', EddPort: 'edd_id', PatchPanelPort: 'panel_id' };
    const PEER_KIND = { SwitchPort: 'Switch', HostPort: 'Host', GatewayPort: 'Gateway', AppliancePort: 'Appliance' };

    const rackLinkAgg = new Map(), deviceNodes = new Map(), deviceEdges = new Map();
    const seenPairs = new Set();

    const visit = (kind, entities) => {
      for (const e of entities) {
        const eid = e.id;
        const [name, rack_id] = entityLookup.get(`${kind}:${eid}`) || [`${kind} #${eid}`, null];
        for (const p of arr(e.ports)) {
          const peer = obj(p.peer);
          const peerKeys = Object.keys(peer);
          if (!peerKeys.length) continue;
          const peerKindRaw = peerKeys[0];
          const peerKind = PEER_KIND[peerKindRaw];
          if (!peerKind) continue;
          const peerInfo = obj(peer[peerKindRaw]);
          const peerId = peerInfo[PEER_ID_KEY[peerKindRaw] || ''];
          if (peerId === null || peerId === undefined) continue;
          const pairKey = [kind, eid, p.index, '|', peerKind, peerId, peerInfo.port].join(':');
          const pairKeyRev = [peerKind, peerId, peerInfo.port, '|', kind, eid, p.index].join(':');
          if (seenPairs.has(pairKey) || seenPairs.has(pairKeyRev)) continue;
          seenPairs.add(pairKey);
          const [peerName, peerRack] = entityLookup.get(`${peerKind}:${peerId}`) || [`${peerKind} #${peerId}`, null];
          const cap = flt(p.link_capacity_gbps), media = p.media || '?';

          const nodeKeyA = `${kind}:${eid}`, nodeKeyB = `${peerKind}:${peerId}`;
          deviceNodes.set(nodeKeyA, { name, rack_id });
          deviceNodes.set(nodeKeyB, { name: peerName, rack_id: peerRack });
          const ekey = [nodeKeyA, nodeKeyB].sort().join('|');
          if (!deviceEdges.has(ekey)) deviceEdges.set(ekey, { a: nodeKeyA, b: nodeKeyB, count: 0, capacity_gbps: 0, media: {} });
          const ed = deviceEdges.get(ekey);
          ed.count += 1; ed.capacity_gbps += cap; ed.media[media] = (ed.media[media] || 0) + 1;

          if (rack_id !== null && rack_id !== undefined && peerRack !== null && peerRack !== undefined && rack_id !== peerRack) {
            const rkey = [rack_id, peerRack].sort((x, y) => x - y).join('|');
            if (!rackLinkAgg.has(rkey)) rackLinkAgg.set(rkey, { a: Math.min(rack_id, peerRack), b: Math.max(rack_id, peerRack), count: 0, capacity_gbps: 0, media: {} });
            const rl = rackLinkAgg.get(rkey);
            rl.count += 1; rl.capacity_gbps += cap; rl.media[media] = (rl.media[media] || 0) + 1;
          }
        }
      }
    };
    visit('Host', hosts); visit('Switch', switches); visit('Gateway', gateways); visit('Appliance', appliances);

    const topology_rack_links = [...rackLinkAgg.values()].map(v => ({
      rack_a: v.a, rack_b: v.b, rack_a_name: rackNameById.get(v.a) || `Rack #${v.a}`,
      rack_b_name: rackNameById.get(v.b) || `Rack #${v.b}`, cable_count: v.count,
      capacity_gbps: Math.round(v.capacity_gbps * 10) / 10, media: v.media,
    })).sort((a, b) => b.capacity_gbps - a.capacity_gbps);

    const topology_device_graph = {
      nodes: [...deviceNodes.entries()].map(([k, v]) => {
        const [kind, id] = k.split(':');
        return { id: k, kind, name: v.name, rack_id: v.rack_id,
          rack_name: v.rack_id !== null && v.rack_id !== undefined ? (rackNameById.get(v.rack_id) || '-') : '-' };
      }),
      edges: [...deviceEdges.values()].map(v => ({ a: v.a, b: v.b, cable_count: v.count,
        capacity_gbps: Math.round(v.capacity_gbps * 10) / 10, media: v.media })),
    };

    const topology_rack_devices = {};
    for (const [rack_id, kindsMap] of rackDevices) {
      const devices = {};
      for (const [kind, v] of kindsMap) devices[kind] = { count: v.count, capacity_gbps: Math.round(v.capacity_gbps * 10) / 10, media: v.media };
      topology_rack_devices[String(rack_id)] = { rack_name: rackNameById.get(rack_id) || `Rack #${rack_id}`, devices };
    }

    return [topology_rack_links, topology_rack_devices, topology_device_graph];
  }

  function buildSaveData() {
    const snap = snapshot();
    if (!snap.connected) return { error: 'No connection to the game API (game not running or API unreachable)' };

    const world = obj(snap.world), tb = obj(world.topbar), diag = obj(snap.diagnostics);
    const customers_raw = snap.customers, hosts = snap.hosts, racks = snap.racks;
    const switches = snap.switches, gateways = snap.gateways, appliances = snap.appliances;

    const customers = _buildCustomers(customers_raw);
    const custNameById = new Map(customers.map(c => [c.id, c.name]));
    const incidents_list = _buildIncidents(snap.incidents_active, snap.incidents_resolved, custNameById);
    const prospects_list = _buildProspects(snap.prospects);
    const racks_data = _buildRacks(racks, hosts, switches, gateways, appliances);
    const rackNameById = new Map(racks.map(r => [r.id, r.name || `Rack #${r.id}`]));
    const devices_full = _buildDevicesFull(hosts, switches, gateways, appliances, customers_raw, rackNameById);
    const net_devices = _buildNetworkDevices(hosts, switches, gateways, appliances);

    const custHosts = new Map();
    for (const dev of devices_full) {
      if (dev.kind !== 'Host') continue;
      for (const cid of (dev.served_customer_ids || [])) {
        if (!custHosts.has(cid)) custHosts.set(cid, []);
        custHosts.get(cid).push({ id: dev.id, name: dev.name, rack_name: dev.rack_name });
      }
    }
    for (const c of customers) c.hosts = custHosts.get(c.id) || [];
    const [topo_links, topo_rack_devices, topo_graph] = _buildTopology(hosts, switches, gateways, appliances, racks);

    const svc_billing = {};
    for (const s of snap.services) {
      const tag = s.class_tag || '?';
      svc_billing[tag] = { label: s.label || tag, healthy: s.healthy === undefined ? true : !!s.healthy,
        degraded: !!s.degraded, overloaded: !!s.overloaded,
        serving_hosts: parseInt(s.serving_hosts) || 0, shards: parseInt(s.shards) || 0 };
    }

    return {
      file: 'live-api', file_age_s: 0, meta: {},
      cash: flt(tb.cash_dollars), reputation: flt(tb.reputation),
      player_skill: 0.0, difficulty: '', bailouts_taken: 0, bailout_armed: false,
      customers_locked: false, max_prospects: 0,
      financials: {
        total_revenue: flt(tb.total_revenue_dollars), total_recurring_revenue: flt(tb.total_recurring_revenue_dollars),
        total_one_time_revenue: flt(tb.total_one_time_revenue_dollars), total_cost: flt(tb.total_cost_dollars),
        total_noncash_cost: 0.0, total_capex: 0.0,
        total_depreciation: flt(obj(diag.cost_rates).depreciation_dollars),
        total_asset_disposal: flt(obj(diag.cost_breakdown).asset_disposal_dollars),
        total_financing: flt(obj(diag.financing_breakdown).total_financing_dollars),
      },
      network: {
        egress_gbps: Math.round(hosts.reduce((s, h) => s + flt(h.egress_gbps), 0) * 10000) / 10000,
        ingress_gbps: Math.round(hosts.reduce((s, h) => s + flt(h.ingress_gbps), 0) * 10000) / 10000,
        backbone_load_gbps: snap.regions.length ? flt(obj(snap.regions[0]).backbone_load_gbps) : 0.0,
        active_ddos_gbps: flt(tb.active_ddos_gbps),
        uplink_saturated: flt(tb.uplink_egress_gbps) >= flt(tb.uplink_capacity_total_gbps, 1.0) * 0.95,
        ports_count: [...hosts, ...switches, ...gateways, ...appliances].reduce((s, e) => s + arr(e.ports).length, 0),
        cables_count: snap.cables.length, breach_progress_pct: 0.0, breach_warned: false,
        down_links: Object.values(net_devices.port_map).filter(p => p.connected && p.state !== 'Up').length,
        gateway_count: gateways.length, border_ha: gateways.length >= 2,
      },
      devices: { hosts: hosts.length, switches: switches.length, gateways: gateways.length, edds: 0,
        security_appliances: appliances.length, racks: racks.length,
        azs: snap.azs.length, regions: snap.regions.length },
      incidents: { active: snap.incidents_active.length, maintenance_hosts: 0, over_temp_minutes: 0.0,
        recent_churns: obj(diag.loop_stats).customers_churned || 0,
        siem_storage_tb: obj(diag.security_appliances_summary).siem_storage_tb || 0.0 },
      customers, ex_customers: [], services: svc_billing,
      switch_loads: net_devices.switch_loads, switch_details: net_devices.switch_details,
      gw_loads: net_devices.gw_loads, history: {},
      racks: racks_data, devices_full, port_map: net_devices.port_map,
      topology_rack_links: topo_links, topology_rack_devices: topo_rack_devices, topology_device_graph: topo_graph,
      incidents_list, prospects_list, root_keys: [],
      quests: arr(snap.quests), staff: arr(snap.staff), work_orders: arr(snap.work_orders),
      events: arr(snap.events), host_pools: arr(snap.host_pools), azs_list: arr(snap.azs),
      regions_list: arr(snap.regions), segments: arr(snap.segments), subnets: arr(snap.subnets),
      diagnostics_extra: {
        active_attack: obj(diag.active_attack), capacity: obj(diag.capacity),
        cost_breakdown: obj(diag.cost_breakdown), cost_rates: obj(diag.cost_rates),
        revenue_breakdown: obj(diag.revenue_breakdown), customers_summary: obj(diag.customers_summary),
        financing_breakdown: obj(diag.financing_breakdown), loop_stats: obj(diag.loop_stats),
        service_planes: arr(diag.service_planes), migration: obj(diag.migration), guidance: obj(diag.guidance),
      },
    };
  }

  global.GameClient = { startPolling, buildTelemetry, buildSaveData, isConnected: () => _snap.connected, gameApiBase };
})(window);
