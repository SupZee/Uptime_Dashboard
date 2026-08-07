// ===== Theme =====
;(function () {
	const root = document.documentElement,
		btn = document.getElementById("themeToggle")
	const apply = m => {
		root.setAttribute("data-theme", m)
		btn.textContent = m === "dark" ? t("theme.light") : t("theme.dark")
		btn.dataset.mode = m
	}
	let saved
	try {
		saved = localStorage.getItem("uptime-dashboard-theme")
	} catch (e) {}
	apply(saved || "dark")
	btn.addEventListener("click", () => {
		const n = btn.dataset.mode === "dark" ? "light" : "dark"
		apply(n)
		try {
			localStorage.setItem("uptime-dashboard-theme", n)
		} catch (e) {}
	})
	onLangChange(() => apply(btn.dataset.mode || "dark"))
})()

// ===== Nav Tabs =====
// ===== Adaptive rendering: active tab every second, inactive tabs only every 10s =====
// The poll itself (fetching telemetry.json/save_data.json) always runs at full
// rate -- only the expensive DOM rendering (tables, SVG topology etc.) for tabs
// that aren't currently visible gets throttled. Badges (incidents/new requests) are
// deliberately excluded, they should react immediately even while another tab is open.
let _activeTab = "fleet"
let _lastMetrics = {}
let _opsData = {}
let saveData = null,
	careerData = null
const _lastTabRenderAt = {}
const _INACTIVE_TAB_INTERVAL_MS = 10000
function _shouldRenderTab(tabId) {
	if (tabId === _activeTab) return true
	const last = _lastTabRenderAt[tabId] || 0
	return Date.now() - last >= _INACTIVE_TAB_INTERVAL_MS
}
function _markTabRendered(tabId) {
	_lastTabRenderAt[tabId] = Date.now()
}
// For renderers that serve multiple tabs at once (e.g. renderCustomersEnhanced
// for "Customers" + "Customer Detail") -- counts as "active" if ANY of the
// given tabs is currently open, otherwise every 10s as usual.
function _shouldRenderGroup(groupKey, activeIds) {
	if (activeIds.includes(_activeTab)) return true
	const last = _lastTabRenderAt[groupKey] || 0
	return Date.now() - last >= _INACTIVE_TAB_INTERVAL_MS
}

function activateTab(tabId) {
	document
		.querySelectorAll("#nav button")
		.forEach(b => b.classList.toggle("active", b.dataset.tab === tabId))
	document
		.querySelectorAll(".tab")
		.forEach(t => t.classList.toggle("active", t.id === "tab-" + tabId))
	try {
		localStorage.setItem("uptime-active-tab", tabId)
	} catch (e) {}
	const wasInactive = _activeTab !== tabId
	_activeTab = tabId
	// Render fully right away when switching in, instead of staring at stale data for up
	// to 10s -- but only if at least one real poll has already completed. Otherwise (e.g.
	// on page load, when the last active tab is restored from localStorage before the
	// first poll() has finished) it would render with empty metrics, outside of poll()'s
	// try/catch -- an error there used to go unhandled.
	if (wasInactive && saveData && typeof renderActiveOrDueTabs === "function") {
		try {
			renderActiveOrDueTabs(_lastMetrics)
			// Customer Detail/All Customers/Topology otherwise depend on the 1s or 15s
			// save poll -- catch them up immediately when switching in, otherwise you'd
			// stare at empty/stale data for up to 15s.
			if (tabId === "customers") {
				renderCustomersEnhanced(_lastMetrics, saveData)
				_markTabRendered("customers")
			}
			if (tabId === "allcusts") {
				renderAllCustomers(window._lastCustsLive || [], saveData)
				_markTabRendered("allcusts")
			}
			if (tabId === "topology") {
				renderPortsTopology(window._lastMetrics || {}, saveData)
				_markTabRendered("topology")
			}
			if (tabId === "extra") {
				renderExtraTab()
				_markTabRendered("extra")
			}
			if (tabId === "verlauf") {
				initVerlaufTab()
				_markTabRendered("verlauf")
			}
		} catch (e) {
			console.error("Tab switch render error:", e)
		}
	}
	_onTabActivated(tabId)
}
document.getElementById("nav").addEventListener("click", e => {
	const btn = e.target.closest("button[data-tab]")
	if (!btn) return
	activateTab(btn.dataset.tab)
})
// _layoutCache must be declared BEFORE the tab restore below -- activateTab()
// there already calls _layoutCache via _onTabActivated/_loadLayout, and "let" hangs
// in the temporal dead zone until its own line (ReferenceError "Cannot access
// '_layoutCache' before initialization"), regardless of function hoisting. This only
// happened when localStorage already had a last-active tab from a previous visit --
// which is why "it worked again after clearing cookies", but it was never a cache issue.
let _layoutEditMode = false
let _layoutCache = { tabs: {}, edit_mode: false }
let _layoutReady = false
// Restore the last active tab on page reload, instead of
// always falling back to "Fleet".
;(function () {
	let saved = null
	try {
		saved = localStorage.getItem("uptime-active-tab")
	} catch (e) {}
	if (saved && document.getElementById("tab-" + saved)) activateTab(saved)
})()

// ===== Free canvas layout: every panel/block in every tab is freely draggable
// and resizable ("Edit layout" button at the top of the sidebar). Granularity =
// direct child elements of a .tab container (panels, KPI grids, table wrappers etc.)
// -- not every single element inside it, that would be an unmanageable number of
// drag targets. Positions/sizes are NOT stored in browser localStorage, but
// server-side in SQLite (server.py, dashboard_state.db) -- so it applies to every
// browser/device that opens this dashboard, and survives "clear browser data" too.
// On startup everything is loaded once via GET /layouts.json into _layoutCache;
// individual changes (drag/resize/reset/mode toggle) are saved synchronously in the
// cache AND asynchronously (fire-and-forget) to the server via POST -- no roundtrip
// wait while dragging.
// (Declaration of _layoutEditMode/_layoutCache/_layoutReady now sits further up,
// before the tab-restore IIFE -- see comment there.)

function _loadLayout(tabId) {
	return _layoutCache.tabs[tabId] || null
}

function _saveLayout(tabId, obj) {
	_layoutCache.tabs[tabId] = obj
	fetch("./layout", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ tab: tabId, layout: obj }),
	}).catch(() => {})
}

function _clearLayout(tabId) {
	delete _layoutCache.tabs[tabId]
	fetch("./layout", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ tab: tabId, layout: null }),
	}).catch(() => {})
}

// Mark direct child elements of a tab as "blocks" + attach drag/resize handles
// once (idempotent -- among other things gets called again on every tab switch,
// because new panels could theoretically be added dynamically).
function _layoutBlocksOf(tabEl) {
	return Array.from(tabEl.children).filter(
		c => c.nodeType === 1 && !c.classList.contains("layout-skip"),
	)
}

function _initLayoutBlocksFor(tabEl) {
	_layoutBlocksOf(tabEl).forEach((child, i) => {
		child.classList.add("layout-block")
		if (!child.dataset.layoutKey) child.dataset.layoutKey = "blk" + i
		if (!child.querySelector(":scope > .layout-drag-handle")) {
			const handle = document.createElement("div")
			handle.className = "layout-drag-handle"
			handle.innerHTML = "⠿"
			handle.title = t("layout.drag_tooltip")
			child.appendChild(handle)
			const resize = document.createElement("div")
			resize.className = "layout-resize-handle"
			resize.title = t("layout.resize_tooltip")
			child.appendChild(resize)
			_bindLayoutDragResize(tabEl, child, handle, resize)
		}
	})
}

function _bindLayoutDragResize(tabEl, block, dragHandle, resizeHandle) {
	let mode = null,
		startX = 0,
		startY = 0,
		startLeft = 0,
		startTop = 0,
		startW = 0,
		startH = 0

	const onMove = e => {
		if (!mode) return
		const dx = e.clientX - startX,
			dy = e.clientY - startY
		if (mode === "drag") {
			block.style.left = Math.max(0, startLeft + dx) + "px"
			block.style.top = Math.max(0, startTop + dy) + "px"
		} else {
			block.style.width = Math.max(160, startW + dx) + "px"
			block.style.height = Math.max(60, startH + dy) + "px"
		}
	}
	const onUp = () => {
		if (!mode) return
		block.classList.remove("dragging", "resizing")
		mode = null
		document.removeEventListener("pointermove", onMove)
		document.removeEventListener("pointerup", onUp)
		_persistBlockLayout(tabEl, block)
	}
	const start = (kind, e) => {
		if (!_layoutEditMode) return
		e.preventDefault()
		e.stopPropagation()
		mode = kind
		startX = e.clientX
		startY = e.clientY
		startLeft = block.offsetLeft
		startTop = block.offsetTop
		startW = block.offsetWidth
		startH = block.offsetHeight
		block.classList.add(kind === "drag" ? "dragging" : "resizing")
		document.addEventListener("pointermove", onMove)
		document.addEventListener("pointerup", onUp)
	}
	dragHandle.addEventListener("pointerdown", e => start("drag", e))
	resizeHandle.addEventListener("pointerdown", e => start("resize", e))
}

function _persistBlockLayout(tabEl, block) {
	const tabId = tabEl.id
	const layout = _loadLayout(tabId) || {}
	layout[block.dataset.layoutKey] = {
		x: block.offsetLeft,
		y: block.offsetTop,
		w: block.offsetWidth,
		h: block.offsetHeight,
	}
	_saveLayout(tabId, layout)
	_updateTabMinHeight(tabEl)
}

function _updateTabMinHeight(tabEl) {
	let maxBottom = 0
	_layoutBlocksOf(tabEl).forEach(child => {
		if (!child.classList.contains("positioned")) return
		maxBottom = Math.max(maxBottom, child.offsetTop + child.offsetHeight)
	})
	tabEl.style.minHeight = maxBottom ? maxBottom + 24 + "px" : ""
}

// Captures the current (normal text-flow) positions of all blocks in a tab as the
// starting layout, BEFORE switching to absolute positioning for the first time --
// so the switch to edit mode is visually seamless (nothing jumps).
function _captureFlowLayout(tabEl) {
	const tabRect = tabEl.getBoundingClientRect()
	const layout = {}
	_layoutBlocksOf(tabEl).forEach(child => {
		const r = child.getBoundingClientRect()
		// h deliberately NOT captured -- stays "auto" (natural content height) until the
		// user actively drags the resize handle. Otherwise panels with changing content
		// height (e.g. collapsible/expandable racks overview) would eventually be frozen
		// too small and overlap subsequent panels.
		layout[child.dataset.layoutKey] = {
			x: Math.round(r.left - tabRect.left),
			y: Math.round(r.top - tabRect.top),
			w: Math.round(r.width),
			h: null,
		}
	})
	return layout
}

function _applyLayout(tabEl, layout) {
	tabEl.classList.toggle("layout-canvas", !!layout)
	_layoutBlocksOf(tabEl).forEach(child => {
		const pos = layout && layout[child.dataset.layoutKey]
		if (!pos) {
			child.classList.remove("positioned")
			child.style.left = ""
			child.style.top = ""
			child.style.width = ""
			child.style.height = ""
			return
		}
		child.classList.add("positioned")
		child.style.left = pos.x + "px"
		child.style.top = pos.y + "px"
		child.style.width = pos.w + "px"
		child.style.height = pos.h ? pos.h + "px" : ""
	})
	_updateTabMinHeight(tabEl)
}

// Called on every tab switch: initializes blocks/handles (idempotent)
// and applies a saved layout, if any. A tab that has never been opened in edit
// mode remains untouched in the normal grid/flex text flow.
function _onTabActivated(tabId) {
	const tabEl = document.getElementById("tab-" + tabId)
	if (!tabEl) return
	_initLayoutBlocksFor(tabEl)
	const saved = _loadLayout(tabEl.id)
	if (saved) {
		_applyLayout(tabEl, saved)
	} else if (_layoutEditMode) {
		// First time in edit mode for this tab -- adopt the current flow positions as
		// the starting layout, so you can immediately keep dragging from there.
		const captured = _captureFlowLayout(tabEl)
		_saveLayout(tabEl.id, captured)
		_applyLayout(tabEl, captured)
	}
}

function _setLayoutEditMode(on) {
	_layoutEditMode = on
	_layoutCache.edit_mode = on
	fetch("./layout_mode", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ on }),
	}).catch(() => {})
	document.body.classList.toggle("layout-edit-mode", on)
	document.getElementById("layoutEditToggle").classList.toggle("active", on)
	if (on) _onTabActivated(_activeTab)
}

document
	.getElementById("layoutEditToggle")
	.addEventListener("click", () => _setLayoutEditMode(!_layoutEditMode))
document.getElementById("layoutResetBtn").addEventListener("click", () => {
	const tabEl = document.getElementById("tab-" + _activeTab)
	if (!tabEl) return
	_clearLayout(tabEl.id)
	_applyLayout(tabEl, null)
	showToast(
		"info",
		t("layout.reset_toast_title"),
		t("layout.reset_toast_body", { tab: _activeTab }),
	)
})

// Load layout state from the server once (SQLite), only then initialize the
// current tab -- until then everything stays in normal text flow (no jump/flicker).
async function _bootstrapLayoutFromServer() {
	try {
		const res = await fetch("./layouts.json", { cache: "no-store" })
		if (res.ok) {
			const data = await res.json()
			_layoutCache.tabs = data.tabs || {}
			_layoutCache.edit_mode = !!data.edit_mode
		}
	} catch (e) {
		/* Server maybe not ready yet -- tabs stay in the default layout */
	}
	_layoutReady = true
	_layoutEditMode = _layoutCache.edit_mode
	if (_layoutEditMode) {
		document.body.classList.add("layout-edit-mode")
		document.getElementById("layoutEditToggle").classList.add("active")
	}
	_onTabActivated(_activeTab)
}
_bootstrapLayoutFromServer()

// ===== Scale Decoders =====
function getSamples(m) {
	const u16 = m.samples_u16 || [],
		u64 = m.samples_u64 || []
	return u16.length > 0 ? u16 : u64
}

// Dequantizes the compact u16 floating-point encoding (4-bit exponent + 12-bit
// mantissa) that the game uses for Gbps time series with a large value range
// (telemetry metrics AND the raw *_gbps_ring fields from inspect_customers).
// See scripts/globals/telemetry.gd: dequantize_samples() case "GbpsLog".
function dequantizeGbpsLog(raw) {
	const q = raw | 0
	const expBits = (q >> 12) & 15
	const mantissa = q & 4095
	return (mantissa * Math.pow(10, expBits)) / 1000000000.0
}
function dequantizeRpsLog(raw) {
	const qr = raw | 0
	const rexp = (qr >> 12) & 15
	const rmant = qr & 4095
	return (rmant * Math.pow(10, rexp)) / 1000.0
}

function decodeVal(raw, scale, path) {
	if (raw === null || raw === undefined) return { v: 0, unit: "" }
	switch (scale) {
		case "GbpsLog": {
			const val = dequantizeGbpsLog(raw)
			if (path && path.includes("dollar")) return { v: val, unit: "€/min" }
			return { v: val, unit: "Gbps" }
		}
		case "Gbps100":
			return { v: raw / 100, unit: "Gbps" }
		case "Gbps10":
			return { v: raw / 10, unit: "Gbps" }
		case "RpsLog":
			return { v: dequantizeRpsLog(raw), unit: "RPS" }
		case "WattsDiv16":
			return { v: raw * 16, unit: "W" }
		case "MsRaw":
			return { v: raw, unit: "ms" }
		case "PctU16":
			return { v: (raw / 65535) * 100, unit: "%" }
		case "U64Raw":
			if (path && (path.includes("revenue") || path.includes("cost")))
				return { v: raw / 1e8, unit: "€" }
			if (path && path.includes("rps")) return { v: raw, unit: "RPS" }
			if (path && path.includes("pct"))
				return { v: (raw / 65535) * 100, unit: "%" }
			return { v: raw, unit: "" }
		default:
			return { v: raw, unit: "" }
	}
}

function decodeAll(m) {
	const samples = getSamples(m)
	// 'RawUnit': server.py already delivers the live API value in real units
	// (no dequantizing needed, unlike the old mod wire format).
	if (m.scale === "RawUnit") return samples
	return samples.map(r => decodeVal(r, m.scale, m.path).v)
}

function decodeLatest(m) {
	const samples = getSamples(m)
	if (!samples.length) return { v: null, unit: "" }
	const raw = samples[samples.length - 1]
	if (m.scale === "RawUnit") return { v: raw, unit: m.unit || "" }
	return decodeVal(raw, m.scale, m.path)
}

// Safely converts arbitrary raw values (number, numeric strings, null/undefined/
// objects) into a finite number or null — prevents "x.toFixed is not a
// function" when an API returns a string instead of a number.
function toFiniteOrNull(v) {
	if (v === null || v === undefined) return null
	const n = Number(v)
	return Number.isFinite(n) ? n : null
}

// Some IPC fields (rps, p99_ms, egress_gbps_ring, failed_per_sec, ...) deliver an
// entire time series instead of a single value — pull out the most recent sample
// here. Otherwise an array would silently become NaN in comparisons like "> 0",
// making it look the same for every customer (or always 0/"-").
function lastValue(v) {
	if (Array.isArray(v)) return v.length ? v[v.length - 1] : null
	return v
}

function fmt(v, unit) {
	if (v === null || v === undefined) return "–"
	let s
	if (unit === "%") s = v.toFixed(1) + " %"
	else if (unit === "ms") s = v.toFixed(1) + " ms"
	else if (unit === "Gbps") s = v.toFixed(2) + " Gbps"
	else if (unit === "W") {
		if (v >= 1000) s = (v / 1000).toFixed(1) + " kW"
		else s = v.toFixed(0) + " W"
	} else if (unit === "RPS")
		s = Math.round(v).toLocaleString(currentLocale()) + " RPS"
	else if (unit === "€") s = v.toFixed(2) + " €"
	else if (unit === "€/min") s = v.toFixed(2) + " €/min"
	else if (unit === "$") s = "$" + Math.round(v).toLocaleString(currentLocale())
	else
		s = Number.isInteger(v) ? v.toLocaleString(currentLocale()) : v.toFixed(2)
	return s
}

// ===== Sparkline SVG =====
function sparkSvg(vals, color, w, h) {
	w = w || 220
	h = h || 40
	if (!vals || vals.length < 2)
		return document.createElementNS("http://www.w3.org/2000/svg", "svg")
	const pad = 2
	const min = Math.min(...vals),
		max = Math.max(...vals)
	const range = max - min || 1
	const pts = vals
		.map((v, i) => {
			const x = pad + (i / (vals.length - 1)) * (w - pad * 2)
			const y = h - pad - ((v - min) / range) * (h - pad * 2)
			return x.toFixed(1) + "," + y.toFixed(1)
		})
		.join(" ")
	const ns = "http://www.w3.org/2000/svg"
	const svg = document.createElementNS(ns, "svg")
	svg.setAttribute("viewBox", "0 0 " + w + " " + h)
	svg.setAttribute("width", "100%")
	svg.setAttribute("height", h)
	// Fill area
	const fill = document.createElementNS(ns, "polygon")
	const ptsArr = vals.map((v, i) => {
		const x = pad + (i / (vals.length - 1)) * (w - pad * 2)
		const y = h - pad - ((v - min) / range) * (h - pad * 2)
		return x.toFixed(1) + "," + y.toFixed(1)
	})
	const fillPts =
		ptsArr.join(" ") +
		" " +
		(w - pad) +
		"," +
		(h - pad) +
		" " +
		pad +
		"," +
		(h - pad)
	fill.setAttribute("points", fillPts)
	fill.setAttribute("fill", color || "var(--accent)")
	fill.setAttribute("opacity", "0.08")
	svg.appendChild(fill)
	// Line
	const poly = document.createElementNS(ns, "polyline")
	poly.setAttribute("points", pts)
	poly.setAttribute("fill", "none")
	poly.setAttribute("stroke", color || "var(--accent)")
	poly.setAttribute("stroke-width", "1.6")
	poly.setAttribute("stroke-linejoin", "round")
	svg.appendChild(poly)
	// Last dot
	const lastArr = ptsArr[ptsArr.length - 1].split(",")
	const dot = document.createElementNS(ns, "circle")
	dot.setAttribute("cx", lastArr[0])
	dot.setAttribute("cy", lastArr[1])
	dot.setAttribute("r", "2.5")
	dot.setAttribute("fill", color || "var(--accent)")
	svg.appendChild(dot)
	return svg
}

function sparkColor(path) {
	if (!path) return "var(--accent)"
	if (path.includes("ddos") || path.includes("fail") || path.includes("error"))
		return "var(--red)"
	if (path.includes("uptime") || path.includes("health")) return "var(--green)"
	if (path.includes("revenue") || path.includes("dollar")) return "var(--green)"
	if (path.includes("cost")) return "var(--red)"
	if (path.includes("heat") || path.includes("power") || path.includes("watt"))
		return "var(--amber)"
	if (path.includes("p50") || path.includes("p95") || path.includes("p99"))
		return "var(--violet)"
	if (
		path.includes("gbps") ||
		path.includes("egress") ||
		path.includes("ingress")
	)
		return "var(--cyan)"
	return "var(--accent)"
}

// ===== Trend arrow =====
function trendArrow(curr, prev) {
	if (prev === null || prev === undefined || curr === null)
		return { sym: "–", cls: "flat" }
	const diff = curr - prev
	const pct = prev !== 0 ? Math.abs(diff / prev) * 100 : 0
	if (pct < 0.2) return { sym: "–", cls: "flat" }
	return diff > 0
		? { sym: "↑ +" + pct.toFixed(1) + "%", cls: "up" }
		: { sym: "↓ –" + pct.toFixed(1) + "%", cls: "down" }
}

// ===== State =====
let prevMetrics = {}

// ===== Render Fleet =====
function renderFleet(metrics, sd) {
	const KPI_DEFS = [
		{
			path: "fleet:total_rps",
			label: t("fleet.total_rps"),
			color: "var(--accent)",
		},
		{
			path: "fleet:uplink_capacity_gbps",
			label: t("fleet.uplink_capacity"),
			color: "var(--cyan)",
		},
		{
			path: "fleet:power_draw_w@trend",
			label: t("fleet.power_draw"),
			color: "var(--amber)",
		},
		{
			path: "fleet:heat_load_w@trend",
			label: t("fleet.heat_load"),
			color: "var(--red)",
		},
	]
	const kpiEl = document.getElementById("fleetKpis")
	kpiEl.innerHTML = ""
	for (const def of KPI_DEFS) {
		const m = metrics[def.path]
		if (!m) continue
		const { v, unit } = decodeLatest(m)
		const vals = decodeAll(m)
		const prevRaw = getSamples(m)
		const prevV =
			prevRaw.length >= 2
				? decodeVal(prevRaw[prevRaw.length - 2], m.scale, m.path).v
				: null
		const tr = trendArrow(v, prevV)
		const card = document.createElement("div")
		card.className = "kpi"
		card.style.setProperty("--kpi-color", def.color)
		card.innerHTML = `<div class="kpi-label">${def.label}</div>
      <div class="kpi-value">${v !== null ? (unit === "W" ? (v >= 1000 ? (v / 1000).toFixed(1) + '<span class="kpi-unit">kW</span>' : v.toFixed(0) + '<span class="kpi-unit">W</span>') : unit === "RPS" ? Math.round(v).toLocaleString(currentLocale()) + '<span class="kpi-unit">RPS</span>' : unit === "Gbps" ? v.toFixed(2) + '<span class="kpi-unit">Gbps</span>' : v.toFixed(2) + '<span class="kpi-unit">' + unit + "</span>") : "–"}</div>
      <div class="kpi-trend ${tr.cls}">${tr.sym}</div>
      <div class="kpi-spark"></div>`
		card.querySelector(".kpi-spark").appendChild(sparkSvg(vals, def.color))
		kpiEl.appendChild(card)
	}

	// All fleet sparklines
	const sparksEl = document.getElementById("fleetSparks")
	sparksEl.innerHTML = ""
	const fleetKeys = Object.keys(metrics)
		.filter(k => k.startsWith("fleet:"))
		.sort()
	for (const key of fleetKeys) {
		const m = metrics[key]
		const { v, unit } = decodeLatest(m)
		const vals = decodeAll(m)
		const card = document.createElement("div")
		card.className = "spark-card"
		const shortKey = key.replace("fleet:", "")
		const col = sparkColor(key)
		card.innerHTML = `<div class="spark-title mono">${shortKey}</div>
      <div class="spark-val" style="color:${col}">${fmt(v, unit)}</div>`
		card.appendChild(sparkSvg(vals, col))
		sparksEl.appendChild(card)
	}

	// Fleet overview (from save data)
	const ovEl = document.getElementById("fleetOverview")
	if (ovEl) {
		if (!sd) {
			ovEl.innerHTML = `<div style="color:var(--dim);font-size:12px">${t("fleet.waiting_save")}</div>`
		} else {
			ovEl.innerHTML = ""
			const dev = sd.devices || {}
			const inc = sd.incidents || {}
			const activeCust = (sd.customers || []).filter(
				c => (c.lifecycle || "Active") === "Active",
			).length
			const odefs = [
				{ label: t("fleet.cash"), v: "$" + fmtMoney(sd.cash, true) },
				{
					label: t("fleet.reputation"),
					v:
						sd.reputation != null
							? (sd.reputation * 100).toFixed(1) + "%"
							: "–",
				},
				{ label: t("fleet.active_customers"), v: String(activeCust) },
				{ label: t("fleet.hosts"), v: String(dev.hosts ?? "–") },
				{ label: t("fleet.racks"), v: String(dev.racks ?? "–") },
				{ label: t("fleet.switches"), v: String(dev.switches ?? "–") },
				{
					label: t("fleet.azs_regions"),
					v: `${dev.azs ?? "–"} / ${dev.regions ?? "–"}`,
				},
				{
					label: t("fleet.open_incidents"),
					v: String(inc.active ?? 0),
					color: (inc.active || 0) > 0 ? "var(--red)" : "var(--text)",
				},
			]
			for (const d of odefs) {
				const el2 = document.createElement("div")
				el2.className = "career-stat"
				el2.innerHTML = `<div class="career-stat-label">${d.label}</div><div class="career-stat-value" style="color:${d.color || "var(--text)"}">${d.v}</div>`
				ovEl.appendChild(el2)
			}
		}
	}

	_renderFleetRacksOverview(sd)
}

// ===== Racks overview (Overview tab): per-rack expand/collapse, with ALL
// devices (Host/Switch/Gateway/Appliance -- uplink racks mainly have
// switches/firewalls, no servers) and a traffic-light number (green = all ok, yellow =
// online but degraded, red = device offline). =====
const _fleetRacksOpen = new Set()

function _fleetDeviceStatus(d) {
	if (!d.online) return "down"
	if (d.kind === "Host") {
		if (
			(d.contention_state && d.contention_state !== "healthy") ||
			d.stranded_vm_count > 0 ||
			(d.condition_pct != null && d.condition_pct < 80)
		)
			return "degraded"
	} else {
		if (d.condition_pct != null && d.condition_pct < 80) return "degraded"
		if (d.kind === "Switch" && (d.saturated || d.broadcast_storm))
			return "degraded"
		if (
			(d.kind === "Gateway" || d.kind === "Appliance") &&
			d.fabric_capacity_gbps &&
			d.fabric_load_gbps / d.fabric_capacity_gbps > 0.9
		)
			return "degraded"
	}
	return "healthy"
}

function _renderFleetRacksOverview(sd) {
	const el = document.getElementById("fleetRacksOverview")
	if (!el) return
	if (!sd || !sd.racks) {
		el.innerHTML = `<div class="dim" style="font-size:12px">${t("fleet.waiting_save")}</div>`
		return
	}

	const devicesByRack = {}
	for (const d of sd.devices_full || []) {
		;(devicesByRack[d.rack_id] = devicesByRack[d.rack_id] || []).push(d)
	}
	const kindOrder = { Host: 0, Switch: 1, Gateway: 2, Appliance: 3 }

	el.innerHTML = ""
	for (const rack of sd.racks) {
		const devices = (devicesByRack[rack.id] || [])
			.slice()
			.sort(
				(a, b) =>
					kindOrder[a.kind] - kindOrder[b.kind] || a.name.localeCompare(b.name),
			)
		let down = 0,
			degraded = 0
		for (const d of devices) {
			const st = _fleetDeviceStatus(d)
			if (st === "down") down++
			else if (st === "degraded") degraded++
		}
		const badgeColor =
			down > 0 ? "var(--red)" : degraded > 0 ? "var(--amber)" : "var(--green)"
		const badgeText =
			down > 0
				? `${down} down`
				: degraded > 0
					? t("fleet.badge_degraded", { n: degraded })
					: `${devices.length} ok`

		const row = document.createElement("div")
		row.className =
			"fleet-rack-card" + (_fleetRacksOpen.has(rack.id) ? " open" : "")
		const deviceRowsHtml = devices
			.map(d => {
				const st = _fleetDeviceStatus(d)
				const dotCol =
					st === "down"
						? "var(--red)"
						: st === "degraded"
							? "var(--amber)"
							: "var(--green)"
				const metaBits = [
					`<span style="color:${DEVICE_KIND_COLOR[d.kind] || "var(--dim)"}">${d.kind}</span>`,
				]
				if (st === "down") metaBits.push("offline")
				if (d.kind === "Host") {
					if (d.contention_state && d.contention_state !== "healthy")
						metaBits.push(_escOps(d.contention_state))
					if (d.stranded_vm_count > 0)
						metaBits.push(
							d.stranded_vm_count + " " + t("fleet.stranded_suffix"),
						)
				}
				if (d.condition_pct != null)
					metaBits.push(
						d.condition_pct.toFixed(0) + "% " + t("fleet.condition_suffix"),
					)
				return `<div class="fleet-rack-host-row" data-kind="${d.kind}" data-id="${d.id}">
        <span class="fleet-rack-host-dot" style="color:${dotCol}">●</span>
        <span class="fleet-rack-host-name">${_escOps(d.name)}</span>
        <span class="fleet-rack-host-meta">${metaBits.join(" · ")}</span>
      </div>`
			})
			.join("")
		row.innerHTML = `
      <div class="fleet-rack-head" data-rack-id="${rack.id}">
        <span class="fleet-rack-caret">▶</span>
        <span class="fleet-rack-name">${_escOps(rack.name)}</span>
        <span class="dim" style="font-size:10px">AZ ${rack.az_id ?? "–"}</span>
        <span class="fleet-rack-badge" style="color:${badgeColor};background:color-mix(in srgb,${badgeColor} 14%,transparent)">${badgeText}</span>
      </div>
      <div class="fleet-rack-body">${deviceRowsHtml || `<div class="dim" style="padding:6px 0">${t("devicepopup.no_devices_in_rack")}</div>`}</div>`
		row.querySelector(".fleet-rack-head").addEventListener("click", () => {
			if (_fleetRacksOpen.has(rack.id)) _fleetRacksOpen.delete(rack.id)
			else _fleetRacksOpen.add(rack.id)
			row.classList.toggle("open")
		})
		row.querySelectorAll(".fleet-rack-host-row").forEach(hr => {
			hr.addEventListener("click", e => {
				e.stopPropagation()
				showDeviceDetailModal(hr.dataset.kind, parseInt(hr.dataset.id), sd)
			})
		})
		el.appendChild(row)
	}
}

// ===== Render Ports =====
let _portsSortCol = "tx"
let _portsSortAsc = false
let _lastPortsMetrics = null,
	_lastPortsSaveData = null

function _bindPortsSortHead() {
	const head = document.getElementById("portsHead")
	if (!head || head.dataset.bound) return
	head.dataset.bound = "1"
	head.addEventListener("click", e => {
		const th = e.target.closest("th.sortable")
		if (!th) return
		const col = th.dataset.col
		if (_portsSortCol === col) _portsSortAsc = !_portsSortAsc
		else {
			_portsSortCol = col
			_portsSortAsc = col === "port" || col === "owner" || col === "rack"
		}
		renderPorts(_lastPortsMetrics || {}, _lastPortsSaveData)
	})
}

function renderPorts(metrics, saveData) {
	_lastPortsMetrics = metrics
	_lastPortsSaveData = saveData
	_bindPortsSortHead()
	_bindPortsViewToggle()
	_syncPortsViewButtons()

	if (_portsViewMode === "racks") {
		renderPortsRackElevation(metrics, saveData)
		return
	}
	if (_portsViewMode === "switches") {
		renderPortsSwitchView(metrics, saveData)
		return
	}

	const portMap = (saveData && saveData.port_map) || {}
	const tbody = document.getElementById("portsBody")

	const portIds = [
		...new Set(
			Object.keys(metrics)
				.filter(k => k.startsWith("port:"))
				.map(k => parseInt(k.split(":")[1])),
		),
	]

	document.querySelectorAll("#portsHead [data-col]").forEach(th => {
		if (!th.classList.contains("sortable")) return
		const active = th.dataset.col === _portsSortCol
		th.style.color = active ? "var(--accent)" : ""
		const dir = active ? (_portsSortAsc ? " ↑" : " ↓") : " ▲▼"
		th.textContent = th.textContent.replace(/ [↑↓▲▼]{1,2}$/, "") + dir
	})

	if (!portIds.length) {
		tbody.innerHTML = ""
		const tr = tbody.insertRow()
		const td = tr.insertCell()
		td.colSpan = 7
		td.style.color = "var(--dim)"
		td.style.padding = "20px"
		td.textContent =
			t("ports.no_metrics_available") || "No port metrics available."
		return
	}

	const rows = portIds.map(pid => {
		const tx = metrics[`port:${pid}:gbps_tx`]
		const rx = metrics[`port:${pid}:gbps_rx`]
		const txVals = tx ? decodeAll(tx) : []
		const rxVals = rx ? decodeAll(rx) : []
		const txLatest = tx ? decodeLatest(tx) : { v: null, unit: "Gbps" }
		const rxLatest = rx ? decodeLatest(rx) : { v: null, unit: "Gbps" }
		let trObj = { sym: "–", cls: "flat", delta: 0 }
		if (txVals.length >= 2) {
			trObj = trendArrow(txVals[txVals.length - 1], txVals[txVals.length - 2])
			trObj.delta = txVals[txVals.length - 1] - txVals[txVals.length - 2]
		}
		const owner = portMap[pid] || portMap[String(pid)] || null
		return {
			pid,
			txVals,
			tx: txLatest.v,
			txUnit: txLatest.unit,
			rx: rxLatest.v,
			rxUnit: rxLatest.unit,
			trend: trObj,
			ownerName: owner ? owner.owner_name : "–",
			ownerKind: owner ? owner.owner_kind : "",
			rackName: owner ? owner.rack_name : "–",
		}
	})

	const col = _portsSortCol,
		asc = _portsSortAsc
	rows.sort((a, b) => {
		let va, vb
		if (col === "port") {
			va = a.pid
			vb = b.pid
		} else if (col === "owner") {
			va = a.ownerName.toLowerCase()
			vb = b.ownerName.toLowerCase()
		} else if (col === "rack") {
			va = a.rackName.toLowerCase()
			vb = b.rackName.toLowerCase()
		} else if (col === "tx") {
			va = a.tx ?? -1
			vb = b.tx ?? -1
		} else if (col === "rx") {
			va = a.rx ?? -1
			vb = b.rx ?? -1
		} else if (col === "trend") {
			va = a.trend.delta
			vb = b.trend.delta
		} else {
			va = a.pid
			vb = b.pid
		}
		if (va < vb) return asc ? -1 : 1
		if (va > vb) return asc ? 1 : -1
		return 0
	})

	tbody.innerHTML = ""
	for (const r of rows) {
		const tr = tbody.insertRow()
		const tdId = tr.insertCell()
		tdId.className = "dim mono-cell"
		tdId.textContent = `${t("ports.col_port")} ${r.pid}`
		const tdOwner = tr.insertCell()
		tdOwner.textContent = r.ownerName
		tdOwner.title = r.ownerKind
		const tdRack = tr.insertCell()
		tdRack.className = "dim"
		tdRack.textContent = r.rackName
		const tdTx = tr.insertCell()
		tdTx.className = "mono-cell"
		tdTx.textContent = fmt(r.tx, r.txUnit)
		const tdRx = tr.insertCell()
		tdRx.className = "mono-cell"
		tdRx.textContent = fmt(r.rx, r.rxUnit)
		const tdTrend = tr.insertCell()
		tdTrend.className = r.trend.cls
		tdTrend.textContent = r.trend.sym
		const tdSpark = tr.insertCell()
		if (r.txVals.length > 1)
			tdSpark.appendChild(sparkSvg(r.txVals, "var(--cyan)", 160, 30))
	}
}

// ===== Ports: switch view (faceplate) =====
let _portsViewMode = (function () {
	try {
		return localStorage.getItem("uptime-ports-view") || "racks"
	} catch (e) {
		return "racks"
	}
})()

function _bindPortsViewToggle() {
	const box = document.getElementById("portsViewToggle")
	if (!box || box.dataset.bound) return
	box.dataset.bound = "1"
	box.querySelectorAll(".infra-view-btn").forEach(btn => {
		btn.addEventListener("click", () => {
			_portsViewMode = btn.dataset.view
			try {
				localStorage.setItem("uptime-ports-view", _portsViewMode)
			} catch (e) {}
			_syncPortsViewButtons()
			renderPorts(_lastPortsMetrics || {}, _lastPortsSaveData)
		})
	})
}

function _syncPortsViewButtons() {
	document.querySelectorAll("#portsViewToggle .infra-view-btn").forEach(btn => {
		btn.classList.toggle("active", btn.dataset.view === _portsViewMode)
	})
	const tablePanel = document.getElementById("portsTablePanel")
	const switchPanel = document.getElementById("portsSwitchesPanel")
	const rackPanel = document.getElementById("portsRackElevationPanel")
	if (tablePanel)
		tablePanel.style.display = _portsViewMode === "table" ? "" : "none"
	if (switchPanel)
		switchPanel.style.display = _portsViewMode === "switches" ? "" : "none"
	if (rackPanel)
		rackPanel.style.display = _portsViewMode === "racks" ? "" : "none"
}

// Switch view (faceplate): one card per switch with all ports as small boxes,
// TX/RX utilization coded as brightness — shows live traffic per port, which the rack
// elevation view (above) deliberately does not do (that only shows position/occupancy).
function renderPortsSwitchView(metrics, saveData) {
	const el = document.getElementById("portsSwitchesPanel")
	if (!el) return
	const portMap = (saveData && saveData.port_map) || {}

	const bySwitch = {}
	for (const pid of Object.keys(portMap)) {
		const info = portMap[pid]
		if (!info || info.owner_kind !== "Switch") continue
		const key = info.owner_id
		;(bySwitch[key] = bySwitch[key] || {
			name: info.owner_name,
			rack: info.rack_name,
			ports: [],
		}).ports.push({ pid, ...info })
	}

	const switchIds = Object.keys(bySwitch).sort((a, b) => {
		const ra = bySwitch[a].rack || "",
			rb = bySwitch[b].rack || ""
		const rc = ra.localeCompare(rb, undefined, { numeric: true })
		if (rc !== 0) return rc
		return bySwitch[a].name.localeCompare(bySwitch[b].name, undefined, {
			numeric: true,
		})
	})
	if (!switchIds.length) {
		el.innerHTML = `<div class="panel" style="color:var(--dim)">${t("ports.no_switches")}</div>`
		return
	}

	const details = (saveData && saveData.switch_details) || {}

	el.innerHTML = ""
	let lastRack = null
	for (const swId of switchIds) {
		const sw = bySwitch[swId]
		sw.ports.sort((a, b) => (a.index ?? 0) - (b.index ?? 0))

		if (sw.rack !== lastRack) {
			lastRack = sw.rack
			const rackTitle = document.createElement("div")
			rackTitle.className = "section-title"
			rackTitle.style.marginTop = "14px"
			rackTitle.textContent = sw.rack || "–"
			el.appendChild(rackTitle)
		}

		const card = document.createElement("div")
		card.className = "switch-card"
		const activeN = sw.ports.filter(p => p.connected).length
		card.innerHTML = `<div class="switch-card-head">
        <span class="switch-card-name switch-card-name-link">${_escOps(sw.name)}</span>
        <span class="switch-card-sub">${_escOps(sw.rack)}</span>
        <span class="switch-card-count">${activeN}/${sw.ports.length} ${t("ports.occupied_suffix")}</span>
      </div>`
		const nameEl = card.querySelector(".switch-card-name-link")
		nameEl.style.cursor = "pointer"
		nameEl.title = t("ports.switch_info_tooltip") || ""
		nameEl.addEventListener("click", e =>
			showSwitchPopup(e, details[String(swId)], sw, metrics),
		)
		const face = document.createElement("div")
		face.className = "faceplate"

		for (const p of sw.ports) {
			const txM = metrics[`port:${p.pid}:gbps_tx`]
			const rxM = metrics[`port:${p.pid}:gbps_rx`]
			const txV = txM ? decodeLatest(txM).v : null
			const rxV = rxM ? decodeLatest(rxM).v : null
			const cap = p.link_capacity_gbps || null
			const txOp =
				cap && txV != null
					? Math.min(0.15 + 0.85 * (txV / cap), 1)
					: txV
						? 0.6
						: 0.12
			const rxOp =
				cap && rxV != null
					? Math.min(0.15 + 0.85 * (rxV / cap), 1)
					: rxV
						? 0.6
						: 0.12

			const box = document.createElement("div")
			box.className = "port-box" + (p.state === "Down" ? " down" : "")
			box.title = `${t("ports.col_port")} ${p.pid} (${t("ports.popup_index")} ${p.index ?? "?"})`
			box.innerHTML = `<div class="bar tx" style="opacity:${txOp.toFixed(2)}"></div>
        <div class="bar rx" style="opacity:${rxOp.toFixed(2)}"></div>`
			box.addEventListener("click", e => showPortPopup(e, p, sw, metrics))
			face.appendChild(box)
		}
		card.appendChild(face)
		el.appendChild(card)
	}
}

// Rack order in the "Racks & Ports" view: by default by rack ID (the order in which
// the racks were created in the game), manually reorderable via drag & drop — the
// order is remembered as a list of rack IDs in localStorage. New racks (not yet
// in the saved order) are appended at the end sorted by ID.
const RACK_ORDER_KEY = "uptime-rack-order"
function _getRackOrder() {
	try {
		return JSON.parse(localStorage.getItem(RACK_ORDER_KEY) || "[]")
	} catch (e) {
		return []
	}
}
function _saveRackOrder(idsInOrder) {
	try {
		localStorage.setItem(RACK_ORDER_KEY, JSON.stringify(idsInOrder))
	} catch (e) {}
}
function _applyRackOrder(racks) {
	const byId = {}
	racks.forEach(r => (byId[r.id] = r))
	const savedOrder = _getRackOrder()
	const result = []
	const seen = new Set()
	for (const id of savedOrder) {
		if (byId[id] && !seen.has(id)) {
			result.push(byId[id])
			seen.add(id)
		}
	}
	const rest = racks.filter(r => !seen.has(r.id)).sort((a, b) => a.id - b.id)
	result.push(...rest)
	return result
}

// Drag & drop for manually reordering the rack cards (via the ⠿ drag handle). While
// a drag is in progress, the ~1x/second re-rendering of the view is paused, so the
// native drag operation doesn't get interrupted by a DOM rebuild mid-drag.
let _rackDragActive = false
function _bindRackDragHandlers(card, grid) {
	card.addEventListener("dragstart", e => {
		_rackDragActive = true
		card.classList.add("dragging")
		e.dataTransfer.effectAllowed = "move"
		e.dataTransfer.setData("text/plain", card.dataset.rackId)
	})
	card.addEventListener("dragend", () => {
		card.classList.remove("dragging")
		_rackDragActive = false
		const newOrder = [...grid.children].map(c => parseInt(c.dataset.rackId))
		_saveRackOrder(newOrder)
	})
	card.addEventListener("dragover", e => {
		e.preventDefault()
		const dragging = grid.querySelector(".dragging")
		if (!dragging || dragging === card) return
		const rect = card.getBoundingClientRect()
		const before = e.clientY - rect.top < rect.height / 2
		grid.insertBefore(dragging, before ? card : card.nextSibling)
	})
}

// Rack elevation view: each rack as its own U-slot diagram (1U grid, like in the
// game), all device types at their exact position (start_u/u_size from the save
// data). Layout is a responsive grid (more racks per row on wide windows),
// cards sorted by rack ID (default) or by the order remembered via drag & drop.
const RACK_ELEV_ROW_H = 13
function renderPortsRackElevation(metrics, saveData) {
	if (_rackDragActive) return
	const el = document.getElementById("portsRackElevationPanel")
	if (!el) return
	const racks = (saveData && saveData.racks) || []
	const switchDetails = (saveData && saveData.switch_details) || {}

	if (!racks.length) {
		el.innerHTML = `<div class="panel" style="color:var(--dim)">${t("ports.no_switches")}</div>`
		return
	}

	const sorted = _applyRackOrder(racks)

	// Derive per-device port assignment (for live TX/RX display in the popup) from port_map
	const portMap = (saveData && saveData.port_map) || {}
	const portsByOwner = {} // "kind:id" -> [ {pid, ...info} ]
	for (const pid of Object.keys(portMap)) {
		const info = portMap[pid]
		if (!info) continue
		const key = `${info.owner_kind}:${info.owner_id}`
		;(portsByOwner[key] = portsByOwner[key] || []).push({ pid, ...info })
	}

	el.innerHTML = ""
	const grid = document.createElement("div")
	grid.className = "rack-elevation-grid"
	el.appendChild(grid)

	for (const rack of sorted) {
		const capU = rack.capacity_u || 42
		const devices = rack.devices || []
		const uOccupied = devices.reduce((s, d) => s + d.u_size, 0)

		const card = document.createElement("div")
		card.className = "rack-elevation-card"
		card.draggable = true
		card.dataset.rackId = rack.id
		card.innerHTML = `
      <div class="rack-elevation-head">
        <span class="rack-elevation-drag-handle" title="${t("ports.drag_to_reorder")}">⠿</span>
        <span class="rack-elevation-name-click" style="cursor:pointer" title="Show all servers in this rack"><span class="rack-elevation-name">${_escOps(rack.name)}</span> <span class="dim">#${rack.id}</span></span>
        <span class="dim">AZ ${rack.az_id ?? "–"}</span>
      </div>
      <div class="rack-elevation-body" style="height:${capU * RACK_ELEV_ROW_H}px"></div>
      <div class="rack-elevation-footer">${uOccupied} / ${capU} U ${t("infra.u_used_suffix")} · ${devices.length} ${t("ports.rack_device_count_suffix")}</div>`
		const body = card.querySelector(".rack-elevation-body")
		_bindRackDragHandlers(card, grid)
		card
			.querySelector(".rack-elevation-name-click")
			.addEventListener("click", e => {
				e.stopPropagation()
				showRackDevicesPopup(rack, saveData)
			})

		for (let u = 1; u <= capU; u++) {
			const y = (capU - u) * RACK_ELEV_ROW_H
			const tick = document.createElement("div")
			tick.className = "rack-elevation-tick"
			tick.style.top = y + "px"
			tick.textContent = u
			body.appendChild(tick)
			const line = document.createElement("div")
			line.className = "rack-elevation-tick-line"
			line.style.top = y + "px"
			body.appendChild(line)
		}

		for (const dev of devices) {
			const top = (capU - dev.start_u - dev.u_size + 1) * RACK_ELEV_ROW_H
			const box = document.createElement("div")
			box.className = "rack-elevation-device"
			box.style.top = top + "px"
			box.style.height = dev.u_size * RACK_ELEV_ROW_H - 1 + "px"
			box.style.borderLeftColor = DEVICE_KIND_COLOR[dev.kind] || "var(--line)"
			const uRange =
				dev.u_size > 1
					? `U${dev.start_u - dev.u_size + 1}-${dev.start_u}`
					: `U${dev.start_u}`
			const statusIcon =
				(dev.powered ? "🟢" : "⚫") + (dev.in_maintenance ? "🔧" : "")
			box.innerHTML = `<span class="rack-elevation-device-status">${statusIcon}</span><span class="rack-elevation-device-name">${_escOps(dev.name)}</span><span class="rack-elevation-device-u dim">${uRange} · ${dev.u_size}U</span>`
			box.title = `${dev.name} (${dev.kind})`
			box.style.cursor = "pointer"
			box.addEventListener("click", e => {
				e.stopPropagation()
				showDeviceDetailModal(dev.kind, dev.id, saveData)
			})
			body.appendChild(box)
		}
		grid.appendChild(card)
	}
}

function _networkCableCount(ports) {
	return ports.filter(p => p.kind !== "Power" && p.connected).length
}

function showRackDevicePopup(evt, dev, rack, ports, metrics) {
	const popup = document.getElementById("topologyPopup")
	if (!popup) return
	evt.stopPropagation()
	const portRows =
		ports
			.map(p => {
				const txM = metrics[`port:${p.pid}:gbps_tx`]
				const tx = txM ? decodeLatest(txM).v : null
				return `<div class="pp-row"><span class="dim">${t("ports.col_port")} ${p.pid}</span><span>${tx != null ? fmt(tx, "Gbps") : "–"} · ${p.media || "–"}</span></div>`
			})
			.join("") || `<div class="dim">${t("ports.topology_no_links")}</div>`
	const cableCount = _networkCableCount(ports)
	const statusLine =
		`${dev.powered ? "🟢 " + t("devicepopup.power_on") : "⚫ " + t("devicepopup.power_off")}` +
		(dev.in_maintenance ? " · 🔧 Maintenance" : "") +
		` · ${t("devicepopup.cables_count", { n: cableCount })}` +
		(dev.status_live
			? ' <span class="dim" style="font-size:10px">(live)</span>'
			: ' <span class="dim" style="font-size:10px">(Save)</span>')
	popup.innerHTML = `
    <span class="pp-close">✕</span>
    <div class="pp-title">${_escOps(dev.name)}</div>
    <div class="pp-sub">${dev.kind} · ${_escOps(rack.name)} · U${dev.start_u}${dev.u_size > 1 ? "-" + (dev.start_u - dev.u_size + 1) : ""}</div>
    <div class="pp-sub">${statusLine}</div>
    <button id="devEditOpenBtn" class="diagnose-btn" style="margin:8px 0">${t("devicepopup.edit_btn")}</button>
    ${portRows}`
	popup.querySelector(".pp-close").addEventListener("click", () => {
		popup.style.display = "none"
	})
	popup.querySelector("#devEditOpenBtn").addEventListener("click", e => {
		popup.style.display = "none"
		showDeviceEditPopup(e, dev, rack, ports)
	})
	positionPopupAtCursor(popup, evt)
}

// ===== Device list for a rack (click on rack name in the elevation view) --
// ALL device types (Host/Switch/Gateway/Appliance), not just servers. =====
function _ensureModal(id) {
	let modal = document.getElementById(id)
	if (!modal) {
		modal = document.createElement("div")
		modal.id = id
		modal.className = "modal-overlay"
		document.body.appendChild(modal)
		modal.addEventListener("click", e => {
			if (e.target === modal) modal.style.display = "none"
		})
	}
	return modal
}

function _deviceFindIn(saveData, kind, id) {
	return ((saveData && saveData.devices_full) || []).find(
		d => d.kind === kind && d.id === id,
	)
}

function showRackDevicesPopup(rack, saveData) {
	const modal = _ensureModal("rackDevicesModal")
	const devices = ((saveData && saveData.devices_full) || []).filter(
		d => d.rack_id === rack.id,
	)
	const kindOrder = { Host: 0, Switch: 1, Gateway: 2, Appliance: 3 }
	devices.sort(
		(a, b) =>
			kindOrder[a.kind] - kindOrder[b.kind] ||
			(b.loads[0]?.pct || 0) - (a.loads[0]?.pct || 0),
	)
	const rows = devices
		.map(d => {
			const primary = d.loads && d.loads[0]
			return `<tr class="rack-server-row" data-kind="${d.kind}" data-id="${d.id}" style="cursor:pointer">
      <td><span style="color:${d.online ? "var(--green)" : "var(--red)"}">●</span> ${_escOps(d.name)}</td>
      <td><span style="color:${DEVICE_KIND_COLOR[d.kind] || "var(--dim)"};font-weight:700;font-size:10px">${d.kind}</span></td>
      <td class="dim">${_escOps(d.sku_name)}</td>
      <td>${d.online ? `<span class="badge-ok">${t("devicepopup.online")}</span>` : `<span class="badge-err">${t("devicepopup.offline")}</span>`}</td>
      <td class="mono-cell">${primary ? primary.pct.toFixed(1) + "% " + primary.label : "–"}</td>
      <td class="mono-cell">${d.condition_pct != null ? d.condition_pct.toFixed(0) + "%" : "–"}</td>
    </tr>`
		})
		.join("")
	modal.innerHTML = `
    <div class="modal-box modal-box-lg">
      <div class="modal-head">
        <div>
          <div style="font-size:16px;font-weight:800">${_escOps(rack.name)}</div>
          <div class="dim" style="font-size:11px">${devices.length} ${t("ports.rack_device_count_suffix")} · Rack #${rack.id} · AZ ${rack.az_id ?? "–"}</div>
        </div>
        <span class="pp-close">✕</span>
      </div>
      <table>
        <tr><th>${t("ports.col_device")}</th><th>${t("devicepopup.col_type")}</th><th>SKU</th><th>${t("problems.col_status")}</th><th>${t("devicepopup.col_load")}</th><th>${t("devicepopup.col_condition")}</th></tr>
        ${rows || `<tr><td colspan="6" class="dim">${t("devicepopup.no_devices_in_rack")}</td></tr>`}
      </table>
    </div>`
	modal.querySelector(".pp-close").addEventListener("click", () => {
		modal.style.display = "none"
	})
	modal.querySelectorAll(".rack-server-row").forEach(row => {
		row.addEventListener("click", () => {
			modal.style.display = "none"
			showDeviceDetailModal(
				row.dataset.kind,
				parseInt(row.dataset.id),
				saveData,
			)
		})
	})
	modal.style.display = "flex"
}

// ===== Device detail modal (Racks & Ports -> Rack -> device, or directly via click
// on a device in the rack elevation view, or from the Customer Detail tab
// via "which server does this run on?"). Works across kinds for
// Host/Switch/Gateway/Appliance -- 'kpis'/'loads'/'graphs' come already
// precomputed per device kind from server.py, the UI here is generic. =====
let _devDetailSub = "workloads"
let _devDetailRightView = "overview"

const DEVICE_DETAIL_SUBS = {
	Host: [
		["workloads", "Workloads"],
		["resources", "Resources"],
		["network", "Network"],
		["serviceplane", "Service Plane"],
	],
	Switch: [
		["resources", "Resources"],
		["network", "Network"],
	],
	Gateway: [
		["resources", "Resources"],
		["network", "Network"],
		["security", "Security"],
	],
	Appliance: [
		["resources", "Resources"],
		["network", "Network"],
		["security", "Security"],
	],
}

function _devKpiBadge(label, value, sub, color) {
	return `<div style="background:color-mix(in srgb,${color} 14%,transparent);border:1px solid color-mix(in srgb,${color} 30%,transparent);border-radius:8px;padding:6px 10px;min-width:90px">
    <div style="font-size:9px;font-weight:700;color:${color};letter-spacing:.04em">${label}</div>
    <div style="font-size:15px;font-weight:800;color:var(--text)">${value}</div>
    <div style="font-size:9px;color:var(--dim)">${sub}</div>
  </div>`
}

function _devSubtitle(d) {
	if (d.kind === "Host")
		return `${_escOps(d.sku_name)} · ${_escOps(d.arch)} · ${d.physical_vcpu} vCPU · ${_escOps(d.rack_name)}`
	if (d.kind === "Switch")
		return `${_escOps(d.sku_name)} · ${_escOps(d.role || "Switch")} · ${d.port_count} Ports · ${_escOps(d.rack_name)}`
	if (d.kind === "Gateway")
		return `${_escOps(d.sku_name)} · ${_escOps(d.form || "Gateway")} · ${_escOps(d.rack_name)}`
	if (d.kind === "Appliance")
		return `${_escOps(d.sku_name)} · ${_escOps(d.appliance_kind || "Appliance")} · ${_escOps(d.rack_name)}`
	return _escOps(d.rack_name)
}

function _hostWorkloadRows(h) {
	const svcClasses = new Set(h.service_classes || [])
	const rows = []
	for (const ten of h.tenants || []) {
		for (const s of ten.services_detail || []) {
			if (svcClasses.size && !svcClasses.has(s.class_tag)) continue
			rows.push({
				label: s.label || s.class_tag,
				tenantName: ten.name,
				tier: ten.tier,
				cls: s.class_tag,
				count: s.provisioned_count || 0,
				vcpu: s.vcpu || 0,
				memMb: s.memory_mb || 0,
				state: s.state || "?",
			})
		}
	}
	return rows
}

function _renderDeviceDetailLeft(d) {
	switch (_devDetailSub) {
		case "workloads": {
			const rows = _hostWorkloadRows(d)
			const trs = rows
				.map(
					r => `
        <tr>
          <td>${_escOps(r.label)}</td>
          <td><span class="tier-badge ${tierClass(r.tier)}">${_escOps(r.tenantName)}</span></td>
          <td class="dim mono-cell">${_escOps(r.cls)}</td>
          <td class="mono-cell">${r.count}</td>
          <td class="mono-cell">${r.vcpu} vCPU</td>
          <td class="mono-cell">${(r.memMb / 1024).toFixed(1)} GB</td>
          <td>${r.state === "Healthy" ? '<span class="badge-ok">Healthy</span>' : `<span class="badge-warn">${_escOps(r.state)}</span>`}</td>
        </tr>`,
				)
				.join("")
			return `<div class="dim" style="font-size:10px;margin-bottom:6px">${t("devicepopup.workloads_summary", { count: rows.length, tenants: (d.served_customer_ids || []).length })}</div>
        <table><tr><th>${t("devicepopup.col_workload")}</th><th>${t("devicepopup.col_tenant")}</th><th>${t("devicepopup.col_class")}</th><th>${t("devicepopup.col_count")}</th><th>${t("devicepopup.col_vcpu")}</th><th>${t("devicepopup.col_memory")}</th><th>${t("devicepopup.col_state")}</th></tr>
        ${trs || `<tr><td colspan="7" class="dim">${t("devicepopup.no_workloads")}</td></tr>`}</table>`
		}
		case "resources": {
			if (d.kind === "Host") {
				return `<div class="panel">${_opsKpiGrid([
					[
						t("devicepopup.vcpu_allocated"),
						(d.allocated_millivcpu / 1000).toFixed(1) + " / " + d.physical_vcpu,
					],
					[t("devicepopup.vcpu_free"), (d.free_vcpu_milli / 1000).toFixed(1)],
					[
						t("devicepopup.overcommit"),
						d.overcommit_target.toFixed(2) +
							"× (max " +
							d.overcommit_max.toFixed(1) +
							"×)",
					],
					[
						t("devicepopup.ram_free"),
						(d.free_mem_mb / 1024).toFixed(1) + " GB",
					],
					[
						t("devicepopup.ssd_free"),
						d.free_ssd_gb.toLocaleString(currentLocale()) + " GB",
					],
					[
						t("devicepopup.iops"),
						d.iops_actual.toLocaleString(currentLocale()) +
							" / " +
							d.iops_capacity.toLocaleString(currentLocale()),
					],
					[
						t("devicepopup.nics"),
						d.nic_modules_installed + " / " + d.nic_count,
					],
					[
						t("devicepopup.monthly_cost"),
						"$" + d.monthly_cost_dollars.toFixed(0),
					],
				])}</div>`
			}
			if (d.kind === "Switch") {
				return `<div class="panel">${_opsKpiGrid([
					[
						t("devicepopup.fabric_load"),
						fmt(d.fabric_load_gbps, "Gbps") +
							" / " +
							fmt(d.fabric_capacity_gbps, "Gbps"),
					],
					[t("devicepopup.ports_used"), d.used_ports + " / " + d.port_count],
					[t("devicepopup.port_capacity"), d.port_capacity_gbps + " Gbps"],
					[t("network.uplink_capacity"), d.uplink_capacity_gbps + " Gbps"],
					[t("devicepopup.role"), d.role || "–"],
					[
						t("devicepopup.broadcast_storm"),
						d.broadcast_storm
							? "⚠ " + t("ports.popup_yes")
							: t("ports.popup_no"),
						d.broadcast_storm ? "var(--red)" : null,
					],
					[
						t("devicepopup.saturated"),
						d.saturated ? "⚠ " + t("ports.popup_yes") : t("ports.popup_no"),
						d.saturated ? "var(--red)" : null,
					],
					[
						t("devicepopup.monthly_cost"),
						"$" + d.monthly_cost_dollars.toFixed(0),
					],
				])}</div>`
			}
			if (d.kind === "Gateway") {
				return `<div class="panel">${_opsKpiGrid([
					[
						t("devicepopup.fabric_load"),
						fmt(d.fabric_load_gbps, "Gbps") +
							" / " +
							fmt(d.fabric_capacity_gbps, "Gbps"),
					],
					[
						t("devicepopup.wan"),
						fmt(d.wan_egress_gbps, "Gbps") +
							" tx / " +
							fmt(d.wan_ingress_gbps, "Gbps") +
							" rx",
					],
					[
						t("devicepopup.lan"),
						fmt(d.lan_egress_gbps, "Gbps") +
							" tx / " +
							fmt(d.lan_ingress_gbps, "Gbps") +
							" rx",
					],
					[
						t("devicepopup.throttled_cap"),
						fmt(d.throttled_capacity_gbps, "Gbps"),
					],
					[
						t("devicepopup.lan_ports_used"),
						d.used_ports + " / " + d.lan_port_count,
					],
					[t("devicepopup.wan_policy"), d.wan_policy || "–"],
					[
						t("devicepopup.bgp"),
						d.bgp_capable
							? d.bgp_advertising
								? t("devicepopup.bgp_active")
								: t("devicepopup.bgp_capable_inactive")
							: t("devicepopup.bgp_not_capable"),
					],
					[
						t("devicepopup.monthly_cost"),
						"$" + d.monthly_cost_dollars.toFixed(0),
					],
				])}</div>`
			}
			// Appliance
			return `<div class="panel">${_opsKpiGrid([
				[
					t("devicepopup.fabric_load"),
					fmt(d.fabric_load_gbps, "Gbps") +
						" / " +
						fmt(d.fabric_capacity_gbps, "Gbps"),
				],
				[
					t("devicepopup.inspection_load"),
					fmt(d.inspection_load_gbps, "Gbps") +
						" / " +
						fmt(d.inspection_capacity_gbps, "Gbps"),
				],
				[t("devicepopup.inspection_state"), d.inspection_state || "–"],
				[t("devicepopup.dropped"), d.dropped_per_sec.toFixed(2) + "/s"],
				[t("devicepopup.events"), d.events_per_sec.toFixed(2) + "/s"],
				[t("devicepopup.scrubbed"), fmt(d.scrubbed_gbps, "Gbps")],
				[
					t("devicepopup.gateway_addon"),
					d.gateway_addon ? t("ports.popup_yes") : t("ports.popup_no"),
				],
				[
					t("devicepopup.monthly_cost"),
					"$" + d.monthly_cost_dollars.toFixed(0),
				],
			])}</div>`
		}
		case "network": {
			const prows = (d.ports || [])
				.map(
					p => `
        <tr><td class="dim mono-cell">${_escOps(p.label || "#" + p.index)}</td>
          <td class="dim">${_escOps(p.media || "–")}</td>
          <td>${p.state === "Up" ? '<span class="badge-ok">Up</span>' : '<span class="dim">Down</span>'}</td>
          <td class="mono-cell">${fmt(p.gbps_tx, "Gbps")}</td><td class="mono-cell">${fmt(p.gbps_rx, "Gbps")}</td>
          <td class="dim mono-cell">${p.link_capacity_gbps || "–"} Gbps</td></tr>`,
				)
				.join("")
			return `<table><tr><th>${t("ports.col_port")}</th><th>${t("devicepopup.col_medium")}</th><th>${t("problems.col_status")}</th><th>TX</th><th>RX</th><th>${t("ports.popup_capacity")}</th></tr>
        ${prows || `<tr><td colspan="6" class="dim">${t("devicepopup.no_ports")}</td></tr>`}</table>`
		}
		case "serviceplane": {
			const classes = d.service_classes || []
			return `<div class="panel"><h3>${t("devicepopup.service_plane_title")}</h3>
        ${
					classes.length
						? classes
								.map(
									c =>
										`<div class="pp-row"><span class="dim">${_escOps(c)}</span><span class="badge-ok">${t("devicepopup.active")}</span></div>`,
								)
								.join("")
						: `<p class="hint">${t("devicepopup.service_plane_hint")}</p>`
				}</div>`
		}
		case "security": {
			const threats = d.threats || []
			const trows = threats
				.map(
					th => `<tr><td>${_escOps(th.class || th.label || "?")}</td>
        <td class="mono-cell">${fmt(th.incoming, "")}${th.unit ? " " + _escOps(th.unit) : ""}</td>
        <td class="mono-cell">${fmt(th.mitigated, "")}${th.unit ? " " + _escOps(th.unit) : ""}</td></tr>`,
				)
				.join("")
			const fns = d.enabled_functions || d.owned_functions || []
			return `
        ${
					d.kind === "Gateway"
						? `<div class="panel"><h3>${t("devicepopup.firewall_title")}</h3>
          <div class="pp-row"><span class="dim">${t("devicepopup.builtin_firewall")}</span><span>${d.builtin_firewall_enabled ? `<span class="badge-ok">${t("devedit.on")}</span>` : `<span class="dim">${t("devedit.off")}</span>`}</span></div>
          ${(d.security_addons || []).length ? (d.security_addons || []).map(a => `<div class="pp-row"><span class="dim">${_escOps(a.addon || "Addon")}</span><span>${a.enabled ? t("devedit.on") : t("devedit.off")}</span></div>`).join("") : ""}
        </div>`
						: ""
				}
        ${fns.length ? `<div class="panel"><h3>${t("devicepopup.functions_title")}</h3>${fns.map(f => `<div class="pp-row"><span class="dim">${_escOps(f)}</span><span class="badge-ok">${t("devicepopup.active")}</span></div>`).join("")}</div>` : ""}
        <div class="panel"><h3>${t("devicepopup.threat_classes_title")}</h3>
          <table><tr><th>${t("devicepopup.col_class")}</th><th>${t("devicepopup.col_incoming")}</th><th>${t("devicepopup.col_mitigated")}</th></tr>${trows || `<tr><td colspan="3" class="dim">${t("devicepopup.no_active_threats")}</td></tr>`}</table>
        </div>`
		}
		default:
			return ""
	}
}

function _renderDeviceDetailRight(d, metrics) {
	const spark = (path, color) => {
		const m = metrics[path]
		const s = document.createElement("div")
		if (m) s.appendChild(sparkSvg(decodeAll(m), color, 260, 44))
		return s.outerHTML
	}
	if (_devDetailRightView === "graphs") {
		let html = ""
		for (const g of d.graphs || []) {
			if (g.tx_path) {
				const txM = metrics[g.tx_path],
					rxM = metrics[g.rx_path]
				const txLatest = txM ? decodeLatest(txM) : { v: null }
				const rxLatest = rxM ? decodeLatest(rxM) : { v: null }
				html += `<div class="panel">
          <div style="display:flex;justify-content:space-between"><h3>${_escOps(g.label.toUpperCase())}</h3><span class="mono-cell" style="color:${g.color}">${fmt(txLatest.v, g.unit)} tx</span></div>
          <div class="dim" style="font-size:10px;margin-bottom:4px">TX ${fmt(txLatest.v, g.unit)} · RX ${fmt(rxLatest.v, g.unit)}</div>
          ${spark(g.tx_path, g.color)}
        </div>`
			} else {
				const m = metrics[g.path]
				const latest = m ? decodeLatest(m) : { v: null }
				html += `<div class="panel">
          <div style="display:flex;justify-content:space-between"><h3>${_escOps(g.label.toUpperCase())}</h3><span class="mono-cell" style="color:${g.color}">${latest.v != null ? latest.v.toFixed(1) : "–"}${g.unit}</span></div>
          ${spark(g.path, g.color)}
        </div>`
			}
		}
		if (d.kind === "Host") {
			html += `<div class="panel">
        <div style="display:flex;justify-content:space-between"><h3>${t("devicepopup.storage_used_title")}</h3><span class="mono-cell" style="color:var(--amber)">${d.ssd_used_pct.toFixed(1)}%</span></div>
        <div class="prospect-fit-bar" style="margin-top:6px"><div style="width:${Math.min(100, d.ssd_used_pct)}%;background:var(--amber)"></div></div>
        <div class="dim" style="font-size:10px;margin-top:4px">${d.free_ssd_gb.toLocaleString(currentLocale())} ${t("devicepopup.gb_free_suffix")}</div>
      </div>`
		}
		return (
			html ||
			`<div class="panel"><p class="hint">${t("devicepopup.no_graphs")}</p></div>`
		)
	}
	// Overview (Health & Lifecycle + Traffic & Load) -- generic, fields can be
	// missing depending on device kind (e.g. condition_pct/age_hours not present for Gateway/Appliance).
	const cond = d.condition_pct
	const condCol =
		cond == null
			? "var(--dim)"
			: cond >= 90
				? "var(--green)"
				: cond >= 60
					? "var(--amber)"
					: "var(--red)"
	const loadBars = (d.loads || [])
		.map(
			l => `
    <div class="pp-row" style="margin-top:8px"><span class="dim">${_escOps(l.label)}</span><span class="mono-cell">${l.pct.toFixed(0)}%</span></div>
    <div class="prospect-fit-bar"><div style="width:${Math.min(100, l.pct)}%;background:${l.color}"></div></div>`,
		)
		.join("")
	return `
    <div class="panel">
      <div style="display:flex;justify-content:space-between;align-items:center"><h3>${t("devicepopup.health_lifecycle_title")}</h3>
        <span class="badge-ok">${d.online ? t("devicepopup.available") : t("devicepopup.offline")}</span></div>
      <div style="display:flex;justify-content:space-between;align-items:baseline;margin:6px 0">
        <span class="dim" style="font-size:11px">${t("devicepopup.condition")}</span>
        <span style="font-size:20px;font-weight:800;color:${condCol}">${cond != null ? cond.toFixed(0) + "%" : "–"}</span>
      </div>
      ${cond != null ? `<div class="prospect-fit-bar" style="margin-bottom:10px"><div style="width:${cond}%;background:${condCol}"></div></div>` : ""}
      ${
				d.kind === "Host"
					? `<div class="pp-row"><span class="dim">${t("devicepopup.placement")}</span><span>${_escOps(d.contention_state)}</span></div>
      <div class="pp-row"><span class="dim">${t("devicepopup.workloads_label")}</span><span>${d.vm_count} VMs${d.stranded_vm_count ? " · " + d.stranded_vm_count + " " + t("devicepopup.stranded_suffix") : ""}</span></div>`
					: ""
			}
      <div class="pp-row"><span class="dim">${t("spread.col_rack")}</span><span>${_escOps(d.rack_name)}</span></div>
      <div class="pp-row"><span class="dim">${t("devicepopup.position")}</span><span>U${d.start_u ?? "–"} · ${d.u_size}U</span></div>
      <div class="pp-row"><span class="dim">${t("devicepopup.age")}</span><span>${d.age_hours != null ? d.age_hours.toLocaleString(currentLocale()) + " h" : "–"}</span></div>
      <div class="pp-row"><span class="dim">${t("devicepopup.mtbf")}</span><span>${d.mtbf_hours != null ? d.mtbf_hours.toLocaleString(currentLocale()) + " h" : "–"}</span></div>
      <div class="pp-row"><span class="dim">${t("devicepopup.feeds")}</span><span>${d.power_feeds != null ? d.power_feeds + "×" : "–"}</span></div>
      <div class="pp-row"><span class="dim">${t("devicepopup.resale")}</span><span>$${(d.resale_dollars / 1000).toFixed(1)}K</span></div>
      <div class="pp-row"><span class="dim">${t("devicepopup.opex")}</span><span>$${d.monthly_cost_dollars.toFixed(0)}/mo</span></div>
    </div>
    <div class="panel">
      <h3>${t("devicepopup.traffic_load_title")}</h3>
      <div style="display:flex;gap:16px;margin:8px 0">
        <div><div class="dim" style="font-size:10px">${t("devicepopup.tx_egress")}</div><div class="mono-cell" style="font-size:14px">${fmt(d.egress_gbps, "Gbps")}</div></div>
        <div><div class="dim" style="font-size:10px">${t("devicepopup.rx_ingress")}</div><div class="mono-cell" style="font-size:14px">${fmt(d.ingress_gbps, "Gbps")}</div></div>
      </div>
      ${loadBars}
    </div>`
}

function showDeviceDetailModal(kind, id, saveData) {
	const modal = _ensureModal("hostDetailModal")
	const renderBody = () => {
		const d = _deviceFindIn(saveData, kind, id)
		if (!d) {
			modal.innerHTML = `<div class="modal-box"><p class="hint">${t("devicepopup.device_not_found")}</p></div>`
			return
		}
		const metrics = window._lastMetrics || {}
		const SUBS = DEVICE_DETAIL_SUBS[d.kind] || DEVICE_DETAIL_SUBS.Host
		if (!SUBS.some(([k]) => k === _devDetailSub)) _devDetailSub = SUBS[0][0]
		modal.innerHTML = `
      <div class="modal-box modal-box-lg host-detail-modal">
        <div class="modal-head" style="align-items:flex-start">
          <div>
            <div style="display:flex;align-items:center;gap:8px">
              <span style="color:${d.online ? "var(--green)" : "var(--red)"}">●</span>
              <span style="font-size:17px;font-weight:800">${_escOps(d.name)}</span>
              <span style="font-size:10px;font-weight:700;color:${DEVICE_KIND_COLOR[d.kind] || "var(--dim)"}">${d.kind}</span>
              ${d.online ? `<span class="badge-ok">${t("devicepopup.online")}</span>` : `<span class="badge-err">${t("devicepopup.offline")}</span>`}
            </div>
            <div class="dim" style="font-size:11px;margin-top:2px">${_devSubtitle(d)}</div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-left:auto">
            ${(d.kpis || []).map(k => _devKpiBadge(k.label, k.value, k.sub, k.color)).join("")}
          </div>
          <button id="hostDetailEditBtn" class="diagnose-btn" style="margin-left:8px">${t("devicepopup.edit_btn")}</button>
          <span class="pp-close" style="margin-left:4px">✕</span>
        </div>
        <div class="host-detail-grid">
          <div class="host-detail-left">
            <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px" id="hostDetailSubNav">
              ${SUBS.map(([k, l]) => `<button class="infra-view-btn${_devDetailSub === k ? " active" : ""}" data-sub="${k}">${l}</button>`).join("")}
            </div>
            <div id="hostDetailLeftBody">${_renderDeviceDetailLeft(d)}</div>
          </div>
          <div class="host-detail-right">
            <div style="display:flex;gap:6px;margin-bottom:10px" id="hostDetailRightNav">
              <button class="infra-view-btn${_devDetailRightView === "overview" ? " active" : ""}" data-view="overview">${t("devicepopup.overview_tab")}</button>
              <button class="infra-view-btn${_devDetailRightView === "graphs" ? " active" : ""}" data-view="graphs">${t("devicepopup.graphs_tab")}</button>
            </div>
            <div id="hostDetailRightBody">${_renderDeviceDetailRight(d, metrics)}</div>
          </div>
        </div>
      </div>`
		modal.querySelector(".pp-close").addEventListener("click", () => {
			modal.style.display = "none"
		})
		modal.querySelector("#hostDetailEditBtn").addEventListener("click", e => {
			// Modal stays open -- the edit popup (.port-popup, z-index:1000) lays itself
			// on top, no need to navigate back like before (which used to close the whole modal).
			const dev = {
				id: d.id,
				name: d.name,
				kind: d.kind,
				powered: d.powered,
				in_maintenance: false,
				status_live: true,
			}
			const rackObj = { id: d.rack_id, name: d.rack_name }
			showDeviceEditPopup(e, dev, rackObj, d.ports || [])
		})
		modal.querySelector("#hostDetailSubNav").addEventListener("click", e => {
			const btn = e.target.closest("button[data-sub]")
			if (!btn) return
			_devDetailSub = btn.dataset.sub
			renderBody()
		})
		modal.querySelector("#hostDetailRightNav").addEventListener("click", e => {
			const btn = e.target.closest("button[data-view]")
			if (!btn) return
			_devDetailRightView = btn.dataset.view
			renderBody()
		})
	}
	renderBody()
	modal.style.display = "flex"
	modal._hostDetailRefresh = renderBody
	modal._hostDetailKind = kind
	modal._hostDetailId = id
}

// While the modal is open, keep graphs/overview updated on every poll (like the
// other live panels) -- without losing the currently active sub-view/tab selection.
function _refreshOpenHostDetailModal() {
	const modal = document.getElementById("hostDetailModal")
	if (modal && modal.style.display === "flex" && modal._hostDetailRefresh)
		modal._hostDetailRefresh()
}

// ===== Device edit popup: only real native commands, take effect immediately, no
// save reload needed (see mod_commands.gd for the allowlist). Kind string
// (Host/Switch/Gateway/Appliance/Edd/Rack) comes 1:1 from server.py
// (topology_rack_devices, see _add_elevation) and is reused for RenameDevice
// -- only confirmed working for "Rack" in the real game,
// experimental for the other kinds (an error message from the game will indicate it).
const HOMING_SERVICES = ["", "vm", "db", "obj", "fn", "k8s", "cdn", "lb"]

function showDeviceEditPopup(evt, dev, rack, ports) {
	const popup = document.getElementById("deviceEditPopup")
	if (!popup) return
	evt.stopPropagation()

	const cableCount = _networkCableCount(ports || [])
	const statusLine =
		`${dev.powered ? "🟢 " + t("devicepopup.power_on") : "⚫ " + t("devicepopup.power_off")}` +
		(dev.in_maintenance ? " · 🔧 Maintenance" : "") +
		` · ${t("devicepopup.cables_count", { n: cableCount })}` +
		(dev.status_live
			? ' <span class="dim" style="font-size:10px">(live)</span>'
			: ' <span class="dim" style="font-size:10px">(Save)</span>')

	let body = `
    <div class="pp-row" style="gap:8px;align-items:center">
      <input type="text" id="devEditNameInput" value="${_escOps(dev.name).replace(/"/g, "&quot;")}" style="flex:1;background:var(--panel2);border:1px solid var(--line);border-radius:6px;color:var(--text);font-family:inherit;font-size:12px;padding:5px 8px">
      <button id="devEditRenameBtn" class="diagnose-btn">${t("devedit.rename")}</button>
    </div>`

	if (dev.kind === "Host") {
		body += `
    <div class="pp-row" style="gap:6px;margin-top:8px">
      <button id="devEditMaintOnBtn" class="diagnose-btn">${t("devedit.maint_on")}</button>
      <button id="devEditMaintOffBtn" class="diagnose-btn">${t("devedit.maint_off")}</button>
    </div>
    <div class="pp-row" style="gap:6px;margin-top:6px">
      <button id="devEditNicAbBtn" class="diagnose-btn">${t("devedit.nic_ab")}</button>
      <button id="devEditNicIndBtn" class="diagnose-btn">${t("devedit.nic_ind")}</button>
    </div>
    <div class="dim" style="font-size:10px;margin-top:10px">${t("devedit.homing_title")}</div>
    <div class="pp-row" style="gap:6px;margin-top:4px;align-items:center">
      <select id="devEditScopeKind" style="background:var(--panel2);border:1px solid var(--line);border-radius:6px;color:var(--text);font-size:12px;padding:4px">
        <option value="any">any</option>
        <option value="default">default</option>
        <option value="vrf">vrf</option>
        <option value="tier">tier</option>
      </select>
      <input type="number" id="devEditScopeId" placeholder="scope_id" style="width:80px;background:var(--panel2);border:1px solid var(--line);border-radius:6px;color:var(--text);font-size:12px;padding:4px">
      <select id="devEditService" style="background:var(--panel2);border:1px solid var(--line);border-radius:6px;color:var(--text);font-size:12px;padding:4px">
        ${HOMING_SERVICES.map(s => `<option value="${s}">${s || t("devedit.homing_none_option")}</option>`).join("")}
      </select>
    </div>
    <div class="pp-row" style="gap:6px;margin-top:6px">
      <button id="devEditDedicateBtn" class="diagnose-btn">${t("devedit.homing_set")}</button>
      <button id="devEditReleaseBtn" class="diagnose-btn">${t("devedit.homing_release")}</button>
    </div>`
	} else if (dev.kind === "Gateway") {
		body += `
    <div class="pp-row" style="gap:6px;margin-top:8px">
      <button id="devEditFwOnBtn" class="diagnose-btn">${t("devedit.fw_on")}</button>
      <button id="devEditFwOffBtn" class="diagnose-btn">${t("devedit.fw_off")}</button>
    </div>
    <div class="dim" style="font-size:10px;margin-top:10px">${t("devedit.addon_title")}</div>
    <div class="pp-row" style="gap:6px;margin-top:4px">
      <input type="text" id="devEditAddonInput" placeholder="addon key" style="flex:1;background:var(--panel2);border:1px solid var(--line);border-radius:6px;color:var(--text);font-size:12px;padding:5px 8px">
      <button id="devEditAddonOnBtn" class="diagnose-btn">${t("devedit.on")}</button>
      <button id="devEditAddonOffBtn" class="diagnose-btn">${t("devedit.off")}</button>
    </div>`
	} else if (dev.kind === "Appliance") {
		body += `
    <div class="pp-row" style="gap:6px;margin-top:8px">
      <button id="devEditInspOnBtn" class="diagnose-btn">${t("devedit.insp_on")}</button>
      <button id="devEditInspOffBtn" class="diagnose-btn">${t("devedit.insp_off")}</button>
    </div>
    <div class="dim" style="font-size:10px;margin-top:10px">${t("devedit.license_title")}</div>
    <div class="pp-row" style="gap:6px;margin-top:4px">
      <input type="text" id="devEditLicInput" placeholder="function" style="flex:1;background:var(--panel2);border:1px solid var(--line);border-radius:6px;color:var(--text);font-size:12px;padding:5px 8px">
      <button id="devEditLicOnBtn" class="diagnose-btn">${t("devedit.on")}</button>
      <button id="devEditLicOffBtn" class="diagnose-btn">${t("devedit.off")}</button>
    </div>`
	}

	popup.innerHTML = `
    <span class="pp-close">✕</span>
    <div class="pp-title">${t("devedit.edit_title", { name: _escOps(dev.name) })}</div>
    <div class="pp-sub">${dev.kind} · ${_escOps(rack.name)}</div>
    <div class="pp-sub">${statusLine}</div>
    ${body}
    <div id="devEditResult" class="dim" style="font-size:11px;margin-top:10px"></div>`

	popup.querySelector(".pp-close").addEventListener("click", () => {
		popup.style.display = "none"
	})

	const report = res => {
		const el = popup.querySelector("#devEditResult")
		if (el)
			el.textContent =
				(res && res.ok ? t("devedit.result_ok") : t("devedit.result_err")) +
				((res && res.message) || "")
	}
	const send = (type, args, label) =>
		sendGameCommand(type, args, { label, onDone: report })

	popup.querySelector("#devEditRenameBtn").addEventListener("click", () => {
		const name = popup.querySelector("#devEditNameInput").value.trim()
		if (!name) return
		send(
			"RenameDevice",
			{ kind: dev.kind, id: dev.id, name },
			t("devedit.rename"),
		)
	})

	if (dev.kind === "Host") {
		popup
			.querySelector("#devEditMaintOnBtn")
			.addEventListener("click", () =>
				send(
					"SetHostMaintenance",
					{ host_id: dev.id, on: true },
					t("devedit.maint_on"),
				),
			)
		popup
			.querySelector("#devEditMaintOffBtn")
			.addEventListener("click", () =>
				send(
					"SetHostMaintenance",
					{ host_id: dev.id, on: false },
					t("devedit.maint_off"),
				),
			)
		popup
			.querySelector("#devEditNicAbBtn")
			.addEventListener("click", () =>
				send(
					"SetHostNicTeam",
					{ host_id: dev.id, mode: "ActiveBackup" },
					"NIC Team",
				),
			)
		popup
			.querySelector("#devEditNicIndBtn")
			.addEventListener("click", () =>
				send(
					"SetHostNicTeam",
					{ host_id: dev.id, mode: "Independent" },
					"NIC Team",
				),
			)
		popup.querySelector("#devEditDedicateBtn").addEventListener("click", () => {
			const scope_kind = popup.querySelector("#devEditScopeKind").value
			const scope_id =
				parseInt(popup.querySelector("#devEditScopeId").value) || 0
			const service = popup.querySelector("#devEditService").value
			send(
				"DedicateHosts",
				{ host_ids: [dev.id], scope_kind, scope_id, scope_tier: "", service },
				"Homing",
			)
		})
		popup
			.querySelector("#devEditReleaseBtn")
			.addEventListener("click", () =>
				send(
					"ReleaseHostDedication",
					{ host_ids: [dev.id] },
					t("devedit.homing_release"),
				),
			)
	} else if (dev.kind === "Gateway") {
		popup
			.querySelector("#devEditFwOnBtn")
			.addEventListener("click", () =>
				send(
					"SetGatewayFirewall",
					{ gateway_id: dev.id, enabled: true },
					"Firewall",
				),
			)
		popup
			.querySelector("#devEditFwOffBtn")
			.addEventListener("click", () =>
				send(
					"SetGatewayFirewall",
					{ gateway_id: dev.id, enabled: false },
					"Firewall",
				),
			)
		popup.querySelector("#devEditAddonOnBtn").addEventListener("click", () => {
			const addon = popup.querySelector("#devEditAddonInput").value.trim()
			if (!addon) return
			send(
				"SetGatewayAddon",
				{ gateway_id: dev.id, addon, enabled: true },
				"Addon",
			)
		})
		popup.querySelector("#devEditAddonOffBtn").addEventListener("click", () => {
			const addon = popup.querySelector("#devEditAddonInput").value.trim()
			if (!addon) return
			send(
				"SetGatewayAddon",
				{ gateway_id: dev.id, addon, enabled: false },
				"Addon",
			)
		})
	} else if (dev.kind === "Appliance") {
		popup
			.querySelector("#devEditInspOnBtn")
			.addEventListener("click", () =>
				send(
					"SetApplianceInspection",
					{ appliance_id: dev.id, enabled: true },
					"Inspection",
				),
			)
		popup
			.querySelector("#devEditInspOffBtn")
			.addEventListener("click", () =>
				send(
					"SetApplianceInspection",
					{ appliance_id: dev.id, enabled: false },
					"Inspection",
				),
			)
		popup.querySelector("#devEditLicOnBtn").addEventListener("click", () => {
			const fn = popup.querySelector("#devEditLicInput").value.trim()
			if (!fn) return
			send(
				"SetApplianceLicense",
				{ appliance_id: dev.id, function: fn, enabled: true },
				"License",
			)
		})
		popup.querySelector("#devEditLicOffBtn").addEventListener("click", () => {
			const fn = popup.querySelector("#devEditLicInput").value.trim()
			if (!fn) return
			send(
				"SetApplianceLicense",
				{ appliance_id: dev.id, function: fn, enabled: false },
				"License",
			)
		})
	}

	positionPopupAtCursor(popup, evt)
}

// ===== Ports: cable topology (rack <-> rack, aggregated from port_map "connected") =====
const TOPOLOGY_MEDIA_COLORS = {
	Rj45: "#6b7280",
	Sfp28: "#4dc3ff",
	SfpPlus: "#7c5cd6",
	Qsfp28: "#4cd97b",
	QsfpDD: "#ffb454",
}
function _topologyMediaColor(media) {
	return TOPOLOGY_MEDIA_COLORS[media] || "#9aa4b2"
}
function _topologyDominantMedia(mediaCounts) {
	let best = null,
		bestN = -1
	for (const [m, n] of Object.entries(mediaCounts || {})) {
		if (n > bestN) {
			best = m
			bestN = n
		}
	}
	return best
}

let _topologySubView = (function () {
	try {
		return localStorage.getItem("uptime-topology-subview") || "map"
	} catch (e) {
		return "map"
	}
})()

function _bindTopologySubViewToggle() {
	const box = document.getElementById("topologySubViewToggle")
	if (!box || box.dataset.bound) return
	box.dataset.bound = "1"
	box.querySelectorAll(".infra-view-btn").forEach(btn => {
		btn.addEventListener("click", () => {
			_topologySubView = btn.dataset.subview
			try {
				localStorage.setItem("uptime-topology-subview", _topologySubView)
			} catch (e) {}
			renderPortsTopology(_lastTopologyMetrics || {}, _lastTopologySaveData)
		})
	})
}

let _lastTopologyMetrics = null,
	_lastTopologySaveData = null
function renderPortsTopology(metrics, saveData) {
	_lastTopologyMetrics = metrics
	_lastTopologySaveData = saveData
	_bindTopologySubViewToggle()
	document
		.querySelectorAll("#topologySubViewToggle .infra-view-btn")
		.forEach(btn => {
			btn.classList.toggle("active", btn.dataset.subview === _topologySubView)
		})
	const scrollEl = document.getElementById("topologyScroll")
	const devicesGridEl = document.getElementById("topologyDevicesGrid")
	const allDevicesEl = document.getElementById("topologyAllDevicesScroll")
	if (scrollEl)
		scrollEl.style.display = _topologySubView === "map" ? "" : "none"
	if (devicesGridEl)
		devicesGridEl.style.display = _topologySubView === "devices" ? "" : "none"
	if (allDevicesEl)
		allDevicesEl.style.display = _topologySubView === "alldevices" ? "" : "none"

	const devicesByRack = (saveData && saveData.topology_rack_devices) || {}
	if (_topologySubView === "devices") {
		renderTopologyDevicesView(devicesByRack)
		return
	}
	if (_topologySubView === "alldevices") {
		renderTopologyAllDevicesView(
			(saveData && saveData.topology_device_graph) || { nodes: [], edges: [] },
		)
		return
	}

	const svg = document.getElementById("topologySvg")
	const legendEl = document.getElementById("topologyLegend")
	if (!svg) return

	const links = (saveData && saveData.topology_rack_links) || []

	// Legend (built once, doesn't change per poll)
	if (legendEl && !legendEl.dataset.built) {
		legendEl.dataset.built = "1"
		legendEl.innerHTML = Object.keys(TOPOLOGY_MEDIA_COLORS)
			.map(
				m =>
					`<span class="topology-legend-item"><span class="topology-legend-dot" style="background:${_topologyMediaColor(m)}"></span>${m}</span>`,
			)
			.join("")
	}

	if (!links.length) {
		svg.innerHTML = ""
		svg.setAttribute("viewBox", "0 0 400 100")
		const t1 = document.createElementNS("http://www.w3.org/2000/svg", "text")
		t1.setAttribute("x", 10)
		t1.setAttribute("y", 40)
		t1.setAttribute("fill", "var(--dim)")
		t1.setAttribute("font-size", "12")
		t1.textContent = t("ports.topology_no_links") || "–"
		svg.appendChild(t1)
		return
	}

	// Nodes = all racks that appear in at least one edge or one device statistic
	const nodeIds = new Set()
	links.forEach(l => {
		nodeIds.add(l.rack_a)
		nodeIds.add(l.rack_b)
	})
	Object.keys(devicesByRack).forEach(k => nodeIds.add(parseInt(k)))
	const nameOf = id => {
		const l = links.find(l => l.rack_a === id || l.rack_b === id)
		if (l) return l.rack_a === id ? l.rack_a_name : l.rack_b_name
		return (devicesByRack[String(id)] || {}).rack_name || "Rack #" + id
	}
	const orderedIds = _orderRacksFromUplink([...nodeIds], links, nameOf)
	const nodes = orderedIds.map(id => ({ id, name: nameOf(id) }))
	const idxOf = {}
	nodes.forEach((n, i) => (idxOf[n.id] = i))

	const SPACING = 130,
		MARGIN = 70,
		NODE_Y = 300,
		TOP_PAD = 40
	const width = MARGIN * 2 + Math.max(0, nodes.length - 1) * SPACING
	const maxSpan = Math.max(
		1,
		...links.map(l => Math.abs(idxOf[l.rack_a] - idxOf[l.rack_b])),
	)
	const height = NODE_Y + 60
	const xOf = i => MARGIN + i * SPACING

	const maxCap = Math.max(1, ...links.map(l => l.capacity_gbps))

	const firstBuild = !svg.dataset.zoomBound
	if (firstBuild) svg.setAttribute("viewBox", `0 0 ${width} ${height}`)
	svg.innerHTML = ""
	const ns = "http://www.w3.org/2000/svg"

	// Edges (Bezier arcs over the rack row, similar to the backbone view in the game)
	for (const l of links) {
		const i = idxOf[l.rack_a],
			j = idxOf[l.rack_b]
		const x1 = xOf(Math.min(i, j)),
			x2 = xOf(Math.max(i, j))
		const span = Math.abs(i - j)
		const arcH = TOP_PAD + (span / maxSpan) * (NODE_Y - TOP_PAD - 20)
		const cx = (x1 + x2) / 2,
			cy = NODE_Y - arcH
		const strokeW = Math.max(1.5, Math.min(9, (l.capacity_gbps / maxCap) * 9))
		const dom = _topologyDominantMedia(l.media)
		const path = document.createElementNS(ns, "path")
		path.setAttribute("d", `M ${x1} ${NODE_Y} Q ${cx} ${cy} ${x2} ${NODE_Y}`)
		path.setAttribute("fill", "none")
		path.setAttribute("stroke", _topologyMediaColor(dom))
		path.setAttribute("stroke-width", strokeW.toFixed(1))
		path.setAttribute("stroke-opacity", "0.55")
		path.style.cursor = "pointer"
		path.addEventListener("mouseenter", () =>
			path.setAttribute("stroke-opacity", "0.95"),
		)
		path.addEventListener("mouseleave", () =>
			path.setAttribute("stroke-opacity", "0.55"),
		)
		path.addEventListener("click", e => showTopologyLinkPopup(e, l))
		svg.appendChild(path)
	}

	// Knoten (Racks)
	nodes.forEach((n, i) => {
		const x = xOf(i)
		const g = document.createElementNS(ns, "g")
		g.style.cursor = "pointer"
		const circle = document.createElementNS(ns, "circle")
		circle.setAttribute("cx", x)
		circle.setAttribute("cy", NODE_Y)
		circle.setAttribute("r", 6)
		circle.setAttribute("fill", "var(--panel2)")
		circle.setAttribute("stroke", "var(--accent)")
		circle.setAttribute("stroke-width", "2")
		g.appendChild(circle)
		const label = document.createElementNS(ns, "text")
		label.setAttribute("x", x)
		label.setAttribute("y", NODE_Y + 22)
		label.setAttribute("text-anchor", "middle")
		label.setAttribute("font-size", "10")
		label.setAttribute("fill", "var(--text)")
		label.setAttribute("transform", `rotate(35 ${x} ${NODE_Y + 22})`)
		label.textContent = n.name
		g.appendChild(label)
		g.addEventListener("click", e =>
			showTopologyRackPopup(e, n, devicesByRack[String(n.id)]),
		)
		svg.appendChild(g)
	})
	_makeSvgZoomable(svg)
	_bindTopologyZoomControls("topologyScroll", svg)
}

// Makes a topology SVG zoomable/pannable (mouse wheel = zoom to cursor, drag = pan),
// via direct viewBox manipulation — without an external library. Bound only once
// per SVG element (dataset.zoomBound); subsequent redraws (e.g. on new save data)
// leave the current zoom/pan position untouched, except on the very first build.
function _makeSvgZoomable(svg) {
	if (!svg || svg.dataset.zoomBound) return
	svg.dataset.zoomBound = "1"
	const vb = svg.viewBox.baseVal
	const natural = { x: vb.x, y: vb.y, w: vb.width, h: vb.height }
	const setViewBox = (x, y, w, h) =>
		svg.setAttribute("viewBox", `${x} ${y} ${w} ${h}`)
	const clamp = (w, h) => {
		const minW = natural.w * 0.15,
			maxW = natural.w * 5
		if (w < minW) {
			h *= minW / w
			w = minW
		}
		if (w > maxW) {
			h *= maxW / w
			w = maxW
		}
		return [w, h]
	}

	svg.addEventListener(
		"wheel",
		e => {
			e.preventDefault()
			const cur = svg.viewBox.baseVal
			const rect = svg.getBoundingClientRect()
			const mx = cur.x + ((e.clientX - rect.left) / rect.width) * cur.width
			const my = cur.y + ((e.clientY - rect.top) / rect.height) * cur.height
			const factor = e.deltaY > 0 ? 1.15 : 1 / 1.15
			let [newW, newH] = clamp(cur.width * factor, cur.height * factor)
			const newX = mx - (mx - cur.x) * (newW / cur.width)
			const newY = my - (my - cur.y) * (newH / cur.height)
			setViewBox(newX, newY, newW, newH)
		},
		{ passive: false },
	)

	let dragging = false,
		lastX = 0,
		lastY = 0,
		moved = false
	svg.addEventListener("mousedown", e => {
		dragging = true
		moved = false
		lastX = e.clientX
		lastY = e.clientY
		svg.style.cursor = "grabbing"
	})
	window.addEventListener("mousemove", e => {
		if (!dragging) return
		if (Math.abs(e.clientX - lastX) > 2 || Math.abs(e.clientY - lastY) > 2)
			moved = true
		const cur = svg.viewBox.baseVal
		const rect = svg.getBoundingClientRect()
		if (!rect.width || !rect.height) return
		const dx = ((e.clientX - lastX) / rect.width) * cur.width
		const dy = ((e.clientY - lastY) / rect.height) * cur.height
		setViewBox(cur.x - dx, cur.y - dy, cur.width, cur.height)
		lastX = e.clientX
		lastY = e.clientY
	})
	window.addEventListener("mouseup", () => {
		dragging = false
		svg.style.cursor = "grab"
	})
	// Prevents a drag from accidentally being registered as a click on a node/edge
	svg.addEventListener(
		"click",
		e => {
			if (moved) {
				e.stopPropagation()
				moved = false
			}
		},
		true,
	)
	svg.style.cursor = "grab"

	svg._resetZoom = () => setViewBox(natural.x, natural.y, natural.w, natural.h)
	svg._zoomBy = factor => {
		const cur = svg.viewBox.baseVal
		const cx = cur.x + cur.width / 2,
			cy = cur.y + cur.height / 2
		const [newW, newH] = clamp(cur.width * factor, cur.height * factor)
		setViewBox(cx - newW / 2, cy - newH / 2, newW, newH)
	}
}

// Adds a small zoom toolbar (+/-/reset) at the top right of the scroll container and
// wires it up to the respective SVG. Built only once per container.
function _bindTopologyZoomControls(containerId, svg) {
	const container = document.getElementById(containerId)
	if (!container || container.querySelector(".topology-zoom-controls")) return
	const box = document.createElement("div")
	box.className = "topology-zoom-controls"
	box.innerHTML = `<button data-act="in" title="Zoom In">+</button><button data-act="reset" title="Reset">⤢</button><button data-act="out" title="Zoom Out">−</button>`
	box
		.querySelector('[data-act="in"]')
		.addEventListener("click", () => svg._zoomBy && svg._zoomBy(1 / 1.3))
	box
		.querySelector('[data-act="out"]')
		.addEventListener("click", () => svg._zoomBy && svg._zoomBy(1.3))
	box
		.querySelector('[data-act="reset"]')
		.addEventListener("click", () => svg._resetZoom && svg._resetZoom())
	container.style.position = "relative"
	container.appendChild(box)
}

// Orders racks starting from the "Uplink Rack" (hub) and then always continues to the
// strongest not-yet-placed neighbor (greedy by total capacity) — this makes the
// topology display visibly "flow" from the uplink rack outward to the other racks,
// instead of being purely alphabetical.
function _orderRacksFromUplink(ids, links, nameOfFn) {
	const capBetween = {}
	links.forEach(l => {
		const key = [l.rack_a, l.rack_b].sort((a, b) => a - b).join("|")
		capBetween[key] = (capBetween[key] || 0) + l.capacity_gbps
	})
	const capOf = (a, b) =>
		capBetween[[a, b].sort((x, y) => x - y).join("|")] || 0
	const byNameAsc = (a, b) =>
		(nameOfFn(a) || "").localeCompare(nameOfFn(b) || "", undefined, {
			numeric: true,
		})

	const start = ids.find(id =>
		(nameOfFn(id) || "").toLowerCase().includes("uplink"),
	)
	if (start === undefined) return [...ids].sort(byNameAsc)

	const ordered = [start]
	const remaining = new Set(ids.filter(id => id !== start))
	while (remaining.size) {
		let best = null,
			bestCap = -1
		for (const placed of ordered) {
			for (const cand of remaining) {
				const c = capOf(placed, cand)
				if (c > bestCap) {
					bestCap = c
					best = cand
				}
			}
		}
		if (best === null || bestCap <= 0) {
			ordered.push(...[...remaining].sort(byNameAsc))
			break
		}
		ordered.push(best)
		remaining.delete(best)
	}
	return ordered
}

const DEVICE_KIND_ORDER = {
	Switch: 0,
	Gateway: 1,
	Appliance: 2,
	Edd: 3,
	Host: 4,
}
const DEVICE_KIND_COLOR = {
	Switch: "var(--cyan)",
	Gateway: "var(--amber)",
	Appliance: "var(--red)",
	Edd: "var(--violet)",
	Host: "var(--green)",
}

// Full device graph (all hosts/switches/gateways/appliances/EDDs + every single
// cable connection between them) — racks as columns, devices as stacked rows
// within the column, edges as flowing Bezier curves between the columns.
function renderTopologyAllDevicesView(graph) {
	const svg = document.getElementById("topologyAllDevicesSvg")
	if (!svg) return
	const nodes = graph.nodes || [],
		edges = graph.edges || []
	if (!nodes.length) {
		svg.innerHTML = ""
		svg.setAttribute("viewBox", "0 0 400 100")
		const t1 = document.createElementNS("http://www.w3.org/2000/svg", "text")
		t1.setAttribute("x", 10)
		t1.setAttribute("y", 40)
		t1.setAttribute("fill", "var(--dim)")
		t1.setAttribute("font-size", "12")
		t1.textContent = t("ports.topology_no_links") || "–"
		svg.appendChild(t1)
		return
	}

	// Sort racks as columns — starting from the uplink rack, then always continuing to the
	// strongest not-yet-placed neighbor rack (like in the card view).
	const rackNames = {}
	const nodeById = {}
	nodes.forEach(n => {
		rackNames[n.rack_id] = n.rack_name
		nodeById[n.id] = n
	})
	const interRackCap = {} // "rackA|rackB" -> capacity
	for (const e of edges) {
		const na = nodeById[e.a],
			nb = nodeById[e.b]
		if (!na || !nb || na.rack_id === nb.rack_id) continue
		const key = [na.rack_id, nb.rack_id].sort((x, y) => x - y).join("|")
		interRackCap[key] = (interRackCap[key] || 0) + e.capacity_gbps
	}
	const rackLinksForOrdering = Object.entries(interRackCap).map(
		([key, cap]) => {
			const [a, b] = key.split("|").map(Number)
			return { rack_a: a, rack_b: b, capacity_gbps: cap }
		},
	)
	const rackIds = _orderRacksFromUplink(
		Object.keys(rackNames).map(Number),
		rackLinksForOrdering,
		id => rackNames[id],
	).map(String)
	const colOf = {}
	rackIds.forEach((rid, i) => (colOf[rid] = i))

	const byRack = {}
	nodes.forEach(n => (byRack[n.rack_id] = byRack[n.rack_id] || []).push(n))
	Object.values(byRack).forEach(list =>
		list.sort(
			(a, b) =>
				(DEVICE_KIND_ORDER[a.kind] ?? 9) - (DEVICE_KIND_ORDER[b.kind] ?? 9) ||
				a.name.localeCompare(b.name, undefined, { numeric: true }),
		),
	)

	const COL_W = 190,
		ROW_H = 22,
		MARGIN = 20,
		TOP = 30
	const maxRows = Math.max(1, ...Object.values(byRack).map(l => l.length))
	const width = MARGIN * 2 + rackIds.length * COL_W
	const height = TOP + maxRows * ROW_H + 30

	const pos = {} // node.id -> {x,y}
	rackIds.forEach(rid => {
		const col = colOf[rid]
		byRack[rid].forEach((n, row) => {
			pos[n.id] = { x: MARGIN + col * COL_W + 8, y: TOP + row * ROW_H }
		})
	})

	const firstBuild = !svg.dataset.zoomBound
	if (firstBuild) svg.setAttribute("viewBox", `0 0 ${width} ${height}`)
	svg.style.width = "100%"
	svg.style.height = "100%"
	svg.innerHTML = ""
	const ns = "http://www.w3.org/2000/svg"

	// Rack column titles
	rackIds.forEach(rid => {
		const col = colOf[rid]
		const label = document.createElementNS(ns, "text")
		label.setAttribute("x", MARGIN + col * COL_W + 8)
		label.setAttribute("y", 16)
		label.setAttribute("font-size", "10")
		label.setAttribute("font-weight", "700")
		label.setAttribute("fill", "var(--dim)")
		label.textContent = rackNames[rid] || "–"
		svg.appendChild(label)
	})

	const maxCap = Math.max(1, ...edges.map(e => e.capacity_gbps))
	const byId = {}
	nodes.forEach(n => (byId[n.id] = n))

	// Edges first (lie below the nodes)
	for (const e of edges) {
		const p1 = pos[e.a],
			p2 = pos[e.b]
		if (!p1 || !p2) continue
		const x1 = p1.x + 75,
			y1 = p1.y + 8,
			x2 = p2.x + 75,
			y2 = p2.y + 8
		const strokeW = Math.max(1, Math.min(6, (e.capacity_gbps / maxCap) * 6))
		const dom = _topologyDominantMedia(e.media)
		const cx = (x1 + x2) / 2
		const path = document.createElementNS(ns, "path")
		path.setAttribute(
			"d",
			`M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`,
		)
		path.setAttribute("fill", "none")
		path.setAttribute("stroke", _topologyMediaColor(dom))
		path.setAttribute("stroke-width", strokeW.toFixed(1))
		path.setAttribute("stroke-opacity", "0.5")
		path.style.cursor = "pointer"
		path.addEventListener("mouseenter", () =>
			path.setAttribute("stroke-opacity", "0.9"),
		)
		path.addEventListener("mouseleave", () =>
			path.setAttribute("stroke-opacity", "0.5"),
		)
		path.addEventListener("click", ev =>
			showTopologyDeviceEdgePopup(ev, e, byId[e.a], byId[e.b]),
		)
		svg.appendChild(path)
	}

	// Nodes as small labeled pills
	for (const n of nodes) {
		const p = pos[n.id]
		if (!p) continue
		const g = document.createElementNS(ns, "g")
		g.style.cursor = "pointer"
		const rect = document.createElementNS(ns, "rect")
		rect.setAttribute("x", p.x)
		rect.setAttribute("y", p.y)
		rect.setAttribute("width", 150)
		rect.setAttribute("height", 16)
		rect.setAttribute("rx", 4)
		rect.setAttribute("fill", "var(--panel2)")
		rect.setAttribute("stroke", DEVICE_KIND_COLOR[n.kind] || "var(--line)")
		rect.setAttribute("stroke-width", "1.5")
		g.appendChild(rect)
		const label = document.createElementNS(ns, "text")
		label.setAttribute("x", p.x + 5)
		label.setAttribute("y", p.y + 11.5)
		label.setAttribute("font-size", "9")
		label.setAttribute("fill", "var(--text)")
		label.textContent = n.name.length > 20 ? n.name.slice(0, 19) + "…" : n.name
		g.appendChild(label)
		g.addEventListener("click", ev => showTopologyDeviceNodePopup(ev, n, edges))
		svg.appendChild(g)
	}
	_makeSvgZoomable(svg)
	_bindTopologyZoomControls("topologyAllDevicesScroll", svg)
}

function showTopologyDeviceEdgePopup(evt, edge, nodeA, nodeB) {
	const popup = document.getElementById("topologyPopup")
	if (!popup) return
	evt.stopPropagation()
	const mediaRows = Object.entries(edge.media || {})
		.sort((a, b) => b[1] - a[1])
		.map(
			([m, n]) =>
				`<div class="pp-row"><span class="dim" style="display:flex;align-items:center;gap:5px"><span class="topology-legend-dot" style="background:${_topologyMediaColor(m)}"></span>${m}</span><span>${n}×</span></div>`,
		)
		.join("")
	popup.innerHTML = `
    <span class="pp-close">✕</span>
    <div class="pp-title">${nodeA ? nodeA.name : edge.a} ↔ ${nodeB ? nodeB.name : edge.b}</div>
    <div class="pp-row"><span class="dim">${t("ports.topology_cable_count")}</span><span>${edge.cable_count}</span></div>
    <div class="pp-row"><span class="dim">${t("ports.topology_total_capacity")}</span><span>${edge.capacity_gbps.toFixed(0)} Gbps</span></div>
    <div style="margin:8px 0 4px;font-size:10px;color:var(--dim);text-transform:uppercase;letter-spacing:.05em">${t("ports.topology_media_breakdown")}</div>
    ${mediaRows}`
	popup.querySelector(".pp-close").addEventListener("click", () => {
		popup.style.display = "none"
	})
	positionPopupAtCursor(popup, evt)
}

function showTopologyDeviceNodePopup(evt, node, allEdges) {
	const popup = document.getElementById("topologyPopup")
	if (!popup) return
	evt.stopPropagation()
	const connEdges = allEdges.filter(e => e.a === node.id || e.b === node.id)
	const rows =
		connEdges
			.map(e => {
				const otherId = e.a === node.id ? e.b : e.a
				const dom = _topologyDominantMedia(e.media)
				return `<div class="pp-row"><span class="dim">${otherId}</span><span>${e.capacity_gbps.toFixed(0)} Gbps · ${dom}</span></div>`
			})
			.join("") || `<div class="dim">${t("ports.topology_no_links")}</div>`
	popup.innerHTML = `
    <span class="pp-close">✕</span>
    <div class="pp-title">${_escOps(node.name)}</div>
    <div class="pp-sub">${node.kind} · ${_escOps(node.rack_name)}</div>
    <div style="margin:8px 0 4px;font-size:10px;color:var(--dim);text-transform:uppercase;letter-spacing:.05em">${connEdges.length} ${t("ports.topology_cable_count")}</div>
    ${rows}`
	popup.querySelector(".pp-close").addEventListener("click", () => {
		popup.style.display = "none"
	})
	positionPopupAtCursor(popup, evt)
}

// Alternative view to the SVG map: flat list "devices per rack" (connection type +
// count + capacity), for a quick overview without scrolling/zooming in the map.
function renderTopologyDevicesView(devicesByRack) {
	const grid = document.getElementById("topologyDevicesGrid")
	if (!grid) return
	const racks = Object.entries(devicesByRack).sort((a, b) =>
		a[1].rack_name.localeCompare(b[1].rack_name, undefined, { numeric: true }),
	)
	if (!racks.length) {
		grid.innerHTML = `<div class="panel" style="color:var(--dim)">${t("ports.topology_no_links")}</div>`
		return
	}
	grid.innerHTML = ""
	for (const [rackId, data] of racks) {
		const card = document.createElement("div")
		card.className = "problem-card warn"
		card.style.borderLeftColor = "var(--accent)"
		const rows = Object.entries(data.devices || {})
			.sort((a, b) => b[1].count - a[1].count)
			.map(([kind, v]) => {
				const mediaStr = Object.entries(v.media || {})
					.sort((a, b) => b[1] - a[1])
					.map(([m, n]) => `${n}× ${m}`)
					.join(", ")
				return `<div class="reason"><span class="dim">${kind}</span><span style="font-weight:700">${v.count} (${v.capacity_gbps.toFixed(0)} Gbps)</span></div>
          <div style="font-size:10px;color:var(--dim);margin:-2px 0 4px">${mediaStr}</div>`
			})
			.join("")
		card.innerHTML = `
      <div class="problem-card-head"><span class="problem-card-name">${_escOps(data.rack_name)}</span></div>
      <div class="problem-card-reasons">${rows}</div>`
		grid.appendChild(card)
	}
}

function showTopologyLinkPopup(evt, link) {
	const popup = document.getElementById("topologyPopup")
	if (!popup) return
	evt.stopPropagation()
	const mediaRows = Object.entries(link.media || {})
		.sort((a, b) => b[1] - a[1])
		.map(
			([m, n]) =>
				`<div class="pp-row"><span class="dim" style="display:flex;align-items:center;gap:5px"><span class="topology-legend-dot" style="background:${_topologyMediaColor(m)}"></span>${m}</span><span>${n}×</span></div>`,
		)
		.join("")
	popup.innerHTML = `
    <span class="pp-close">✕</span>
    <div class="pp-title">${_escOps(link.rack_a_name)} ↔ ${_escOps(link.rack_b_name)}</div>
    <div class="pp-row"><span class="dim">${t("ports.topology_cable_count")}</span><span>${link.cable_count}</span></div>
    <div class="pp-row"><span class="dim">${t("ports.topology_total_capacity")}</span><span>${link.capacity_gbps.toFixed(0)} Gbps</span></div>
    <div style="margin:8px 0 4px;font-size:10px;color:var(--dim);text-transform:uppercase;letter-spacing:.05em">${t("ports.topology_media_breakdown")}</div>
    ${mediaRows}`
	popup.querySelector(".pp-close").addEventListener("click", () => {
		popup.style.display = "none"
	})
	positionPopupAtCursor(popup, evt)
}

function showTopologyRackPopup(evt, node, deviceStats) {
	const popup = document.getElementById("topologyPopup")
	if (!popup) return
	evt.stopPropagation()
	const devices = (deviceStats && deviceStats.devices) || {}
	const rows = Object.entries(devices)
		.sort((a, b) => b[1].count - a[1].count)
		.map(([kind, v]) => {
			const mediaStr = Object.entries(v.media || {})
				.sort((a, b) => b[1] - a[1])
				.map(([m, n]) => `${n}× ${m}`)
				.join(", ")
			return `<div class="pp-row"><span class="dim">${kind}</span><span>${v.count} (${v.capacity_gbps.toFixed(0)} Gbps)</span></div>
        <div style="font-size:10px;color:var(--dim);margin:-4px 0 6px">${mediaStr}</div>`
		})
		.join("")
	popup.innerHTML = `
    <span class="pp-close">✕</span>
    <div class="pp-title">${_escOps(node.name)}</div>
    ${rows || `<div class="dim" style="margin-top:6px">${t("ports.topology_no_links")}</div>`}`
	popup.querySelector(".pp-close").addEventListener("click", () => {
		popup.style.display = "none"
	})
	positionPopupAtCursor(popup, evt)
}

function showPortPopup(evt, portInfo, switchInfo, metrics) {
	const popup = document.getElementById("portPopup")
	if (!popup) return
	evt.stopPropagation()

	const txM = metrics[`port:${portInfo.pid}:gbps_tx`]
	const rxM = metrics[`port:${portInfo.pid}:gbps_rx`]
	const txVals = txM ? decodeAll(txM) : []
	const rxVals = rxM ? decodeAll(rxM) : []
	const txLatest = txM ? decodeLatest(txM) : { v: null, unit: "Gbps" }
	const rxLatest = rxM ? decodeLatest(rxM) : { v: null, unit: "Gbps" }

	popup.innerHTML = `
    <span class="pp-close">✕</span>
    <div class="pp-title">${t("ports.col_port")} ${portInfo.pid}</div>
    <div class="pp-sub">${_escOps(switchInfo.name)} · ${_escOps(switchInfo.rack)}</div>
    <div class="pp-row"><span class="dim">${t("ports.popup_index")}</span><span>${portInfo.index ?? "–"}</span></div>
    <div class="pp-row"><span class="dim">${t("ports.popup_media")}</span><span>${portInfo.media ?? "–"}</span></div>
    <div class="pp-row"><span class="dim">${t("ports.popup_capacity")}</span><span>${portInfo.link_capacity_gbps ? portInfo.link_capacity_gbps + " Gbps" : "–"}</span></div>
    <div class="pp-row"><span class="dim">${t("ports.popup_status")}</span><span style="color:${portInfo.state === "Up" ? "var(--green)" : "var(--red)"}">${portInfo.state ?? "–"}</span></div>
    <div class="pp-row"><span class="dim">${t("ports.popup_connected")}</span><span>${portInfo.connected ? t("ports.popup_yes") : t("ports.popup_no")}</span></div>
    <div class="pp-row"><span class="dim">${t("ports.popup_tx_now")}</span><span style="color:var(--cyan)">${fmt(txLatest.v, txLatest.unit)}</span></div>
    <div class="pp-row"><span class="dim">${t("ports.popup_rx_now")}</span><span style="color:var(--accent2)">${fmt(rxLatest.v, rxLatest.unit)}</span></div>
    <div style="margin-top:8px" id="ppSparkTx"></div>
    <div style="margin-top:4px" id="ppSparkRx"></div>`

	if (txVals.length > 1)
		popup
			.querySelector("#ppSparkTx")
			.appendChild(sparkSvg(txVals, "var(--cyan)", 228, 34))
	if (rxVals.length > 1)
		popup
			.querySelector("#ppSparkRx")
			.appendChild(sparkSvg(rxVals, "var(--accent2)", 228, 34))

	popup.querySelector(".pp-close").addEventListener("click", () => {
		popup.style.display = "none"
	})
	positionPopupAtCursor(popup, evt)
}

// Positions a popup relative to <main> (position:relative) at the
// mouse position, clamped to the visible area. Shared by the
// port and switch popups, so both move along when the content is scrolled
// instead of sticking to the screen (main is a normal block within .mainwrap).
function positionPopupAtCursor(popup, evt) {
	popup.style.display = "block"
	const mainEl = document.querySelector("main")
	const mainRect = mainEl.getBoundingClientRect()
	const pw = popup.offsetWidth || 260,
		ph = popup.offsetHeight || 260
	let left = evt.clientX - mainRect.left + 14
	let top = evt.clientY - mainRect.top + 14
	if (evt.clientX + pw + 14 > window.innerWidth - 8)
		left = evt.clientX - mainRect.left - pw - 14
	if (evt.clientY + ph + 14 > window.innerHeight - 8)
		top = evt.clientY - mainRect.top - ph - 14
	popup.style.left = Math.max(0, left) + "px"
	popup.style.top = Math.max(0, top) + "px"
}

let _switchPopupTab = "details"
function showSwitchPopup(evt, detail, sw, metrics) {
	const popup = document.getElementById("switchPopup")
	if (!popup) return
	evt.stopPropagation()
	const ports = (sw && sw.ports) || []

	if (!detail) {
		popup.innerHTML = `<span class="pp-close">✕</span>
      <div class="pp-title">${_escOps(sw.name)}</div>
      <div class="pp-sub">${_escOps(sw.rack)}</div>
      <div class="dim" style="margin-top:8px">${t("ports.switch_no_details") || "–"}</div>`
		popup.querySelector(".pp-close").addEventListener("click", () => {
			popup.style.display = "none"
		})
		positionPopupAtCursor(popup, evt)
		return
	}

	const util =
		detail.fabric_capacity_gbps > 0
			? Math.min(
					100,
					(detail.fabric_load_gbps / detail.fabric_capacity_gbps) * 100,
				)
			: null

	const tabsHtml = ports.length
		? `
    <div class="pp-tabs">
      <button class="pp-tab-btn ${_switchPopupTab === "details" ? "active" : ""}" data-tab="details">${t("ports.switch_tab_details")}</button>
      <button class="pp-tab-btn ${_switchPopupTab === "ports" ? "active" : ""}" data-tab="ports">${t("ports.switch_tab_ports")} (${ports.length})</button>
    </div>`
		: ""

	const detailsHtml = `
      <div class="pp-row"><span class="dim">${t("ports.switch_role")}</span><span>${detail.role || "–"}${detail.switch_class ? " (" + detail.switch_class + ")" : ""}</span></div>
      <div class="pp-row"><span class="dim">${t("ports.switch_ports")}</span><span>${detail.port_count || "–"}${detail.port_capacity_gbps ? " × " + detail.port_capacity_gbps + " Gbps" : ""}</span></div>
      <div class="pp-row"><span class="dim">${t("ports.switch_fabric_capacity")}</span><span>${detail.fabric_capacity_gbps ? detail.fabric_capacity_gbps + " Gbps" : "–"}</span></div>
      <div class="pp-row"><span class="dim">${t("ports.switch_fabric_load")}</span><span style="color:${detail.fabric_saturated ? "var(--red)" : "var(--text)"}">${detail.fabric_load_gbps != null ? detail.fabric_load_gbps.toFixed(2) + " Gbps" + (util != null ? " (" + util.toFixed(0) + "%)" : "") : "–"}</span></div>
      <div class="pp-row"><span class="dim">${t("ports.switch_power")}</span><span>${detail.power_w ? detail.power_w + " W" : "–"}</span></div>
      <div class="pp-row"><span class="dim">${t("ports.switch_u_size")}</span><span>${detail.u_size ? detail.u_size + "U" : "–"}</span></div>
      <div class="pp-row"><span class="dim">${t("ports.switch_psu_fan")}</span><span>${detail.psu_count || "–"} PSU / ${detail.fan_count || "–"} Fan</span></div>
      <div class="pp-row"><span class="dim">${t("ports.popup_status")}</span><span style="color:${detail.powered ? "var(--green)" : "var(--red)"}">${detail.powered ? t("ports.switch_powered_on") : t("ports.switch_powered_off")}</span></div>
      <div class="pp-row"><span class="dim">${t("network.cables")}</span><span>${_networkCableCount(ports)}</span></div>
      <div class="pp-row"><span class="dim">${t("ports.popup_tx_now")}</span><span style="color:var(--cyan)">${detail.egress_gbps != null ? detail.egress_gbps.toFixed(2) + " Gbps" : "–"}</span></div>
      <div class="pp-row"><span class="dim">${t("ports.popup_rx_now")}</span><span style="color:var(--accent2)">${detail.ingress_gbps != null ? detail.ingress_gbps.toFixed(2) + " Gbps" : "–"}</span></div>`

	const portsHtml =
		`<div class="pp-port-list">` +
		ports
			.slice()
			.sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
			.map(p => {
				const txM = metrics && metrics[`port:${p.pid}:gbps_tx`]
				const rxM = metrics && metrics[`port:${p.pid}:gbps_rx`]
				const tx = txM ? decodeLatest(txM).v : null
				const rx = rxM ? decodeLatest(rxM).v : null
				const down = p.state === "Down"
				return `<div class="pp-port-row ${down ? "down" : ""}">
        <span class="dim">#${p.index ?? "?"}</span>
        <span class="pp-port-media dim">${p.media || "–"}</span>
        <span style="color:var(--cyan)">${tx != null ? fmt(tx, "Gbps") : "–"}</span>
        <span style="color:var(--accent2)">${rx != null ? fmt(rx, "Gbps") : "–"}</span>
      </div>`
			})
			.join("") +
		`</div>`

	popup.innerHTML = `
    <span class="pp-close">✕</span>
    <div class="pp-title">${_escOps(detail.name)}</div>
    <div class="pp-sub">${_escOps(detail.sku_name) || "–"} · ${_escOps(detail.rack_name)}</div>
    <button id="switchEditOpenBtn" class="diagnose-btn" style="margin:8px 0">${t("devicepopup.edit_btn")}</button>
    ${tabsHtml}
    <div class="pp-tab-body">${_switchPopupTab === "ports" && ports.length ? portsHtml : detailsHtml}</div>`

	popup.querySelectorAll(".pp-tab-btn").forEach(btn => {
		btn.addEventListener("click", e => {
			e.stopPropagation()
			_switchPopupTab = btn.dataset.tab
			showSwitchPopup(evt, detail, sw, metrics)
		})
	})
	popup.querySelector(".pp-close").addEventListener("click", () => {
		popup.style.display = "none"
	})
	popup.querySelector("#switchEditOpenBtn").addEventListener("click", e => {
		popup.style.display = "none"
		showDeviceEditPopup(
			e,
			{
				id: detail.id,
				kind: "Switch",
				name: detail.name,
				powered: detail.powered,
				in_maintenance: false,
			},
			{ name: detail.rack_name },
			ports,
		)
	})
	positionPopupAtCursor(popup, evt)
}

document.addEventListener("click", e => {
	const portPopup = document.getElementById("portPopup")
	if (
		portPopup &&
		portPopup.style.display !== "none" &&
		!e.target.closest("#portPopup") &&
		!e.target.closest(".port-box")
	) {
		portPopup.style.display = "none"
	}
	const switchPopup = document.getElementById("switchPopup")
	if (
		switchPopup &&
		switchPopup.style.display !== "none" &&
		!e.target.closest("#switchPopup") &&
		!e.target.closest(".switch-card-name") &&
		!e.target.closest(".rack-elevation-device")
	) {
		switchPopup.style.display = "none"
	}
	const topologyPopup = document.getElementById("topologyPopup")
	if (
		topologyPopup &&
		topologyPopup.style.display !== "none" &&
		!e.target.closest("#topologyPopup") &&
		!e.target.closest("#topologySvg") &&
		!e.target.closest("#topologyAllDevicesSvg") &&
		!e.target.closest(".rack-elevation-device")
	) {
		topologyPopup.style.display = "none"
	}
	const deviceEditPopup = document.getElementById("deviceEditPopup")
	if (
		deviceEditPopup &&
		deviceEditPopup.style.display !== "none" &&
		!e.target.closest("#deviceEditPopup") &&
		!e.target.closest(".rack-elevation-device")
	) {
		deviceEditPopup.style.display = "none"
	}
})

// ===== Render Infra =====
let _infraView = (function () {
	try {
		return localStorage.getItem("uptime-infra-view") || "gallery"
	} catch (e) {
		return "gallery"
	}
})()
const _ipcGroupSort = {}

function _bindInfraViewToggle() {
	const box = document.getElementById("infraViewToggle")
	if (!box || box.dataset.bound) return
	box.dataset.bound = "1"
	box.querySelectorAll(".infra-view-btn").forEach(btn => {
		btn.addEventListener("click", () => {
			_infraView = btn.dataset.view
			try {
				localStorage.setItem("uptime-infra-view", _infraView)
			} catch (e) {}
			renderInfra(window._lastMetrics || {}, window._lastSaveData)
		})
	})
}

function _syncInfraViewButtons() {
	document.querySelectorAll(".infra-view-btn").forEach(btn => {
		btn.classList.toggle("active", btn.dataset.view === _infraView)
	})
	document
		.querySelectorAll("#infraRacks, #infraAzs, #infraRegions")
		.forEach(el => {
			el.classList.toggle("view-list", _infraView === "list")
		})
}

function renderInfra(metrics, sd) {
	_bindInfraViewToggle()
	_syncInfraViewButtons()
	window._lastMetrics = metrics
	window._lastSaveData = sd

	// ── Racks — from the save file (all 20+), enriched with IPC metrics ──
	const racksEl = document.getElementById("infraRacks")
	racksEl.innerHTML = ""
	const saveRacks = sd && sd.racks ? sd.racks : []

	if (!saveRacks.length) {
		// Fallback: IPC metrics only
		renderIpcGroup("rack", "infraRacks", "var(--accent)", metrics)
	} else if (_infraView === "list") {
		_renderRacksList(racksEl, saveRacks, metrics)
	} else {
		for (const r of saveRacks) {
			const card = document.createElement("div")
			card.className = "infra-card"
			card.style.minWidth = "260px"

			// Live egress from IPC if available
			const ipcKey = `rack:${r.id}:egress_gbps`
			const ipcM = metrics[ipcKey]
			const liveEgress = ipcM ? decodeLatest(ipcM).v : null
			const sparkVals = ipcM ? decodeAll(ipcM) : []
			const egress = liveEgress !== null ? liveEgress : r.egress_gbps
			const egSrc = liveEgress !== null ? "● live" : "○ save"
			const egCol = liveEgress !== null ? "var(--accent)" : "var(--dim)"

			// Health indicators
			const downPct = r.host_count > 0 ? (r.hosts_down / r.host_count) * 100 : 0
			const statusCol =
				r.hosts_down > 0
					? "var(--red)"
					: r.hosts_contended > 0
						? "var(--amber)"
						: "var(--green)"
			const statusTxt =
				r.hosts_down > 0
					? `${r.hosts_down} ${t("infra.hosts_down")}`
					: r.hosts_contended > 0
						? `${r.hosts_contended} ${t("infra.hosts_clog")}`
						: t("infra.hosts_ok")

			// U utilization bar
			const uPct = Math.min(r.u_pct_est || 0, 100)
			const uCol =
				uPct >= 90 ? "var(--red)" : uPct >= 70 ? "var(--amber)" : "var(--green)"

			card.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:6px">
          <div>
            <div class="infra-title">${r.name || "Rack #" + r.id}</div>
            <div style="font-size:10px;color:var(--dim)">ID ${r.id} · AZ ${r.az_id ?? "–"}</div>
          </div>
          <span style="font-size:10px;font-weight:700;color:${statusCol};background:color-mix(in srgb,${statusCol} 15%,transparent);padding:2px 6px;border-radius:4px">${statusTxt}</span>
        </div>
        <div style="font-size:22px;font-weight:800;color:var(--accent);font-family:monospace;margin-bottom:2px">
          ${egress > 0 ? egress.toFixed(2) + ' <span style="font-size:12px">Gbps</span>' : "–"}
          <span style="font-size:10px;color:${egCol};margin-left:4px">${egSrc}</span>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px 12px;margin:8px 0;font-size:11px">
          <span style="color:var(--dim)">${t("infra.col_hosts")}</span>
          <span style="font-family:monospace;font-weight:700">${r.host_count}</span>
          <span style="color:var(--dim)">${t("infra.col_ingress")}</span>
          <span style="font-family:monospace">${r.ingress_gbps > 0 ? r.ingress_gbps.toFixed(2) + " Gbps" : "–"}</span>
          <span style="color:var(--dim)">${t("infra.col_ram")}</span>
          <span style="font-family:monospace">${r.vm_used_mb >= 1024 ? (r.vm_used_mb / 1024).toFixed(1) + " GB" : r.vm_used_mb + " MB"}</span>
          <span style="color:var(--dim)">${t("infra.col_vcpu")}</span>
          <span style="font-family:monospace">${r.vm_used_vcpu > 0 ? r.vm_used_vcpu.toFixed(1) : "–"}</span>
          <span style="color:var(--dim)">${t("infra.col_ssd")}</span>
          <span style="font-family:monospace">${r.ssd_used_gb > 0 ? r.ssd_used_gb.toFixed(0) + " GB" : "–"}</span>
          <span style="color:var(--dim)">${t("infra.col_power")}</span>
          <span style="font-family:monospace">${r.power_budget_w ? (r.power_budget_w / 1000).toFixed(0) + " kW" : "–"}</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px;margin-top:4px">
          <span style="font-size:10px;color:var(--dim)">${t("infra.col_uslot")}</span>
          <div style="flex:1;height:5px;background:var(--line);border-radius:3px;position:relative">
            <div style="position:absolute;left:0;top:0;height:100%;width:${uPct}%;background:${uCol};border-radius:3px"></div>
          </div>
          <span style="font-size:10px;font-family:monospace;color:${uCol}">${uPct.toFixed(0)}%</span>
        </div>`

			if (sparkVals.length > 1) {
				const sparkDiv = document.createElement("div")
				sparkDiv.style.marginTop = "8px"
				sparkDiv.appendChild(sparkSvg(sparkVals, "var(--accent)", 260, 35))
				card.appendChild(sparkDiv)
			}
			racksEl.appendChild(card)
		}
	}

	// ── AZ and region — from IPC metrics ──
	renderIpcGroup("az", "infraAzs", "var(--cyan)", metrics)
	renderIpcGroup("region", "infraRegions", "var(--accent2)", metrics)
}

let _racksSortCol = "egress"
let _racksSortAsc = false

const _RACKS_LIST_COLS = [
	{ key: "name", label: "Rack" },
	{ key: "az", label: "AZ" },
	{ key: "status", label: "Status" },
	{ key: "egress", label: "Egress" },
	{ key: "ingress", label: "Ingress" },
	{ key: "hosts", label: "Hosts" },
	{ key: "ram", label: "RAM" },
	{ key: "vcpu", label: "vCPU" },
	{ key: "ssd", label: "SSD" },
	{ key: "power", label: "Power" },
	{ key: "u", label: "U-Slot" },
]

function _renderRacksList(el, saveRacks, metrics) {
	const rows = saveRacks.map(r => {
		const ipcM = metrics[`rack:${r.id}:egress_gbps`]
		const liveEgress = ipcM ? decodeLatest(ipcM).v : null
		const egress = liveEgress !== null ? liveEgress : r.egress_gbps
		const statusRank = r.hosts_down > 0 ? 2 : r.hosts_contended > 0 ? 1 : 0
		return { r, egress, statusRank }
	})

	const col = _racksSortCol,
		asc = _racksSortAsc
	rows.sort((a, b) => {
		let va, vb
		switch (col) {
			case "name":
				va = (a.r.name || "").toLowerCase()
				vb = (b.r.name || "").toLowerCase()
				break
			case "az":
				va = a.r.az_id ?? -1
				vb = b.r.az_id ?? -1
				break
			case "status":
				va = a.statusRank
				vb = b.statusRank
				break
			case "ingress":
				va = a.r.ingress_gbps || 0
				vb = b.r.ingress_gbps || 0
				break
			case "hosts":
				va = a.r.host_count || 0
				vb = b.r.host_count || 0
				break
			case "ram":
				va = a.r.vm_used_mb || 0
				vb = b.r.vm_used_mb || 0
				break
			case "vcpu":
				va = a.r.vm_used_vcpu || 0
				vb = b.r.vm_used_vcpu || 0
				break
			case "ssd":
				va = a.r.ssd_used_gb || 0
				vb = b.r.ssd_used_gb || 0
				break
			case "power":
				va = a.r.power_budget_w || 0
				vb = b.r.power_budget_w || 0
				break
			case "u":
				va = a.r.u_pct_est || 0
				vb = b.r.u_pct_est || 0
				break
			default:
				va = a.egress || 0
				vb = b.egress || 0
		}
		if (va < vb) return asc ? -1 : 1
		if (va > vb) return asc ? 1 : -1
		return 0
	})

	const table = document.createElement("table")
	const thead = document.createElement("thead")
	const headTr = document.createElement("tr")
	for (const c of _RACKS_LIST_COLS) {
		const th = document.createElement("th")
		th.className = "sortable"
		const active = col === c.key
		if (active) th.style.color = "var(--accent)"
		th.textContent = c.label + (active ? (asc ? " ↑" : " ↓") : " ▲▼")
		th.addEventListener("click", () => {
			if (_racksSortCol === c.key) _racksSortAsc = !_racksSortAsc
			else {
				_racksSortCol = c.key
				_racksSortAsc = c.key === "name" || c.key === "az"
			}
			renderInfra(window._lastMetrics || {}, window._lastSaveData)
		})
		headTr.appendChild(th)
	}
	thead.appendChild(headTr)
	table.appendChild(thead)
	const tbody = document.createElement("tbody")
	table.appendChild(tbody)

	for (const { r, egress } of rows) {
		const statusCol =
			r.hosts_down > 0
				? "var(--red)"
				: r.hosts_contended > 0
					? "var(--amber)"
					: "var(--green)"
		const statusTxt =
			r.hosts_down > 0
				? `${r.hosts_down} ${t("infra.hosts_down")}`
				: r.hosts_contended > 0
					? `${r.hosts_contended} ${t("infra.hosts_clog")}`
					: t("infra.hosts_ok")
		const uPct = Math.min(r.u_pct_est || 0, 100)
		const uCol =
			uPct >= 90 ? "var(--red)" : uPct >= 70 ? "var(--amber)" : "var(--green)"
		const tr = document.createElement("tr")
		tr.innerHTML = `
      <td style="font-weight:600">${r.name || "Rack #" + r.id}<div class="dim" style="font-size:10px">ID ${r.id}</div></td>
      <td class="dim">${r.az_id ?? "–"}</td>
      <td><span style="color:${statusCol};font-weight:700;font-size:11px">${statusTxt}</span></td>
      <td class="mono-cell">${egress > 0 ? egress.toFixed(2) + " Gbps" : "–"}</td>
      <td class="mono-cell">${r.ingress_gbps > 0 ? r.ingress_gbps.toFixed(2) + " Gbps" : "–"}</td>
      <td class="mono-cell">${r.host_count}</td>
      <td class="mono-cell">${r.vm_used_mb >= 1024 ? (r.vm_used_mb / 1024).toFixed(1) + " GB" : r.vm_used_mb + " MB"}</td>
      <td class="mono-cell">${r.vm_used_vcpu > 0 ? r.vm_used_vcpu.toFixed(1) : "–"}</td>
      <td class="mono-cell">${r.ssd_used_gb > 0 ? r.ssd_used_gb.toFixed(0) + " GB" : "–"}</td>
      <td class="mono-cell">${r.power_budget_w ? (r.power_budget_w / 1000).toFixed(0) + " kW" : "–"}</td>
      <td class="mono-cell" style="color:${uCol}">${uPct.toFixed(0)}%</td>`
		tbody.appendChild(tr)
	}
	el.appendChild(table)
}

function renderIpcGroup(prefix, containerId, colorVar, metrics) {
	const el = document.getElementById(containerId)
	el.innerHTML = ""
	const allKeys = Object.keys(metrics)
		.filter(k => k.startsWith(prefix + ":"))
		.sort()
	if (!allKeys.length) {
		el.innerHTML = `<div style="color:var(--dim);padding:10px">${t("infra.no_metrics", { prefix })}</div>`
		return
	}
	const byId = {}
	for (const key of allKeys) {
		const id = key.split(":")[1]
		;(byId[id] = byId[id] || []).push(key)
	}

	if (_infraView === "list") {
		_ipcGroupSort[prefix] = _ipcGroupSort[prefix] || { col: "id", asc: true }
		const sortState = _ipcGroupSort[prefix]

		const rows = Object.keys(byId).map(id => {
			const mainKey =
				byId[id].find(k => k.endsWith(":egress_gbps")) || byId[id][0]
			const { v, unit } = decodeLatest(metrics[mainKey])
			const others = byId[id]
				.filter(k => k !== mainKey)
				.map(k => {
					const { v: v2, unit: u2 } = decodeLatest(metrics[k])
					return `${k.split(":").slice(2).join(":")}: ${fmt(v2, u2)}`
				})
				.join(" · ")
			return { id, v, unit, others }
		})
		rows.sort((a, b) => {
			let va, vb
			if (sortState.col === "id") {
				va = +a.id
				vb = +b.id
			} else {
				va = a.v ?? -Infinity
				vb = b.v ?? -Infinity
			}
			if (va < vb) return sortState.asc ? -1 : 1
			if (va > vb) return sortState.asc ? 1 : -1
			return 0
		})

		const table = document.createElement("table")
		const cols = [
			{ key: "id", label: prefix.toUpperCase() },
			{ key: "main", label: t("infra.col_main_value") },
		]
		const thead = document.createElement("thead")
		const headTr = document.createElement("tr")
		for (const c of cols) {
			const th = document.createElement("th")
			th.className = "sortable"
			const active = sortState.col === c.key
			if (active) th.style.color = colorVar
			th.textContent =
				c.label + (active ? (sortState.asc ? " ↑" : " ↓") : " ▲▼")
			th.addEventListener("click", () => {
				if (sortState.col === c.key) sortState.asc = !sortState.asc
				else {
					sortState.col = c.key
					sortState.asc = c.key === "id"
				}
				renderInfra(window._lastMetrics || {}, window._lastSaveData)
			})
			headTr.appendChild(th)
		}
		const thOthers = document.createElement("th")
		thOthers.textContent = t("infra.col_other_metrics")
		headTr.appendChild(thOthers)
		thead.appendChild(headTr)
		table.appendChild(thead)
		const tbody = document.createElement("tbody")
		for (const row of rows) {
			const tr = document.createElement("tr")
			tr.innerHTML = `<td style="font-weight:600">#${row.id}</td>
        <td class="mono-cell" style="color:${colorVar}">${fmt(row.v, row.unit)}</td>
        <td class="dim" style="font-size:11px">${row.others || "–"}</td>`
			tbody.appendChild(tr)
		}
		table.appendChild(tbody)
		el.appendChild(table)
		return
	}
	for (const id of Object.keys(byId).sort((a, b) => +a - +b)) {
		const card = document.createElement("div")
		card.className = "infra-card"
		const mainKey =
			byId[id].find(k => k.endsWith(":egress_gbps")) || byId[id][0]
		const mainM = metrics[mainKey]
		const { v, unit } = decodeLatest(mainM)
		card.innerHTML = `<div class="infra-title">${prefix.toUpperCase()} #${id}</div>
      <div class="infra-val" style="color:${colorVar}">${fmt(v, unit)}</div>`
		card.appendChild(sparkSvg(decodeAll(mainM), colorVar, 280, 50))
		for (const key of byId[id]) {
			if (key === mainKey) continue
			const m = metrics[key]
			const { v: v2, unit: u2 } = decodeLatest(m)
			const metName = key.split(":").slice(2).join(":")
			const row = document.createElement("div")
			row.style.cssText =
				"display:flex;justify-content:space-between;margin-top:6px;padding-top:6px;border-top:1px solid var(--line)"
			row.innerHTML = `<span style="font-size:10px;color:var(--dim)">${metName}</span>
        <span style="font-family:monospace;font-size:12px;font-weight:700;color:${colorVar}">${fmt(v2, u2)}</span>`
			card.appendChild(row)
		}
		el.appendChild(card)
	}
}

// ===== Render Economy =====
function renderEconomy(metrics, sd) {
	const revM = metrics["fleet:revenue_per_min@minute"]
	const costM = metrics["fleet:cost_per_min@minute"]

	const revVals = revM ? decodeAll(revM) : []
	const costVals = costM ? decodeAll(costM) : []
	const marginVals = revVals.map((r, i) => r - (costVals[i] ?? 0))

	// KPIs
	const kpiEl = document.getElementById("econKpis")
	kpiEl.innerHTML = ""
	const revLatest = revM ? decodeLatest(revM) : { v: null, unit: "€" }
	const costLatest = costM ? decodeLatest(costM) : { v: null, unit: "€" }
	const margin =
		revLatest.v !== null && costLatest.v !== null
			? revLatest.v - costLatest.v
			: null
	const marginPct = revLatest.v ? (margin / revLatest.v) * 100 : null

	const uplinkM = metrics["fleet:uplink_capacity_gbps"]
	const utilM = metrics["fleet:utilization_pct@minute"]
	const ddosM = metrics["fleet:active_ddos_gbps@trend"]
	const uplinkLatest = uplinkM
		? decodeLatest(uplinkM)
		: { v: null, unit: "Gbps" }
	const utilLatest = utilM ? decodeLatest(utilM) : { v: null, unit: "%" }
	const ddosLatest = ddosM ? decodeLatest(ddosM) : { v: null, unit: "Gbps" }

	const econKpiDefs = [
		{
			label: t("economy.revenue_per_min"),
			v: revLatest.v,
			unit: "€",
			color: "var(--green)",
		},
		{
			label: t("economy.cost_per_min"),
			v: costLatest.v,
			unit: "€",
			color: "var(--red)",
		},
		{
			label: t("economy.margin_per_min"),
			v: margin,
			unit: "€",
			color: margin >= 0 ? "var(--accent2)" : "var(--red)",
		},
		{
			label: t("economy.margin_pct"),
			v: marginPct,
			unit: "%",
			color:
				marginPct >= 20
					? "var(--green)"
					: marginPct >= 0
						? "var(--amber)"
						: "var(--red)",
		},
		{
			label: t("economy.uplink_capacity"),
			v: uplinkLatest.v,
			unit: "Gbps",
			color: "var(--cyan)",
		},
		{
			label: t("economy.fleet_utilization"),
			v: utilLatest.v,
			unit: "%",
			color:
				utilLatest.v >= 85
					? "var(--red)"
					: utilLatest.v >= 65
						? "var(--amber)"
						: "var(--green)",
		},
		{
			label: t("economy.ddos_traffic"),
			v: ddosLatest.v,
			unit: "Gbps",
			color: ddosLatest.v > 0 ? "var(--red)" : "var(--dim)",
		},
	]
	for (const d of econKpiDefs) {
		const card = document.createElement("div")
		card.className = "kpi"
		card.style.setProperty("--kpi-color", d.color)
		card.innerHTML = `<div class="kpi-label">${d.label}</div>
      <div class="kpi-value">${d.v !== null ? d.v.toFixed(2) + '<span class="kpi-unit">${d.unit}</span>' : "–"}</div>`
		kpiEl.appendChild(card)
	}

	// Economy chart
	const svg = document.getElementById("econSvg")
	svg.innerHTML = ""
	const W = 800,
		H = 120,
		pad = 8
	if (revVals.length > 1 && costVals.length > 1) {
		const allVals = [...revVals, ...costVals, ...marginVals]
		const minV = Math.min(...allVals),
			maxV = Math.max(...allVals)
		const rangeV = maxV - minV || 1
		const N = Math.max(revVals.length, costVals.length)
		function makePts(arr) {
			return arr
				.map((v, i) => {
					const x = pad + (i / (N - 1)) * (W - pad * 2)
					const y = H - pad - ((v - minV) / rangeV) * (H - pad * 2)
					return x.toFixed(1) + "," + y.toFixed(1)
				})
				.join(" ")
		}
		const ns = "http://www.w3.org/2000/svg"
		;[
			[revVals, "var(--green)", 2],
			[costVals, "var(--red)", 1.5],
			[marginVals, "var(--accent)", 1.5],
		].forEach(([arr, col, sw]) => {
			if (arr.length < 2) return
			const p = document.createElementNS(ns, "polyline")
			p.setAttribute("points", makePts(arr))
			p.setAttribute("fill", "none")
			p.setAttribute("stroke", col)
			p.setAttribute("stroke-width", sw)
			p.setAttribute("stroke-linejoin", "round")
			svg.appendChild(p)
		})
	}

	// Fleet RPS history
	const rpsM = metrics["fleet:fleet_rps@minute"]
	const rpsEl = document.getElementById("rpsHistChart")
	rpsEl.innerHTML = ""
	if (rpsM && getSamples(rpsM).length > 1) {
		const rpsVals = decodeAll(rpsM)
		const svgEl = sparkSvg(rpsVals, "var(--accent)", 800, 80)
		svgEl.setAttribute("width", "100%")
		svgEl.setAttribute("height", "80")
		rpsEl.appendChild(svgEl)
		const latest = rpsVals[rpsVals.length - 1]
		const p = document.createElement("p")
		p.style.cssText =
			"color:var(--dim);font-size:12px;margin-top:6px;font-family:monospace"
		p.textContent = `${t("economy.current_prefix")} ${Math.round(latest).toLocaleString(currentLocale())} RPS · ${rpsVals.length} ${t("economy.datapoints_suffix")}`
		rpsEl.appendChild(p)
	} else {
		rpsEl.innerHTML = `<p style="color:var(--dim);font-size:12px">${t("economy.no_minute_data")}</p>`
	}

	// Key figures & cost breakdown (only when save data is available)
	const kennzahlenEl = document.getElementById("econKennzahlen")
	const costTableEl = document.getElementById("econCostTable")
	if (!sd || !sd.financials) {
		if (kennzahlenEl)
			kennzahlenEl.innerHTML = `<div style="color:var(--dim);font-size:12px">${t("economy.waiting_save")}</div>`
		if (costTableEl) costTableEl.innerHTML = ""
		return
	}
	const fin = sd.financials
	const activeCust = (sd.customers || []).filter(
		c => (c.lifecycle || "Active") === "Active",
	).length
	const arpu = activeCust > 0 ? fin.total_revenue / activeCust : null
	const lifetimeMargin = fin.total_revenue - fin.total_cost
	const lifetimeMarginPct = fin.total_revenue
		? (lifetimeMargin / fin.total_revenue) * 100
		: null

	if (kennzahlenEl) {
		kennzahlenEl.innerHTML = ""
		const kdefs = [
			{
				label: t("economy.lifetime_revenue"),
				v: "$" + fmtMoney(fin.total_revenue, true),
			},
			{
				label: t("economy.lifetime_cost"),
				v: "$" + fmtMoney(fin.total_cost, true),
			},
			{
				label: t("economy.lifetime_margin"),
				v: "$" + fmtMoney(lifetimeMargin, true),
			},
			{
				label: t("economy.margin_pct2"),
				v:
					lifetimeMarginPct !== null ? lifetimeMarginPct.toFixed(1) + "%" : "–",
			},
			{ label: t("economy.active_customers"), v: String(activeCust) },
			{
				label: t("economy.arpu"),
				v: arpu !== null ? "$" + fmtMoney(arpu, true) : "–",
			},
		]
		for (const d of kdefs) {
			const el2 = document.createElement("div")
			el2.className = "career-stat"
			el2.innerHTML = `<div class="career-stat-label">${d.label}</div><div class="career-stat-value">${d.v}</div>`
			kennzahlenEl.appendChild(el2)
		}
	}

	if (costTableEl) {
		const cashOpCost = fin.total_cost - fin.total_noncash_cost
		const costRows = [
			{ label: t("economy.op_costs"), amount: cashOpCost },
			{ label: t("economy.depreciation"), amount: fin.total_noncash_cost },
			{ label: t("economy.capex"), amount: fin.total_capex },
			{ label: t("economy.financing"), amount: -fin.total_financing },
			{ label: t("economy.total_costs"), amount: fin.total_cost, result: true },
		]
		costTableEl.innerHTML = ""
		for (const r of costRows) {
			const tr = document.createElement("tr")
			if (r.result) tr.style.cssText = "border-top:2px solid var(--line)"
			tr.innerHTML = `<td class="cf-label">${r.label}</td>
        <td class="cf-amount">$ ${fmtMoney(r.amount, false)}</td>`
			costTableEl.appendChild(tr)
		}
	}
}

// ===== Render Finance =====
function fmtMoney(v, short) {
	if (v === null || v === undefined) return "–"
	const abs = Math.abs(v)
	if (short) {
		if (abs >= 1e9) return (v / 1e9).toFixed(2) + " B"
		if (abs >= 1e6) return (v / 1e6).toFixed(2) + " M"
		if (abs >= 1e3) return (v / 1e3).toFixed(1) + " k"
		return v.toFixed(2)
	}
	return v.toLocaleString("de-DE", {
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	})
}

function tierClass(t) {
	if (!t) return ""
	const l = t.toLowerCase()
	if (l.includes("plat")) return "tier-platinum"
	if (l.includes("gold")) return "tier-gold"
	if (l.includes("silv")) return "tier-silver"
	if (l.includes("bron")) return "tier-bronze"
	return ""
}

function renderLeaderboard(custs) {
	const col = window._leaderSortCol || "lifetime_revenue"
	const asc = window._leaderSortAsc || false
	const totalLt = custs.reduce((s, c) => s + (c.lifetime_revenue || 0), 0) || 1

	const sorted = [...custs].sort((a, b) => {
		let va = a[col] ?? 0,
			vb = b[col] ?? 0
		if (typeof va === "string") va = va.toLowerCase()
		if (typeof vb === "string") vb = vb.toLowerCase()
		if (va < vb) return asc ? -1 : 1
		if (va > vb) return asc ? 1 : -1
		return 0
	})

	// Spalten-Header-Pfeile updaten
	document.querySelectorAll("#custLeaderHead [data-col]").forEach(th => {
		if (!th.classList.contains("sortable")) return
		const active = th.dataset.col === col
		th.style.color = active ? "var(--accent)" : ""
		const dir = active ? (asc ? " ↑" : " ↓") : " ▲▼"
		th.textContent = th.textContent.replace(/ [↑↓▲▼]{1,2}$/, "") + dir
	})

	const tbody = document.getElementById("custLeaderBody")
	tbody.innerHTML = ""
	for (let i = 0; i < sorted.length; i++) {
		const c = sorted[i]
		const pct = ((c.lifetime_revenue / totalLt) * 100).toFixed(1)
		const healthPct = Math.round((c.health || 0) * 100)
		const hcol =
			(c.health || 0) >= 0.8
				? "var(--green)"
				: (c.health || 0) >= 0.5
					? "var(--amber)"
					: "var(--red)"
		const avPct = ((c.recent_availability || 1) * 100).toFixed(2)
		const svcHtml = (c.services || [])
			.map(s => `<span class="svc-tag">${s}</span>`)
			.join("")
		const tierHtml = c.tier
			? `<span class="tier-badge ${tierClass(c.tier)}">${c.tier}</span>`
			: `<span style="color:var(--dim)">${c.archetype || "–"}</span>`
		const tr = document.createElement("tr")
		if (c.on_probation)
			tr.style.background = "color-mix(in srgb,var(--amber) 8%,transparent)"
		if (c.breached)
			tr.style.background = "color-mix(in srgb,var(--red) 8%,transparent)"
		tr.innerHTML = `
      <td class="dim">${i + 1}</td>
      <td style="font-weight:600;white-space:nowrap">${c.name || "–"}</td>
      <td>${tierHtml}</td>
      <td style="max-width:120px">${svcHtml || '<span style="color:var(--dim)">–</span>'}</td>
      <td>
        <span class="health-bar" style="--hw:${healthPct}%;--hc:${hcol}" title="${healthPct}%"></span>
        <span class="mono-cell" style="font-size:11px;margin-left:5px">${healthPct}%</span>
      </td>
      <td class="mono-cell ${(c.lifetime_revenue || 0) > 0 ? "up" : "dim"}">$ ${fmtMoney(c.lifetime_revenue || 0, true)}</td>
      <td class="mono-cell">${(c.last_hour_revenue || 0) > 0 ? "$ " + fmtMoney(c.last_hour_revenue, true) : "–"}</td>
      <td class="mono-cell">${(c.monthly_revenue || 0) > 0 ? "$ " + fmtMoney(c.monthly_revenue, true) : "–"}</td>
      <td class="mono-cell">${(c.rps || 0) > 0 ? c.rps.toFixed(1) : "–"}</td>
      <td class="mono-cell" style="color:${(c.recent_availability || 1) >= 0.999 ? "var(--green)" : "var(--amber)"}">${avPct}%</td>
      <td class="mono-cell ${(c.outage_minutes || 0) > 0 ? "badge-warn" : "dim"}">${(c.outage_minutes || 0) > 0 ? c.outage_minutes.toFixed(1) : "–"}</td>
      <td class="mono-cell ${(c.sla_credits || 0) > 0 ? "badge-warn" : "dim"}">${(c.sla_credits || 0) > 0 ? c.sla_credits : "–"}</td>
      <td class="mono-cell dim">${pct}%</td>`
		tbody.appendChild(tr)
	}
}

function renderFinance(sd, cd) {
	if (!sd) return
	const fin = sd.financials || {}
	const meta = sd.meta || {}
	const net = fin.total_revenue - fin.total_cost
	const cashOpCost = fin.total_cost - fin.total_noncash_cost

	// ── Hero KPIs ───────────────────────────────────────
	const heroEl = document.getElementById("finHero")
	heroEl.innerHTML = ""
	const heroKpis = [
		{
			label: t("finance.cash_in_bank"),
			v: sd.cash,
			color: "var(--green)",
			fmt: v => "$ " + fmtMoney(v, true),
		},
		{
			label: t("finance.lifetime_revenue"),
			v: fin.total_revenue,
			color: "var(--accent2)",
			fmt: v => "$ " + fmtMoney(v, true),
		},
		{
			label: t("finance.lifetime_cost"),
			v: fin.total_cost,
			color: "var(--red)",
			fmt: v => "$ " + fmtMoney(v, true),
		},
		{
			label: t("finance.lifetime_capex"),
			v: fin.total_capex,
			color: "var(--amber)",
			fmt: v => "$ " + fmtMoney(v, true),
		},
		{
			label: t("finance.reputation"),
			v: sd.reputation,
			color: "var(--violet)",
			fmt: v => (v * 100).toFixed(1) + " %",
		},
		{
			label: t("finance.game_day"),
			v: meta.day,
			color: "var(--cyan)",
			fmt: v => t("finance.day_prefix") + v,
		},
		{
			label: t("finance.customers"),
			v: meta.customers,
			color: "var(--accent)",
			fmt: v => v + " " + t("finance.customers_active_suffix"),
		},
		{
			label: t("finance.max_prospects"),
			v: sd.max_prospects,
			color: "var(--dim)",
			fmt: v => (v > 0 ? v + " " + t("finance.available_suffix") : "–"),
		},
	]
	const _maxProspectsLabel = t("finance.max_prospects")
	for (const k of heroKpis) {
		if (
			k.v === null ||
			k.v === undefined ||
			(k.v === 0 && k.label === _maxProspectsLabel)
		)
			continue
		const el = document.createElement("div")
		el.className = "fin-kpi"
		el.style.setProperty("--fk-color", k.color)
		el.innerHTML = `<div class="fin-kpi-label">${k.label}</div>
      <div class="fin-kpi-value">${k.fmt(k.v)}</div>`
		heroEl.appendChild(el)
	}

	// ── Cash Flow Tabelle ───────────────────────────────
	const saveAgeEl = document.getElementById("saveAgeLabel")
	if (sd.file_age_s !== undefined) {
		const age = sd.file_age_s
		saveAgeEl.textContent =
			age < 120
				? `(${age}s ${t("finance.age_suffix")})`
				: `(${Math.floor(age / 60)}min ${t("finance.age_suffix")})`
	}

	const cash_started =
		sd.cash -
		fin.total_revenue +
		cashOpCost +
		fin.total_capex -
		fin.total_asset_disposal -
		fin.total_financing

	const cfRows = [
		{
			label: t("finance.starting_cash"),
			amount: cash_started,
			desc: t("finance.starting_cash_desc"),
			sign: "pos",
		},
		{
			label: t("finance.revenue_earned"),
			amount: fin.total_revenue,
			desc: t("finance.revenue_earned_desc"),
			sign: "pos",
		},
		{
			label: t("finance.operating_costs"),
			amount: -cashOpCost,
			desc: t("finance.operating_costs_desc"),
			sign: "neg",
		},
		{
			label: t("finance.depreciation"),
			amount: fin.total_noncash_cost,
			desc: t("finance.depreciation_desc"),
			sign: "dim",
		},
		{
			label: t("finance.hardware_bought"),
			amount: -fin.total_capex,
			desc: t("finance.hardware_bought_desc"),
			sign: "neg",
		},
		{
			label: t("finance.hardware_sold"),
			amount: fin.total_asset_disposal,
			desc: t("finance.hardware_sold_desc"),
			sign: "pos",
		},
		{
			label: t("finance.loans"),
			amount: fin.total_financing,
			desc: t("finance.loans_desc"),
			sign: "pos",
		},
		{
			label: t("finance.cash_result"),
			amount: sd.cash,
			desc: t("finance.cash_result_desc"),
			sign: "result",
		},
	]
	const tbl = document.getElementById("cashflowTable")
	tbl.innerHTML = ""
	for (const r of cfRows) {
		const tr = document.createElement("tr")
		const signColor =
			r.sign === "pos"
				? "cf-pos"
				: r.sign === "neg"
					? "cf-neg"
					: r.sign === "result"
						? ""
						: "cf-dim"
		tr.innerHTML = `<td class="cf-label">${r.label}</td>
      <td class="cf-amount ${signColor}">$ ${fmtMoney(r.amount, false)}</td>`
		if (r.sign === "result")
			tr.style.cssText = "border-top:2px solid var(--line)"
		tbl.appendChild(tr)
		const tr2 = document.createElement("tr")
		tr2.innerHTML = `<td class="cf-desc" colspan="2">${r.desc}</td>`
		tbl.appendChild(tr2)
	}

	// ── Infrastruktur & Status ──────────────────────────
	const devEl = document.getElementById("finDevices")
	const dev = sd.devices || {}
	const inc = sd.incidents || {}
	const net2 = sd.network || {}
	devEl.innerHTML = ""
	const rows = [
		[t("fleet.hosts"), dev.hosts, "var(--green)"],
		[t("fleet.switches"), dev.switches, "var(--cyan)"],
		[t("finance.gateways"), dev.gateways, "var(--amber)"],
		["EDDs", dev.edds, "var(--violet)"],
		[t("finance.security_appl"), dev.security_appliances, "var(--red)"],
		[t("fleet.racks"), dev.racks, "var(--accent)"],
		[t("finance.azs"), dev.azs, "var(--accent2)"],
		[t("finance.regions"), dev.regions, "var(--dim)"],
		[t("finance.ports"), net2.ports_count, "var(--dim)"],
		[t("finance.cables"), net2.cables_count, "var(--dim)"],
		[
			t("finance.active_incidents"),
			inc.active,
			inc.active > 0 ? "var(--red)" : "var(--green)",
		],
		[
			t("finance.maintenance_hosts"),
			inc.maintenance_hosts,
			inc.maintenance_hosts > 0 ? "var(--amber)" : "var(--dim)",
		],
		[
			t("finance.overtemp_min"),
			Math.round(inc.over_temp_minutes),
			inc.over_temp_minutes > 0 ? "var(--amber)" : "var(--dim)",
		],
		[
			t("finance.ddos_active"),
			net2.active_ddos_gbps > 0 ? net2.active_ddos_gbps.toFixed(2) : "–",
			"var(--red)",
		],
		[
			t("finance.breach"),
			net2.breach_progress_pct > 0
				? net2.breach_progress_pct.toFixed(1) + "%"
				: "–",
			"var(--red)",
		],
	]
	const devGrid = document.createElement("div")
	devGrid.style.cssText =
		"display:grid;grid-template-columns:1fr 1fr;gap:6px 12px"
	for (const [lbl, val, col] of rows) {
		if (val === undefined || val === null) continue
		devGrid.innerHTML += `<span style="color:var(--dim);font-size:12px">${lbl}</span>
      <span style="font-family:monospace;font-weight:700;color:${col};font-size:12px">${val}</span>`
	}
	devEl.appendChild(devGrid)

	// ── Customer leaderboard (sortable) ─────────────────
	window._leaderCusts = sd.customers || []
	renderLeaderboard(window._leaderCusts)

	// Sort click on column header
	if (!window._leaderSortInit) {
		window._leaderSortInit = true
		window._leaderSortCol = "lifetime_revenue"
		window._leaderSortAsc = false
		document.getElementById("custLeaderHead").addEventListener("click", e => {
			const th = e.target.closest("[data-col]")
			if (!th || !th.classList.contains("sortable")) return
			const col = th.dataset.col
			if (window._leaderSortCol === col) {
				window._leaderSortAsc = !window._leaderSortAsc
			} else {
				window._leaderSortCol = col
				window._leaderSortAsc = false
			}
			renderLeaderboard(window._leaderCusts)
		})
	}

	// ── Career ───────────────────────────────────────────
	const cgEl = document.getElementById("careerGrid")
	cgEl.innerHTML = ""
	if (cd) {
		const peaks = cd.peaks || {}
		const cStats = [
			[t("finance.runs_started"), cd.runs_started],
			[t("finance.runs_won"), cd.runs_won],
			[t("finance.runs_lost"), cd.runs_lost],
			[
				t("finance.peak_cash"),
				peaks.peak_cash ? "$ " + fmtMoney(peaks.peak_cash, true) : null,
			],
			[t("finance.peak_customers"), peaks.peak_active_customers],
			[
				t("finance.peak_egress"),
				peaks.peak_egress_gbps
					? peaks.peak_egress_gbps.toFixed(2) + " Gbps"
					: null,
			],
			[
				t("finance.peak_power"),
				peaks.peak_power_w
					? (peaks.peak_power_w / 1000).toFixed(1) + " kW"
					: null,
			],
			[
				t("finance.peak_revh"),
				peaks.peak_revenue_per_hour
					? "$ " + peaks.peak_revenue_per_hour.toFixed(2) + "/h"
					: null,
			],
			[
				t("finance.peak_wan"),
				peaks.peak_wan_gbps ? peaks.peak_wan_gbps + " Gbps" : null,
			],
			[
				t("finance.peak_reputation"),
				peaks.peak_reputation !== undefined
					? (peaks.peak_reputation * 100).toFixed(0) + " %"
					: null,
			],
		]
		for (const [lbl, val] of cStats) {
			if (val === null || val === undefined) continue
			cgEl.innerHTML += `<div class="career-stat">
        <div class="career-stat-label">${lbl}</div>
        <div class="career-stat-value">${val}</div>
      </div>`
		}
	} else {
		cgEl.innerHTML = `<p style="color:var(--dim);font-size:12px">${t("finance.career_no_data")}</p>`
	}

	// ── Incidents ────────────────────────────────────────
	const incEl = document.getElementById("finIncidents")
	incEl.innerHTML = ""
	const incGrid = document.createElement("div")
	incGrid.style.cssText =
		"display:grid;grid-template-columns:1fr 1fr;gap:6px 12px"
	const incRows = [
		[
			t("finance.active_incidents"),
			inc.active,
			inc.active > 0 ? "var(--red)" : "var(--green)",
		],
		[
			t("finance.maintenance_hosts"),
			inc.maintenance_hosts,
			inc.maintenance_hosts > 0 ? "var(--amber)" : "var(--dim)",
		],
		[
			t("finance.overtemp_min"),
			Math.round(inc.over_temp_minutes || 0),
			inc.over_temp_minutes > 0 ? "var(--amber)" : "var(--dim)",
		],
		[
			t("finance.churn_last_hour"),
			inc.recent_churns,
			inc.recent_churns > 0 ? "var(--red)" : "var(--dim)",
		],
		[
			t("finance.siem_storage"),
			(inc.siem_storage_tb || 0).toFixed(2) + " TB",
			"var(--dim)",
		],
		[
			t("finance.bailouts"),
			sd.bailouts_taken,
			sd.bailouts_taken > 0 ? "var(--amber)" : "var(--dim)",
		],
		[
			t("finance.churn_lock"),
			sd.customers_locked
				? "⚠ " + t("finance.churn_lock_active")
				: t("finance.churn_lock_normal"),
			sd.customers_locked ? "var(--amber)" : "var(--green)",
		],
		[t("finance.difficulty"), sd.difficulty, "var(--dim)"],
	]
	for (const [lbl, val, col] of incRows) {
		if (val === undefined || val === null) continue
		incGrid.innerHTML += `<span style="color:var(--dim);font-size:12px">${lbl}</span>
      <span style="font-family:monospace;font-weight:700;color:${col};font-size:12px">${val}</span>`
	}
	incEl.appendChild(incGrid)
}

// ===== All customers live (inspect_customers) =====
let allCustSearchTerm = ""
let allCustOnlyProblems = false
let _allCustSortCol = null
let _allCustSortAsc = true
let _allCustSortBound = false

function _bindAllCustSortHead() {
	if (_allCustSortBound) return
	_allCustSortBound = true
	document.getElementById("allCustHead").addEventListener("click", e => {
		const th = e.target.closest("th[data-col]")
		if (!th) return
		const col = th.dataset.col
		if (_allCustSortCol === col) _allCustSortAsc = !_allCustSortAsc
		else {
			_allCustSortCol = col
			_allCustSortAsc = col === "id" || col === "name" || col === "tier"
		}
		if (window._lastCustsLive)
			applyAllCustFilter(window._lastCustsLive, window._lastSaveData)
	})
}

document.getElementById("custSearch").addEventListener("input", e => {
	allCustSearchTerm = e.target.value.toLowerCase()
	if (window._lastCustsLive)
		applyAllCustFilter(window._lastCustsLive, window._lastSaveData)
})
document.getElementById("custOnlyProblems").addEventListener("change", e => {
	allCustOnlyProblems = e.target.checked
	if (window._lastCustsLive)
		applyAllCustFilter(window._lastCustsLive, window._lastSaveData)
})

let _allCustHasLive = false

function renderAllCustomers(custsLive, saveData) {
	// Fallback: use save data if IPC doesn't deliver live data
	const hasLive = custsLive && custsLive.length > 0
	const source = hasLive
		? custsLive
		: saveData && saveData.customers
			? saveData.customers
			: null
	if (!source) return
	_allCustHasLive = hasLive

	const badge = document.getElementById("allCustSourceBadge")
	if (badge)
		badge.textContent = hasLive
			? "● " + t("customers.live_badge")
			: "○ " + t("customers.save_badge")
	if (badge) badge.style.color = hasLive ? "var(--green)" : "var(--amber)"

	window._lastCustsLive = source
	window._lastSaveData = saveData
	applyAllCustFilter(source, saveData)
}

function applyAllCustFilter(custsLive, saveData) {
	// Build name/tier map from save data
	const nameMap = {}
	if (saveData && saveData.customers) {
		for (const c of saveData.customers) {
			nameMap[c.id] = c
		}
	}

	// custsLive can have different shapes depending on what inspect_customers returns
	// Try to normalize each entry
	const rows = custsLive
		.map(raw => {
			if (typeof raw !== "object" || raw === null) return null
			// The inspect_customers return has various possible shapes:
			// It might be flat: {id, name, health, rps, ...}
			// Or nested: {customer: {id, name}, health, rps, ...}
			const id = raw.id ?? raw.customer_id ?? raw.customer?.id ?? null
			const saved = id !== null ? nameMap[id] : null
			// inspect_customers() actually only delivers:
			// customer_id, rps, p99_ms, egress_gbps_ring, failed_per_sec, minute_dollars,
			// minute_failed, minute_p99_max_ms, minute_uptime_pct, placements, recent_events.
			// rps and egress_gbps_ring are raw, quantized u16 samples (RpsLog
			// resp. GbpsLog, see dequantizeRpsLog/dequantizeGbpsLog) — not a plain value.
			// Fields like health/outage/sla_credits/on_probation/breached/lifecycle don't
			// come from the live API at all, so fall back to the save data (saved)
			// instead of defaulting them to "all healthy".
			const rawRps = toFiniteOrNull(lastValue(raw.rps))
			const rawEgress = toFiniteOrNull(lastValue(raw.egress_gbps_ring))
			const rawMinuteUptime = toFiniteOrNull(lastValue(raw.minute_uptime_pct))
			return {
				id: id,
				name:
					raw.name ??
					raw.customer?.name ??
					saved?.name ??
					t("customers.id_prefix") + id,
				tier: raw.tier ?? raw.customer?.tier ?? saved?.tier ?? "",
				archetype:
					raw.archetype ?? raw.customer?.archetype ?? saved?.archetype ?? "",
				health: toFiniteOrNull(lastValue(raw.health)) ?? saved?.health ?? 1.0,
				avail:
					toFiniteOrNull(
						lastValue(raw.recent_availability ?? raw.availability),
					) ??
					(rawMinuteUptime !== null ? rawMinuteUptime / 65535 : null) ??
					saved?.recent_availability ??
					1.0,
				rps: (rawRps !== null ? dequantizeRpsLog(rawRps) : null) ?? 0,
				p50: toFiniteOrNull(lastValue(raw.p50_ms ?? raw.latency?.p50)),
				p99: toFiniteOrNull(
					lastValue(raw.p99_ms ?? raw.latency?.p99 ?? raw.minute_p99_max_ms),
				),
				egress:
					toFiniteOrNull(lastValue(raw.egress_gbps)) ??
					(rawEgress !== null ? dequantizeGbpsLog(rawEgress) : null) ??
					0,
				outage:
					toFiniteOrNull(
						lastValue(raw.cumulative_outage_minutes ?? raw.outage_minutes),
					) ??
					saved?.outage_minutes ??
					0,
				sla_credits:
					toFiniteOrNull(lastValue(raw.sla_credits)) ?? saved?.sla_credits ?? 0,
				on_probation: raw.on_probation ?? saved?.on_probation ?? false,
				breached: raw.breached ?? saved?.breached ?? false,
				lifecycle: raw.lifecycle ?? saved?.lifecycle ?? "Active",
				over_cap: raw.over_spend_cap ?? saved?.over_spend_cap ?? false,
				anomaly: raw.anomaly_since != null,
			}
		})
		.filter(Boolean)

	document.getElementById("allCustCount").textContent =
		rows.length + " " + t("allcust.count_suffix")

	_bindAllCustSortHead()
	_checkForNewCustomerProblems(rows)

	const q = allCustSearchTerm
	const filtered = rows.filter(r => {
		if (allCustOnlyProblems && !_isProblemRow(r)) return false
		if (!q) return true
		return (r.name + " " + r.tier + " " + r.archetype).toLowerCase().includes(q)
	})

	if (_allCustSortCol) {
		const col = _allCustSortCol,
			asc = _allCustSortAsc
		filtered.sort((a, b) => {
			let va = a[col],
				vb = b[col]
			if (typeof va === "boolean") {
				va = va ? 1 : 0
				vb = vb ? 1 : 0
			} else if (typeof va === "string") {
				va = va.toLowerCase()
				vb = (vb || "").toLowerCase()
			} else {
				va = va ?? -1
				vb = vb ?? -1
			}
			if (va < vb) return asc ? -1 : 1
			if (va > vb) return asc ? 1 : -1
			return 0
		})
	}

	document.querySelectorAll("#allCustHead [data-col]").forEach(th => {
		if (!th.classList.contains("sortable")) return
		const active = th.dataset.col === _allCustSortCol
		th.style.color = active ? "var(--accent)" : ""
		const dir = active ? (_allCustSortAsc ? " ↑" : " ↓") : " ▲▼"
		th.textContent = th.textContent.replace(/ [↑↓▲▼]{1,2}$/, "") + dir
	})

	const tbody = document.getElementById("allCustBody")
	tbody.innerHTML = ""
	for (const r of filtered) {
		const hpct = Math.round(r.health * 100)
		const apct = Math.round(r.avail * 100)
		const hcol =
			r.health >= 0.9
				? "var(--green)"
				: r.health >= 0.5
					? "var(--amber)"
					: "var(--red)"
		const acol =
			r.avail >= 0.999
				? "var(--green)"
				: r.avail >= 0.95
					? "var(--amber)"
					: "var(--red)"

		let statusHtml = "",
			rowClass = ""
		if (r.lifecycle !== "Active" && r.lifecycle) {
			statusHtml = `<span class="badge-dim">${r.lifecycle}</span>`
		} else if (r.breached) {
			statusHtml = `<span class="badge-err">⚡ ${t("allcust.status_breach")}</span>`
			rowClass = "cust-row-err"
		} else if (r.on_probation) {
			statusHtml = `<span class="badge-warn">⚠ ${t("allcust.status_probation")}</span>`
			rowClass = "cust-row-warn"
		} else if (r.anomaly) {
			statusHtml = `<span class="badge-warn">~ ${t("allcust.status_anomaly")}</span>`
			rowClass = "cust-row-warn"
		} else if (r.health < 0.7) {
			statusHtml = `<span class="badge-err">↓ ${t("allcust.status_unhealthy")}</span>`
			rowClass = "cust-row-err"
		} else if (r.outage > 0) {
			statusHtml = `<span class="badge-warn">${r.outage.toFixed(1)}${t("allcust.status_outage_suffix")}</span>`
		} else {
			statusHtml = '<span class="badge-ok">✓</span>'
		}

		const tr = document.createElement("tr")
		if (rowClass) tr.className = rowClass
		tr.innerHTML = `
      <td class="dim mono-cell">${r.id ?? "–"}</td>
      <td style="font-weight:600;white-space:nowrap"><span class="allcust-name-link" style="cursor:pointer" title="${t("allcust.open_detail_tooltip")}">${_escOps(r.name)}</span></td>
      <td><span class="tier-badge ${tierClass(r.tier)}">${r.tier || "–"}</span></td>
      <td class="dim" style="font-size:10px">${r.archetype || "–"}</td>
      <td>
        <span class="health-bar" style="--hw:${hpct}%;--hc:${hcol}"></span>
        <span class="mono-cell" style="font-size:10px;margin-left:4px">${hpct}%</span>
      </td>
      <td>
        <span class="avail-bar" style="--aw:${apct}%;--ac:${acol}" title="${(r.avail * 100).toFixed(3)}%"></span>
        <span class="mono-cell" style="font-size:10px;margin-left:4px">${(r.avail * 100).toFixed(1)}%</span>
      </td>
      <td class="mono-cell">${r.rps > 0 ? r.rps.toFixed(1) : "–"}</td>
      <td class="mono-cell ${r.p50 !== null ? (r.p50 < 10 ? "badge-ok" : r.p50 < 50 ? "badge-warn" : "badge-err") : ""}">${r.p50 !== null ? r.p50.toFixed(1) + "ms" : "–"}</td>
      <td class="mono-cell ${r.p99 !== null ? (r.p99 < 20 ? "badge-ok" : r.p99 < 100 ? "badge-warn" : "badge-err") : ""}">${r.p99 !== null ? r.p99.toFixed(1) + "ms" : "–"}</td>
      <td class="mono-cell">${r.egress > 0 ? r.egress.toFixed(3) + " Gbps" : "–"}</td>
      <td class="mono-cell ${r.outage > 0 ? "badge-warn" : "badge-dim"}">${r.outage > 0 ? r.outage.toFixed(1) : "–"}</td>
      <td class="mono-cell ${r.sla_credits > 0 ? "badge-warn" : "badge-dim"}">${r.sla_credits > 0 ? r.sla_credits : "–"}</td>
      <td class="mono-cell">${r.on_probation ? '<span class="badge-warn">JA</span>' : "–"}</td>
      <td>${statusHtml}</td>`
		tr.querySelector(".allcust-name-link").addEventListener("click", e => {
			e.stopPropagation()
			if (r.id === null || r.id === undefined) return
			showCustomerDetailModal(r.id)
		})
		tbody.appendChild(tr)
	}
}

// ===== Problems tab: standalone, automatically updating problem overview =====
// Recalculated on every applyAllCustFilter() run (i.e. on every poll, ~1x/second or
// every 15s in save-only mode) — no manual refresh needed.
function _customerReasons(r) {
	const reasons = []
	if (r.breached)
		reasons.push({ key: "breach", label: t("problems.reason_breach"), val: "" })
	if (r.on_probation)
		reasons.push({
			key: "probation",
			label: t("problems.reason_probation"),
			val: "",
		})
	if (r.anomaly)
		reasons.push({
			key: "anomaly",
			label: t("problems.reason_anomaly"),
			val: "",
		})
	if (r.health < 0.9)
		reasons.push({
			key: "unhealthy",
			label: t("problems.reason_unhealthy"),
			val: Math.round(r.health * 100) + "%",
		})
	if (r.outage > 0)
		reasons.push({
			key: "outage",
			label: t("problems.reason_outage"),
			val: r.outage.toFixed(1) + " min",
		})
	return reasons
}
function _isProblemRow(r) {
	return !(
		r.health >= 0.99 &&
		!r.on_probation &&
		!r.breached &&
		r.outage === 0 &&
		!r.anomaly
	)
}

// ===== Nav badges: three-color counter (red/yellow/green) + pulsing on new arrivals =====
function _renderTriBadge(el, red, yellow, green) {
	if (!el) return
	if (red + yellow + green === 0) {
		el.style.display = "none"
		el.innerHTML = ""
		return
	}
	el.style.display = ""
	el.classList.add("tri")
	el.innerHTML = [
		red > 0 ? `<span class="seg red">${red}</span>` : "",
		yellow > 0 ? `<span class="seg yellow">${yellow}</span>` : "",
		green > 0 ? `<span class="seg green">${green}</span>` : "",
	].join("")
}
function _pulseBadge(el) {
	if (!el) return
	el.classList.remove("pulse")
	void el.offsetWidth // force reflow so the animation restarts when re-added
	el.classList.add("pulse")
	// The big "new" pulse is time-limited (4x550ms) -- remove the class again
	// afterward, otherwise the badge would stay stuck at the last keyframe size instead
	// of returning to the permanent, gentle idle pulsing (.tri).
	setTimeout(() => el.classList.remove("pulse"), 4 * 550)
}

// ===== Problems tab = incidents (open + recently resolved) =====
// incidents_list comes directly from the save data (server.py: active_incidents +
// recent_resolved_incidents) and thus updates automatically on every
// save poll (~every 15s or immediately after loading), with no manual refresh at all.
function renderIncidentsTab(saveData) {
	const body = document.getElementById("problemsBody")
	const empty = document.getElementById("problemsEmpty")
	const kpisEl = document.getElementById("problemsKpis")
	const badge = document.getElementById("problemsSourceBadge")
	if (!body) return

	const incidents = (saveData && saveData.incidents_list) || []
	if (badge) {
		badge.textContent = saveData
			? "● " + t("customers.save_badge")
			: "○ " + t("allcust.waiting")
		badge.style.color = saveData ? "var(--green)" : "var(--amber)"
	}

	const open = incidents.filter(i => i.status === "OPEN")
	const resolved = incidents.filter(i => i.status === "RESOLVED")
	const atRiskSum = open.reduce(
		(s, i) => s + (i.revenue_at_risk_per_hour || 0),
		0,
	)
	const isNewIncident = _checkForNewIncidents(open)

	const criticalOpen = open.filter(
		i =>
			/plat|gold/i.test(i.max_sla_tier || "") ||
			(i.revenue_at_risk_per_hour || 0) > 0,
	).length
	const navBadge = document.getElementById("problemsNavBadge")
	_renderTriBadge(
		navBadge,
		criticalOpen,
		open.length - criticalOpen,
		resolved.length,
	)
	if (isNewIncident) _pulseBadge(navBadge)
	if (kpisEl) {
		kpisEl.innerHTML = `
      <div class="kpi"><div class="kpi-label">${t("problems.kpi_open")}</div><div class="kpi-value" style="color:${open.length ? "var(--red)" : "var(--green)"}">${open.length}</div></div>
      <div class="kpi"><div class="kpi-label">${t("problems.kpi_resolved")}</div><div class="kpi-value">${resolved.length}</div></div>
      <div class="kpi"><div class="kpi-label">${t("problems.kpi_at_risk")}</div><div class="kpi-value" style="color:var(--amber)">$${atRiskSum.toFixed(2)}/h</div></div>`
	}

	body.innerHTML = ""
	empty.style.display = incidents.length ? "none" : ""
	for (const inc of incidents) {
		const tr = document.createElement("tr")
		if (inc.status === "OPEN") tr.className = "cust-row-err"
		const durMinTotal = Math.round((inc.duration_s || 0) / 60)
		const durStr =
			durMinTotal >= 60
				? Math.floor(durMinTotal / 60) + "h " + (durMinTotal % 60) + "m"
				: ((inc.duration_s || 0) / 60).toFixed(1) + "m"
		tr.innerHTML = `
      <td><span class="badge-${inc.status === "OPEN" ? "err" : "ok"}" style="font-weight:700">${inc.status === "OPEN" ? t("problems.status_open") : t("problems.status_resolved")}</span></td>
      <td style="font-weight:600">${inc.what}</td>
      <td class="dim">${inc.affected_names.join(", ")}${inc.affected_count > inc.affected_names.length ? " +" + (inc.affected_count - inc.affected_names.length) : ""}</td>
      <td class="mono-cell">${durStr}</td>
      <td class="mono-cell ${inc.revenue_at_risk_per_hour > 0 ? "badge-warn" : "badge-dim"}">$${(inc.revenue_at_risk_per_hour || 0).toFixed(2)}</td>
      <td><span class="tier-badge ${tierClass(inc.max_sla_tier)}">${inc.max_sla_tier || "–"}</span></td>
      <td><button class="diagnose-btn" data-i18n="problems.diagnose_btn">${t("problems.diagnose_btn")}</button></td>`
		tr.querySelector(".diagnose-btn").addEventListener("click", e => {
			e.stopPropagation()
			showDiagnoseModal(inc)
		})
		body.appendChild(tr)
	}
}

// ===== Back channel: send commands to the game =====
// POST /command -> server.py writes into a queue that the mod
// (mod_commands.gd) polls every ~1s while the game is running and executes via the
// real native IpcClient.send_command(). The result is picked up via short polling
// of /command_results.json (the mod writes its responses there)
// and reported as a toast. Only a fixed allowlist of command types is
// accepted (checked both server-side AND mod-side) — no open channel.
// The back channel is deliberately not wired up in this setup (there's no local process
// anymore that could write mod_commands_in.json for the game mod, see backend_server.py).
// sendGameCommand is therefore a pure no-op -- the corresponding buttons are additionally
// shown grayed-out/inactive further below (_applyCommandDisabledState); this here is just the
// safety net in case a button slips through anyway.
const GAME_COMMANDS_ENABLED = false

async function sendGameCommand(type, args, opts) {
	opts = opts || {}
	if (!GAME_COMMANDS_ENABLED) {
		showToast("warn", t("command.disabled_title"), t("command.disabled_body"))
		return
	}
	let id
	try {
		const res = await fetch("./command", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ type, args }),
		})
		const data = await res.json()
		if (!data.ok) {
			showToast(
				"err",
				t("command.title_failed"),
				data.error || t("command.body_unknown_error"),
			)
			return
		}
		id = data.id
	} catch (e) {
		showToast(
			"err",
			t("command.title_failed"),
			t("command.body_server_unreachable"),
		)
		return
	}

	showToast(
		"warn",
		t("command.title_sent"),
		t("command.body_waiting", { what: opts.label || type }),
	)

	// Poll for up to ~10s for the game's response (mod poller runs every ~1s)
	for (let i = 0; i < 20; i++) {
		await new Promise(r => setTimeout(r, 500))
		try {
			const rres = await fetch("./command_results.json?_=" + Date.now(), {
				cache: "no-store",
			})
			const rdata = await rres.json()
			const match = (rdata.results || []).find(r => r.id === id)
			if (match) {
				showToast(
					match.ok ? "warn" : "err",
					match.ok ? t("command.title_ok") : t("command.title_failed"),
					match.message ||
						(match.ok ? t("command.body_ok") : t("command.body_unknown_error")),
				)
				if (opts.onDone) opts.onDone(match)
				return
			}
		} catch (e) {
			/* next attempt */
		}
	}
	showToast("err", t("command.title_timeout"), t("command.body_timeout"))
}

// ===== Gray out all buttons/inputs that would send a real command to the game
// (sendGameCommand) -- covers both elements fixed in the HTML and
// dynamically loaded ones (device popup, cheat menu, prospect/shop cards), via a
// MutationObserver instead of having to disable them individually at every render spot.
const GAME_COMMAND_SELECTORS = [
	"#diagBtnDiagnose",
	"#diagBtnRepair",
	"#diagBtnRebalance",
	".prospect-accept-btn",
	".prospect-reject-btn",
	"#deviceEditPopup button",
	"#cheatOvercommitBtn",
	"#cheatAutoApprove",
	"#cheatAutoEvacuate",
	"#cheatDifficultyBtns button",
	"#cheatHostilityBtns button",
	"#cheatCashBtn",
	"#cheatReputationBtn",
	"#rebalanceAllBtn",
].join(", ")

function _applyCommandDisabledState(root) {
	;(root || document).querySelectorAll(GAME_COMMAND_SELECTORS).forEach(el => {
		if (el.dataset.cmdDisabled) return
		el.dataset.cmdDisabled = "1"
		el.classList.add("cmd-disabled")
		el.disabled = true
		el.title = t("command.disabled_hint")
	})
}
new MutationObserver(muts => {
	if (muts.some(m => m.addedNodes && m.addedNodes.length))
		_applyCommandDisabledState(document)
}).observe(document.body, { childList: true, subtree: true })
_applyCommandDisabledState(document)

// ===== Diagnose modal =====
// Shows the causes already determined by the game and the timeline of an
// incident, plus action buttons (Start Repair / Rebalance / Diagnose) that
// send real commands to the running game (see sendGameCommand above).
const INCIDENT_CAUSE_TEXT = {
	CustomerObservation: () => t("diagnose.cause_customer_observation"),
	CustomerUnservable: a =>
		t("diagnose.cause_customer_unservable", { reason: (a && a.reason) || "?" }),
}
function _diagnoseCauseText(c) {
	const fn = INCIDENT_CAUSE_TEXT[c.kind]
	return fn
		? fn(c.args)
		: c.kind + (c.args ? " (" + JSON.stringify(c.args) + ")" : "")
}
function showDiagnoseModal(inc) {
	let modal = document.getElementById("diagnoseModal")
	if (!modal) {
		modal = document.createElement("div")
		modal.id = "diagnoseModal"
		modal.className = "modal-overlay"
		document.body.appendChild(modal)
		modal.addEventListener("click", e => {
			if (e.target === modal) modal.style.display = "none"
		})
	}
	const causesHtml = (inc.causes || []).length
		? inc.causes
				.map(
					c => `
    <div class="diagnose-cause ${c.cleared ? "cleared" : ""}">
      <span class="diagnose-cause-dot" style="background:${c.confirmed ? "var(--green)" : "var(--amber)"}"></span>
      <span>${_diagnoseCauseText(c)}</span>
      <span class="dim" style="margin-left:auto;font-size:10px">${c.confidence}% · ${c.confirmed ? t("diagnose.confirmed") : t("diagnose.unconfirmed")}${c.cleared ? " · " + t("diagnose.cleared") : ""}</span>
    </div>`,
				)
				.join("")
		: `<div class="dim">${t("diagnose.no_causes")}</div>`
	const timelineHtml = (inc.timeline || [])
		.map(
			ev =>
				`<div class="diagnose-timeline-row"><span class="dim mono-cell">${(ev.at_s || 0).toFixed(0)}s</span><span>${ev.kind}</span></div>`,
		)
		.join("")
	modal.innerHTML = `
    <div class="modal-box">
      <div class="modal-head">
        <div>
          <div style="font-size:10px;color:var(--dim);text-transform:uppercase;letter-spacing:.05em">${t("diagnose.title_prefix")} #${inc.id}</div>
          <div style="font-size:16px;font-weight:700">${inc.what}</div>
        </div>
        <span class="pp-close" id="diagnoseModalClose">✕</span>
      </div>
      <div class="cust-kpi-row" style="margin:12px 0">
        <div class="cust-kpi"><div class="cust-kpi-label">${t("problems.col_status")}</div><div class="cust-kpi-val" style="color:${inc.status === "OPEN" ? "var(--red)" : "var(--green)"}">${inc.status === "OPEN" ? t("problems.status_open") : t("problems.status_resolved")}</div></div>
        <div class="cust-kpi"><div class="cust-kpi-label">${t("problems.col_duration")}</div><div class="cust-kpi-val">${((inc.duration_s || 0) / 60).toFixed(1)} min</div></div>
        <div class="cust-kpi"><div class="cust-kpi-label">${t("problems.col_at_risk")}</div><div class="cust-kpi-val" style="color:var(--amber)">$${(inc.revenue_at_risk_per_hour || 0).toFixed(2)}/h</div></div>
        <div class="cust-kpi"><div class="cust-kpi-label">${t("problems.col_worst_sla")}</div><div class="cust-kpi-val">${inc.max_sla_tier || "–"}</div></div>
      </div>
      <div style="font-size:11px;color:var(--dim);text-transform:uppercase;letter-spacing:.05em;margin-bottom:6px">${t("diagnose.causes_title")}</div>
      <div class="diagnose-causes">${causesHtml}</div>
      <div style="font-size:11px;color:var(--dim);text-transform:uppercase;letter-spacing:.05em;margin:14px 0 6px">${t("diagnose.timeline_title")}</div>
      <div class="diagnose-timeline">${timelineHtml || `<div class="dim">${t("diagnose.no_causes")}</div>`}</div>
      ${
				inc.status === "OPEN"
					? `
      <div class="diagnose-actions">
        <button class="diagnose-btn" id="diagBtnDiagnose">${t("diagnose.action_diagnose")}</button>
        <button class="diagnose-btn" id="diagBtnRepair">${t("diagnose.action_repair")}</button>
        <button class="diagnose-btn" id="diagBtnRebalance">${t("diagnose.action_rebalance")}</button>
      </div>
      <div class="diagnose-readonly-note">${t("diagnose.action_note")}</div>`
					: ""
			}
    </div>`
	modal.querySelector("#diagnoseModalClose").addEventListener("click", () => {
		modal.style.display = "none"
	})
	const firstAffected = (inc.affected_ids || [])[0]
	const diagBtn = modal.querySelector("#diagBtnDiagnose")
	if (diagBtn)
		diagBtn.addEventListener("click", () => {
			if (firstAffected == null) {
				showToast(
					"err",
					t("command.title_failed"),
					t("diagnose.no_affected_customer"),
				)
				return
			}
			sendGameCommand(
				"DiagnoseCause",
				{
					incident_id: inc.id,
					root_kind: "Customer",
					entity_id: firstAffected,
				},
				{ label: t("diagnose.action_diagnose") },
			)
		})
	const repairBtn = modal.querySelector("#diagBtnRepair")
	if (repairBtn)
		repairBtn.addEventListener("click", () => {
			sendGameCommand(
				"StartRepair",
				{ incident_id: inc.id },
				{ label: t("diagnose.action_repair") },
			)
		})
	const rebalBtn = modal.querySelector("#diagBtnRebalance")
	if (rebalBtn)
		rebalBtn.addEventListener("click", () => {
			if (firstAffected == null) {
				showToast(
					"err",
					t("command.title_failed"),
					t("diagnose.no_affected_customer"),
				)
				return
			}
			sendGameCommand(
				"RebalanceCustomerSpread",
				{ customer_id: firstAffected },
				{ label: t("diagnose.action_rebalance") },
			)
		})
	modal.style.display = "flex"
}

// ===== Toast notifications (bottom right) for newly occurring customer problems =====
// On every applyAllCustFilter() run, compares each customer's previous problem
// status with the current one and shows a toast on a healthy->problem transition.
const _custProblemState = {} // id -> { breached, on_probation, anomaly }
function _checkForNewCustomerProblems(rows) {
	for (const r of rows) {
		if (r.id === null || r.id === undefined) continue
		const prev = _custProblemState[r.id]
		const cur = {
			breached: !!r.breached,
			on_probation: !!r.on_probation,
			anomaly: !!r.anomaly,
		}
		if (prev) {
			if (cur.breached && !prev.breached) {
				showToast(
					"err",
					t("toast.title_breach"),
					t("toast.body_breach", {
						name: r.name,
						health: Math.round(r.health * 100),
						outage: r.outage.toFixed(1),
					}),
				)
			} else if (cur.on_probation && !prev.on_probation) {
				showToast(
					"warn",
					t("toast.title_probation"),
					t("toast.body_probation", {
						name: r.name,
						health: Math.round(r.health * 100),
					}),
				)
			} else if (cur.anomaly && !prev.anomaly) {
				showToast(
					"warn",
					t("toast.title_anomaly"),
					t("toast.body_anomaly", { name: r.name }),
				)
			}
		}
		_custProblemState[r.id] = cur
	}
}

// New prospects (customer requests) — toast for every ID that hasn't been seen
// before. First run only records the existing set (no toast spam on initial load).
let _seenProspectIds = null
function _checkForNewProspects(prospects) {
	const curIds = new Set(prospects.map(p => p.id))
	if (_seenProspectIds === null) {
		_seenProspectIds = curIds
		return false
	}
	let isNew = false
	for (const p of prospects) {
		if (!_seenProspectIds.has(p.id)) {
			isNew = true
			showToast(
				"warn",
				t("toast.title_new_prospect"),
				t("toast.body_new_prospect", {
					name: p.name,
					tier: p.tier,
					bonus: p.signup_bonus.toFixed(0),
				}),
			)
		}
	}
	_seenProspectIds = curIds
	return isNew
}

// New open incidents (server/customer/capacity failures etc., generally — not just
// the customer-related health transitions from _checkForNewCustomerProblems).
let _seenIncidentIds = null
function _checkForNewIncidents(openIncidents) {
	const curIds = new Set(openIncidents.map(i => i.id))
	if (_seenIncidentIds === null) {
		_seenIncidentIds = curIds
		return false
	}
	let isNew = false
	for (const inc of openIncidents) {
		if (!_seenIncidentIds.has(inc.id)) {
			isNew = true
			showToast(
				"err",
				t("toast.title_new_incident"),
				t("toast.body_new_incident", {
					what: inc.what,
					at_risk: (inc.revenue_at_risk_per_hour || 0).toFixed(2),
				}),
			)
		}
	}
	_seenIncidentIds = curIds
	return isNew
}

// History of all notifications for this session (for the "Notifications" tab) —
// in-memory only, no backend/localStorage for it, so it's empty on every reload.
const _notificationHistory = []
let _toastSeq = 0
function showToast(level, title, body) {
	_notificationHistory.unshift({ level, title, body, at: Date.now() })
	if (_notificationHistory.length > 200) _notificationHistory.length = 200
	renderNotificationsTab()

	const container = document.getElementById("toastContainer")
	if (!container) return
	const id = "toast-" + ++_toastSeq
	const el = document.createElement("div")
	el.className = "toast" + (level === "warn" ? " warn" : "")
	el.id = id
	el.innerHTML = `<span class="toast-close">✕</span>
    <div class="toast-title">${title}</div>
    <div class="toast-body">${body}</div>`
	el.querySelector(".toast-close").addEventListener("click", () => el.remove())
	container.appendChild(el)
	// Don't let the container grow indefinitely
	while (container.children.length > 6)
		container.removeChild(container.firstChild)
	setTimeout(() => {
		if (document.getElementById(id)) el.remove()
	}, 12000)
}

function renderNotificationsTab() {
	const listEl = document.getElementById("notificationsList")
	if (!listEl) return
	const emptyEl = document.getElementById("notificationsEmpty")
	const countEl = document.getElementById("notificationsCount")
	const navBadge = document.getElementById("notificationsNavBadge")

	if (countEl)
		countEl.textContent =
			_notificationHistory.length + " " + t("notifications.count_suffix")
	if (navBadge) {
		if (_notificationHistory.length > 0) {
			navBadge.style.display = ""
			navBadge.textContent =
				_notificationHistory.length > 99 ? "99+" : _notificationHistory.length
		} else navBadge.style.display = "none"
	}
	listEl.style.display = _notificationHistory.length ? "" : "none"
	emptyEl.style.display = _notificationHistory.length ? "none" : ""

	listEl.innerHTML = _notificationHistory
		.map(n => {
			const d = new Date(n.at)
			const timeStr = d.toLocaleString(currentLocale())
			return `<div class="toast notification-history-row ${n.level === "warn" ? "warn" : ""}" style="position:static;animation:none;margin-bottom:8px">
      <div class="toast-title">${n.title}</div>
      <div class="toast-body">${n.body}</div>
      <div class="dim" style="font-size:10px;margin-top:6px">${timeStr}</div>
    </div>`
		})
		.join("")
}

document
	.getElementById("notificationsClearBtn")
	?.addEventListener("click", () => {
		_notificationHistory.length = 0
		renderNotificationsTab()
	})

// ===== Enhance Customers with save-data names =====
let _custSelectedId = null
let _custSortField = "lifetime_revenue" // sort order in the selector
let _custFilterTier = ""
let _custSearch2 = ""

function renderCustomersEnhanced(metrics, sd) {
	// ── Customer list: primarily from save, IPC IDs as a supplement ──────────────
	const saveMap = {} // id → full save data
	if (sd && sd.customers) {
		for (const c of sd.customers) saveMap[String(c.id)] = c
	}

	// IPC IDs from metrics
	const ipcIds = new Set(
		Object.keys(metrics)
			.filter(k => k.startsWith("customer:"))
			.map(k => k.split(":")[1]),
	)

	// Merge all known IDs (save + IPC)
	const allIds = [...new Set([...Object.keys(saveMap), ...ipcIds])]

	if (!allIds.length) {
		document.getElementById("custSelector").innerHTML = ""
		document.getElementById("custPanels").innerHTML =
			`<div style="color:var(--dim);padding:20px">${t("customers.no_data")}</div>`
		return
	}

	// Default selection
	if (!_custSelectedId || !allIds.includes(_custSelectedId)) {
		// Prefer the first customer with IPC metrics, otherwise the first save customer
		_custSelectedId = [...ipcIds][0] || allIds[0]
	}

	// ── Selector controls ──────────────────────────────────────────────
	const sel = document.getElementById("custSelector")

	// Only create search field + tier filter on first build
	if (!document.getElementById("custSearch2")) {
		const controls = document.createElement("div")
		controls.style.cssText =
			"display:flex;flex-direction:column;gap:6px;width:100%;margin-bottom:4px"
		controls.innerHTML = `
      <input id="custSearch2" type="text" placeholder="Search name…"
        style="background:var(--panel2);border:1px solid var(--line);border-radius:8px;color:var(--text);
        font-family:inherit;font-size:12px;padding:6px 10px;width:100%">
      <select id="custTierFilter"
        style="background:var(--panel2);border:1px solid var(--line);border-radius:8px;color:var(--text);
        font-family:inherit;font-size:12px;padding:6px 8px;width:100%">
        <option value="">All tiers</option>
        <option value="Platinum">Platinum</option>
        <option value="Gold">Gold</option>
        <option value="Silver">Silver</option>
        <option value="Bronze">Bronze</option>
      </select>
      <select id="custSortSel"
        style="background:var(--panel2);border:1px solid var(--line);border-radius:8px;color:var(--text);
        font-family:inherit;font-size:12px;padding:6px 8px;width:100%">
        <option value="lifetime_revenue">Sort: Lifetime €</option>
        <option value="last_hour_revenue">Sort: Last hour €</option>
        <option value="name">Sort: Name A–Z</option>
        <option value="health">Sort: Health</option>
        <option value="id">Sort: ID</option>
      </select>
      <span id="custSelCount" style="color:var(--dim);font-size:11px"></span>`
		sel.appendChild(controls)

		document.getElementById("custSearch2").addEventListener("input", e => {
			_custSearch2 = e.target.value.toLowerCase()
			renderCustomersEnhanced(window._lastMetrics || {}, window._lastSaveData)
		})
		document.getElementById("custTierFilter").addEventListener("change", e => {
			_custFilterTier = e.target.value
			renderCustomersEnhanced(window._lastMetrics || {}, window._lastSaveData)
		})
		document.getElementById("custSortSel").addEventListener("change", e => {
			_custSortField = e.target.value
			renderCustomersEnhanced(window._lastMetrics || {}, window._lastSaveData)
		})
	}

	// Remember metrics for later re-renders
	window._lastMetrics = metrics

	// ── Buttons ──────────────────────────────────────────────────────────
	// Remove the old button container and rebuild it. The container is completely
	// recreated on every poll (~1x/second) — without preserving the scroll position,
	// the list would jump back to 0 on every sync while you're
	// scrolling through it.
	let btnContainer = document.getElementById("custBtnContainer")
	const _prevScrollTop = btnContainer ? btnContainer.scrollTop : 0
	if (btnContainer) btnContainer.remove()
	btnContainer = document.createElement("div")
	btnContainer.id = "custBtnContainer"
	btnContainer.style.cssText = "padding:4px 0"
	sel.appendChild(btnContainer)

	// Build all customer objects
	let custList = allIds.map(cid => {
		const s = saveMap[cid]
		return {
			cid,
			name: s ? s.name : `${t("customers.id_prefix")}${cid}`,
			tier: s ? s.tier || "" : "",
			health: s ? s.health || 0 : 0,
			lifetime_revenue: s ? s.lifetime_revenue || 0 : 0,
			last_hour_revenue: s ? s.last_hour_revenue || 0 : 0,
			hasLive: ipcIds.has(cid),
			spreadCompromised: !!(
				s &&
				s.spread_compromise &&
				s.spread_compromise !== "None"
			),
			contractType: s ? s.contract_type || "OnDemand" : null,
		}
	})

	// Filter anwenden
	if (_custSearch2)
		custList = custList.filter(c => c.name.toLowerCase().includes(_custSearch2))
	if (_custFilterTier)
		custList = custList.filter(c => c.tier === _custFilterTier)

	// Sortierung
	custList.sort((a, b) => {
		if (_custSortField === "name") return a.name.localeCompare(b.name)
		if (_custSortField === "id") return +a.cid - +b.cid
		const va = a[_custSortField] ?? 0,
			vb = b[_custSortField] ?? 0
		return vb - va // absteigend
	})

	document.getElementById("custSelCount").textContent =
		`${custList.length} ${t("customers.count_suffix")}`

	for (const c of custList) {
		const btn = document.createElement("button")
		const isActive = c.cid === _custSelectedId
		btn.className =
			"cust-sel-btn" +
			(isActive ? " active" : "") +
			(c.hasLive ? " has-live" : "")
		btn.title =
			c.name +
			" (" +
			(c.hasLive
				? t("customers.live_tooltip")
				: t("customers.save_only_tooltip")) +
			")" +
			(c.spreadCompromised ? " — " + t("spread.rule_violated") : "")
		btn.innerHTML =
			(c.spreadCompromised
				? `<span class="cust-sel-spread-x" title="${t("spread.rule_violated")}">✗</span>`
				: "") +
			(c.contractType === "Reserved"
				? `<span class="cust-sel-contract-badge reserved" title="${t("contract.reserved")}">🔒</span>`
				: "") +
			`<span class="cust-sel-name">${_escOps(c.name)}</span>` +
			(c.tier
				? `<span class="tier-badge ${tierClass(c.tier)}" style="margin-left:4px;font-size:9px">${c.tier}</span>`
				: "") +
			(c.hasLive
				? `<span style="color:var(--green);font-size:9px;margin-left:3px">●</span>`
				: "") +
			`<span class="cust-sel-id">#${c.cid}</span>`
		btn.addEventListener("click", () => {
			_custSelectedId = c.cid
			renderCustomersEnhanced(metrics, sd)
		})
		btnContainer.appendChild(btn)
	}

	// ── Ex-customers (churn history) — clearly separated at the end of the list ────
	const exCustomers = (sd && sd.ex_customers) || []
	if (exCustomers.length) {
		const divider = document.createElement("div")
		divider.className = "cust-sel-divider"
		divider.textContent = t("customers.ex_customers_divider", {
			n: exCustomers.length,
		})
		btnContainer.appendChild(divider)
		for (const ex of exCustomers) {
			const row = document.createElement("div")
			row.className = "cust-sel-btn ex-customer"
			row.title = ex.reason
				? `${t("customers.ex_customer_reason")}: ${ex.reason}`
				: ""
			row.innerHTML =
				`<span class="cust-sel-name">${_escOps(ex.name)}</span>` +
				(ex.tier
					? `<span class="tier-badge ${tierClass(ex.tier)}" style="margin-left:4px;font-size:9px">${ex.tier}</span>`
					: "") +
				`<span class="cust-sel-id">${ex.id != null ? "#" + ex.id : ""}</span>`
			btnContainer.appendChild(row)
		}
	}
	btnContainer.scrollTop = _prevScrollTop

	// ── Detail-Panel ─────────────────────────────────────────────────────
	_buildCustomerDetailInto(
		document.getElementById("custPanels"),
		_custSelectedId,
		metrics,
		saveMap,
		ipcIds,
	)
}

// Builds the complete customer detail panel (header, save KPIs, live KPIs, sparklines,
// minute table, spread panel) into any container — used both by the
// Customer Detail tab and the Customer Detail popup (click on a name in the
// "Customers" table), so the display is guaranteed to stay identical.
function _buildCustomerDetailInto(container, cid, metrics, saveMap, ipcIds) {
	container.innerHTML = ""

	const prefix = `customer:${cid}:`
	const get = suffix => metrics[prefix + suffix]
	const sInfo = saveMap[cid] || null
	const hasLive = ipcIds.has(cid)

	const panel = document.createElement("div")
	panel.className = "panel"

	// Header
	const avPct = sInfo
		? ((sInfo.recent_availability || 1) * 100).toFixed(2)
		: null
	const hPct = sInfo ? Math.round((sInfo.health || 0) * 100) : null
	const hcol =
		hPct >= 90 ? "var(--green)" : hPct >= 50 ? "var(--amber)" : "var(--red)"
	panel.innerHTML = `
    <div style="display:flex;align-items:center;gap:10px;margin-bottom:14px;flex-wrap:wrap">
      <span style="font-size:18px;font-weight:800;color:var(--text)">${sInfo ? sInfo.name : t("customers.id_prefix") + cid}</span>
      ${sInfo && sInfo.tier ? `<span class="tier-badge ${tierClass(sInfo.tier)}">${sInfo.tier}</span>` : ""}
      ${sInfo && sInfo.archetype ? `<span style="color:var(--dim);font-size:12px">${sInfo.archetype}</span>` : ""}
      ${hasLive ? `<span style="font-size:10px;color:var(--green);background:color-mix(in srgb,var(--green) 12%,transparent);padding:2px 7px;border-radius:4px">● ${t("customers.live_badge")}</span>` : `<span style="font-size:10px;color:var(--amber);background:color-mix(in srgb,var(--amber) 12%,transparent);padding:2px 7px;border-radius:4px">○ ${t("customers.save_badge")}</span>`}
      <span style="color:var(--dim);font-size:11px;margin-left:auto">ID #${cid}</span>
    </div>`

	// Save data KPIs (always available once save is loaded)
	if (sInfo) {
		const saveKpis = document.createElement("div")
		saveKpis.className = "cust-kpi-row"
		saveKpis.style.marginBottom = "12px"
		const skDefs = [
			{
				label: t("customers.health"),
				v: hPct !== null ? hPct + "%" : "–",
				col: hcol,
			},
			{
				label: t("customers.uptime"),
				v: avPct !== null ? avPct + "%" : "–",
				col:
					(sInfo.recent_availability || 1) >= 0.999
						? "var(--green)"
						: "var(--amber)",
			},
			{
				label: t("customers.rps"),
				v: sInfo.rps > 0 ? sInfo.rps.toFixed(1) : "–",
				col: "var(--accent)",
			},
			{
				label: t("customers.egress"),
				v: sInfo.egress_gbps > 0 ? sInfo.egress_gbps.toFixed(3) + " Gbps" : "–",
				col: "var(--cyan)",
			},
			{
				label: t("customers.lifetime_eur"),
				v:
					sInfo.lifetime_revenue > 0
						? "$" + fmtMoney(sInfo.lifetime_revenue, true)
						: "–",
				col: "var(--green)",
			},
			{
				label: t("customers.last_hour_eur"),
				v:
					sInfo.last_hour_revenue > 0
						? "$" + fmtMoney(sInfo.last_hour_revenue, true)
						: "–",
				col: "var(--accent2)",
			},
			{
				label: t("customers.month_eur"),
				v:
					sInfo.monthly_revenue > 0
						? "$" + fmtMoney(sInfo.monthly_revenue, true)
						: "–",
				col: "var(--accent2)",
			},
			{
				label: t("customers.outage"),
				v:
					(sInfo.outage_minutes || 0) > 0
						? sInfo.outage_minutes.toFixed(1) + " min"
						: "–",
				col: (sInfo.outage_minutes || 0) > 0 ? "var(--amber)" : "var(--dim)",
			},
			{
				label: t("customers.sla_credits"),
				v: (sInfo.sla_credits || 0) > 0 ? String(sInfo.sla_credits) : "–",
				col: (sInfo.sla_credits || 0) > 0 ? "var(--amber)" : "var(--dim)",
			},
			{
				label: t("customers.probation"),
				v: sInfo.on_probation ? "⚠ " + t("customers.yes") : t("customers.no"),
				col: sInfo.on_probation ? "var(--amber)" : "var(--dim)",
			},
			{
				label: t("customers.status"),
				v: sInfo.breached
					? "⚡ " + t("customers.breach")
					: sInfo.lifecycle || t("customers.active"),
				col: sInfo.breached ? "var(--red)" : "var(--green)",
			},
			{
				label: t("customers.services"),
				v: (sInfo.services || []).join(", ") || "–",
				col: "var(--dim)",
			},
			{
				label: t("contract.title"),
				v:
					sInfo.contract_type === "Reserved"
						? "🔒 " + t("contract.reserved")
						: t("contract.on_demand"),
				col:
					sInfo.contract_type === "Reserved" ? "var(--accent2)" : "var(--dim)",
			},
		]
		if (sInfo.contract_type === "Reserved") {
			skDefs.push(
				{
					label: t("contract.discount"),
					v: sInfo.contract_discount_pct + "%",
					col: "var(--green)",
				},
				{
					label: t("contract.remaining"),
					v:
						sInfo.contract_remaining_s > 0
							? Math.round(sInfo.contract_remaining_s / 86400) + "d"
							: "–",
					col: "var(--dim)",
				},
				{
					label: t("contract.prepaid"),
					v: "$" + fmtMoney(sInfo.contract_prepaid_revenue, true),
					col: "var(--accent2)",
				},
			)
		}
		for (const d of skDefs) {
			const el = document.createElement("div")
			el.className = "cust-kpi"
			el.innerHTML = `<div class="cust-kpi-label">${d.label}</div><div class="cust-kpi-val" style="color:${d.col};font-size:13px">${d.v}</div>`
			saveKpis.appendChild(el)
		}
		panel.appendChild(saveKpis)
	}

	// Live IPC KPIs (only if metrics are available)
	if (hasLive) {
		const kpiRow = document.createElement("div")
		kpiRow.className = "cust-kpi-row"
		const CKPIS = [
			{ s: "rps", label: t("customers.rps_live"), colorFn: v => "" },
			{
				s: "p50_ms",
				label: t("customers.p50"),
				colorFn: v => (v < 10 ? "green" : v < 50 ? "amber" : "red"),
			},
			{
				s: "p95_ms",
				label: t("customers.p95"),
				colorFn: v => (v < 15 ? "green" : v < 80 ? "amber" : "red"),
			},
			{
				s: "p99_ms",
				label: "p99 ms",
				colorFn: v => (v < 20 ? "green" : v < 100 ? "amber" : "red"),
			},
			{ s: "p999_ms", label: t("customers.p999"), colorFn: v => "" },
			{ s: "egress_gbps", label: t("customers.egress_live"), colorFn: v => "" },
			{
				s: "minute_uptime_pct",
				label: t("customers.uptime_pct"),
				colorFn: v => (v >= 99.9 ? "green" : v >= 95 ? "amber" : "red"),
			},
			{
				s: "failed_per_sec",
				label: t("customers.error_rate"),
				colorFn: v => (v === 0 ? "green" : v < 1 ? "amber" : "red"),
			},
		]
		const liveHead = document.createElement("div")
		liveHead.style.cssText =
			"font-size:10px;font-weight:700;color:var(--green);letter-spacing:.05em;text-transform:uppercase;margin-bottom:6px"
		liveHead.textContent = t("customers.live_metrics_header")
		panel.appendChild(liveHead)
		for (const ck of CKPIS) {
			const m = get(ck.s)
			if (!m) continue
			const { v, unit } = decodeLatest(m)
			const cls = v !== null ? ck.colorFn(v) : ""
			const ckEl = document.createElement("div")
			ckEl.className = "cust-kpi"
			ckEl.innerHTML = `<div class="cust-kpi-label">${ck.label}</div>
        <div class="cust-kpi-val ${cls}">${fmt(v, unit)}</div>`
			kpiRow.appendChild(ckEl)
		}
		panel.appendChild(kpiRow)

		// Sparklines
		const sparkRow = document.createElement("div")
		sparkRow.style.cssText =
			"display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:10px;margin-bottom:14px"
		const allCustKeys = Object.keys(metrics)
			.filter(k => k.startsWith(prefix) && !k.includes("minute_"))
			.map(k => k.slice(prefix.length))
		for (const s of allCustKeys) {
			const m = get(s)
			if (!m) continue
			const col = sparkColor(prefix + s)
			const { v, unit } = decodeLatest(m)
			const sc = document.createElement("div")
			sc.className = "spark-card"
			sc.innerHTML = `<div class="spark-title mono">${s}</div><div class="spark-val" style="color:${col}">${fmt(v, unit)}</div>`
			sc.appendChild(sparkSvg(decodeAll(m), col))
			sparkRow.appendChild(sc)
		}
		panel.appendChild(sparkRow)

		// Minuten-Tabelle
		const minKeys = [
			"minute_uptime_pct",
			"minute_p99_max_ms",
			"minute_failed",
			"minute_dollars",
		]
		const hasMinute = minKeys.some(k => get(k))
		if (hasMinute) {
			const tbl = document.createElement("table")
			tbl.innerHTML = `<tr><th>${t("customers.minute_metric")}</th><th>${t("customers.history")}</th></tr>`
			for (const mk of minKeys) {
				const m = get(mk)
				if (!m) continue
				const samples = getSamples(m)
				const last5 = samples.slice(-5).map(r => {
					const { v, unit } = decodeVal(r, m.scale, m.path)
					return fmt(v, unit)
				})
				const tr = document.createElement("tr")
				tr.innerHTML = `<td class="dim mono-cell">${mk.replace("minute_", "")}</td><td class="mono-cell">${last5.join(" → ")}</td>`
				tbl.appendChild(tr)
			}
			panel.appendChild(tbl)
		}
	}

	container.appendChild(panel)
	if (sInfo) container.appendChild(_buildCustomerHostsPanel(sInfo))
	container.appendChild(_buildSpreadPanel(sInfo, cid))
}

// ===== "Which servers is this running on?" -- list of hosts on which this
// customer's workloads run (server.py: inversion of host.served_customer_ids), with
// a link to the same device detail popup as in "Racks & Ports". =====
function _buildCustomerHostsPanel(sInfo) {
	const panel = document.createElement("div")
	panel.className = "panel"
	const hosts = sInfo.hosts || []
	const rows = hosts
		.map(
			h => `
    <tr class="cust-host-row" data-host-id="${h.id}" style="cursor:pointer">
      <td>${_escOps(h.name)}</td>
      <td class="dim">${_escOps(h.rack_name)}</td>
      <td class="dim mono-cell" style="text-align:right">Details →</td>
    </tr>`,
		)
		.join("")
	panel.innerHTML = `
    <h3>Servers <span class="dim" style="font-weight:400;font-size:11px">(${hosts.length})</span></h3>
    <div class="dim" style="font-size:10px;margin-bottom:8px">Servers on which this customer's workloads run — click opens the same server view as in "Racks & Ports".</div>
    <table>${rows || '<tr><td class="dim">No server assignment found (customer currently not placed or only non-VM services).</td></tr>'}</table>`
	panel.querySelectorAll(".cust-host-row").forEach(row => {
		row.addEventListener("click", () => {
			showDeviceDetailModal(
				"Host",
				parseInt(row.dataset.hostId),
				window._lastSaveData || saveData,
			)
		})
	})
	return panel
}

// ===== Customer Detail popup (from the "Customers" table) =====
// Shows exactly the same detail view as the Customer Detail tab (via
// _buildCustomerDetailInto), just in a larger modal instead of a tab switch —
// plus a button to jump directly into the full Customer Detail tab anyway.
function showCustomerDetailModal(cid) {
	let modal = document.getElementById("customerDetailModal")
	if (!modal) {
		modal = document.createElement("div")
		modal.id = "customerDetailModal"
		modal.className = "modal-overlay"
		document.body.appendChild(modal)
		modal.addEventListener("click", e => {
			if (e.target === modal) modal.style.display = "none"
		})
	}
	modal.innerHTML = `
    <div class="modal-box modal-box-lg">
      <div class="modal-head">
        <div style="font-size:10px;color:var(--dim);text-transform:uppercase;letter-spacing:.05em">${t("customers.detail_modal_title")}</div>
        <span class="pp-close" id="customerDetailModalClose">✕</span>
      </div>
      <div id="customerDetailModalBody"></div>
      <div style="margin-top:14px;text-align:right">
        <button id="customerDetailModalJump" class="diagnose-btn">${t("customers.jump_to_detail_tab")} →</button>
      </div>
    </div>`

	const saveMap = {}
	if (window._lastSaveData && window._lastSaveData.customers) {
		for (const c of window._lastSaveData.customers) saveMap[String(c.id)] = c
	}
	const metrics = window._lastMetrics || {}
	const ipcIds = new Set(
		Object.keys(metrics)
			.filter(k => k.startsWith("customer:"))
			.map(k => k.split(":")[1]),
	)
	_buildCustomerDetailInto(
		document.getElementById("customerDetailModalBody"),
		String(cid),
		metrics,
		saveMap,
		ipcIds,
	)

	modal
		.querySelector("#customerDetailModalClose")
		.addEventListener("click", () => {
			modal.style.display = "none"
		})
	modal
		.querySelector("#customerDetailModalJump")
		.addEventListener("click", () => {
			modal.style.display = "none"
			_custSelectedId = String(cid)
			activateTab("customers")
			renderCustomersEnhanced(window._lastMetrics || {}, window._lastSaveData)
		})
	modal.style.display = "flex"
}

// ===== "Spread" (spread_compromise) panel =====
// spread_compromise is a field from the save file (root.customers[id].spread_compromise)
// that indicates whether the redundancy level booked by the customer (Single/MultiAz/Replicated)
// is currently being honored by the actual workload placement — "None" means
// everything's fine, any other value means the placement violates the redundancy
// requirement (e.g. all VMs ended up on the same AZ despite a MultiAz contract). Supplemented
// with the actual host/rack/AZ spread from the live placements (inspect_customers), if
// an IPC connection exists.
function _buildSpreadPanel(sInfo, cid) {
	const panel = document.createElement("div")
	panel.className = "panel"

	const compromise = sInfo ? sInfo.spread_compromise || "None" : null
	const isCompromised = compromise && compromise !== "None"
	const redundancy = sInfo ? sInfo.redundancy || "–" : "–"

	// Live placements for this customer from the most recently received inspect_customers response
	let placements = []
	if (Array.isArray(window._lastCustsLive)) {
		const raw = window._lastCustsLive.find(
			c => c && (c.id ?? c.customer_id ?? c.customer?.id) == cid,
		)
		if (raw && Array.isArray(raw.placements)) placements = raw.placements
	}
	const distinctHosts = new Set(placements.map(p => p.host_id)).size
	const distinctRacks = new Set(placements.map(p => p.rack_id)).size
	const distinctAzs = new Set(placements.map(p => p.az_id)).size

	// Contract condition per redundancy level: what must be satisfied for the
	// redundancy booked by the customer to actually be given. Rules derived from the
	// observable behavior of spread_compromise (only "None" == ok) and the redundancy
	// level names — the game itself doesn't deliver the formula via GDScript/save data.
	let ruleText = t("spread.rule_unknown"),
		ruleMet = null
	if (redundancy === "Single") {
		ruleText = t("spread.rule_single")
		ruleMet = true
	} else if (redundancy === "Replicated") {
		ruleText = t("spread.rule_replicated")
		if (placements.length) ruleMet = distinctHosts >= 2
	} else if (redundancy === "MultiAz") {
		ruleText = t("spread.rule_multiaz")
		if (placements.length) ruleMet = distinctAzs >= 2
	}
	// spread_compromise (authoritative from the save) takes precedence over the derived check,
	// if both are present and disagree.
	if (sInfo && isCompromised) ruleMet = false
	else if (
		sInfo &&
		!isCompromised &&
		redundancy !== "Single" &&
		!placements.length
	)
		ruleMet = null

	let bodyHtml
	if (!sInfo) {
		bodyHtml = `<div class="dim">${t("customers.no_data")}</div>`
	} else {
		const statusColor = isCompromised ? "var(--red)" : "var(--green)"
		const statusText = isCompromised ? compromise : t("spread.ok")
		bodyHtml = `
      <div class="cust-kpi-row">
        <div class="cust-kpi">
          <div class="cust-kpi-label">${t("spread.status")}</div>
          <div class="cust-kpi-val" style="color:${statusColor};font-size:13px">${statusText}</div>
        </div>
        <div class="cust-kpi">
          <div class="cust-kpi-label">${t("spread.redundancy")}</div>
          <div class="cust-kpi-val" style="font-size:13px">${redundancy}</div>
        </div>
        <div class="cust-kpi">
          <div class="cust-kpi-label">${t("spread.multi_az_required")}</div>
          <div class="cust-kpi-val" style="font-size:13px">${sInfo.multi_az ? t("customers.yes") : t("customers.no")}</div>
        </div>
        <div class="cust-kpi">
          <div class="cust-kpi-label">${t("spread.dedicated_hosts")}</div>
          <div class="cust-kpi-val" style="font-size:13px">${sInfo.dedicated_hosts ? t("customers.yes") : t("customers.no")}</div>
        </div>
        ${
					placements.length
						? `
        <div class="cust-kpi">
          <div class="cust-kpi-label">${t("spread.distinct_hosts")}</div>
          <div class="cust-kpi-val" style="color:var(--cyan);font-size:13px">${distinctHosts}</div>
        </div>
        <div class="cust-kpi">
          <div class="cust-kpi-label">${t("spread.distinct_racks")}</div>
          <div class="cust-kpi-val" style="color:var(--cyan);font-size:13px">${distinctRacks}</div>
        </div>
        <div class="cust-kpi">
          <div class="cust-kpi-label">${t("spread.distinct_azs")}</div>
          <div class="cust-kpi-val" style="color:var(--cyan);font-size:13px">${distinctAzs}</div>
        </div>`
						: ""
				}
      </div>
      <div style="margin-top:12px;padding:10px 12px;background:var(--panel2);border:1px solid var(--line);border-radius:8px">
        <div style="font-size:10px;color:var(--dim);text-transform:uppercase;letter-spacing:.05em;margin-bottom:4px">${t("spread.rule_title")}</div>
        <div style="font-size:12px;margin-bottom:6px">${ruleText}</div>
        <div style="font-size:10px;color:var(--dim);text-transform:uppercase;letter-spacing:.05em;margin-bottom:2px">${t("spread.compliance_title")}</div>
        <span class="badge-${ruleMet === true ? "ok" : ruleMet === false ? "err" : "dim"}" style="font-weight:700">${
					ruleMet === true
						? "✓ " + t("spread.rule_met")
						: ruleMet === false
							? "✕ " + t("spread.rule_violated")
							: t("spread.rule_unchecked")
				}</span>
      </div>
      ${
				placements.length
					? `
      <div style="overflow-x:auto;margin-top:10px">
        <table>
          <thead><tr><th>${t("spread.col_host")}</th><th>${t("spread.col_az")}</th><th>${t("spread.col_rack")}</th><th>${t("spread.col_workloads")}</th></tr></thead>
          <tbody>${placements
						.map(
							p => `<tr>
            <td class="mono-cell">${p.host_display_name_plain || p.host_display_name || "#" + p.host_id}</td>
            <td class="dim">AZ ${p.az_id ?? "–"}</td>
            <td class="dim">${p.rack_id ?? "–"}</td>
            <td class="mono-cell">${(p.kinds || []).map(k => `${k.count}× ${k.kind_label || k.kind_tag}`).join(", ") || (p.workload_count ?? "–")}</td>
          </tr>`,
						)
						.join("")}</tbody>
        </table>
      </div>`
					: `<div class="dim" style="margin-top:8px;font-size:11px">${t("spread.no_live_placements")}</div>`
			}`
	}

	panel.innerHTML = `<h3>${t("spread.title")}</h3>${bodyHtml}`
	return panel
}

// ===== Prospects tab (requested customers, waiting for accept/pass) =====
// prospects_list comes from server.py (root.prospects of the save file), including a
// rough fleet capacity check (best_host_free_* / can_serve_now). Purely
// informational — the mod can't report accept/pass back to the game (see
// note in the diagnose modal: no back channel to the game exists).
function renderProspectsTab(saveData) {
	const grid = document.getElementById("prospectsGrid")
	const empty = document.getElementById("prospectsEmpty")
	const countEl = document.getElementById("prospectsCount")
	const navBadge = document.getElementById("prospectsNavBadge")
	if (!grid) return

	const prospects = (saveData && saveData.prospects_list) || []
	const isNewProspect = _checkForNewProspects(prospects)
	if (countEl)
		countEl.textContent = prospects.length + " " + t("prospects.count_suffix")
	const redP = prospects.filter(p => p.can_serve_now === false).length
	const yellowP = prospects.filter(
		p =>
			p.can_serve_now !== false &&
			p.expires_in_s != null &&
			p.expires_in_s < 3600,
	).length
	const greenP = prospects.length - redP - yellowP
	_renderTriBadge(navBadge, redP, yellowP, greenP)
	if (isNewProspect) _pulseBadge(navBadge)
	grid.style.display = prospects.length ? "" : "none"
	empty.style.display = prospects.length ? "none" : ""
	if (!prospects.length) {
		grid.innerHTML = ""
		return
	}

	grid.innerHTML = ""
	for (const p of prospects) {
		const vm = p.vm_spec
		const card = document.createElement("div")
		card.className = "prospect-card"

		let wantHtml = "–"
		if (vm) {
			wantHtml =
				`${vm.target_count}× VM · ${vm.vcpu} vCPU · ${(vm.memory_mb / 1024).toFixed(0)} GB RAM · ${vm.block_gb} GB Disk` +
				(vm.accelerator ? ` · ${vm.accelerator}` : "") +
				(vm.rps_per_vm ? ` · ${vm.rps_per_vm.toFixed(1)} req/s/VM` : "")
		} else if (p.services.length) {
			wantHtml = p.services.join(", ")
		}

		const fitPct = (used, total) =>
			total > 0 ? Math.min(100, (used / total) * 100) : 0
		const vcpuPct = vm ? fitPct(vm.vcpu, p.best_host_free_vcpu) : 0
		const memPct = vm ? fitPct(vm.memory_mb / 1024, p.best_host_free_mem_gb) : 0
		const diskPct = vm
			? fitPct(vm.block_gb, p.best_host_free_disk_tb * 1024)
			: 0

		const expiresStr =
			p.expires_in_s != null
				? p.expires_in_s > 3600
					? Math.round(p.expires_in_s / 3600) + "h"
					: Math.max(0, Math.round(p.expires_in_s / 60)) + "min"
				: "–"

		card.innerHTML = `
      <div class="prospect-card-head">
        <span class="prospect-card-name">${_escOps(p.name)}</span>
        <span class="tier-badge ${tierClass(p.tier)}">${p.tier}</span>
        <span class="prospect-card-arch">${p.archetype}</span>
        <div class="prospect-money">
          <div class="rev">$${p.signup_bonus.toFixed(0)}</div>
          <div class="bonus">${t("prospects.signup_bonus")}</div>
        </div>
      </div>
      <div class="dim" style="font-size:11px">${t("prospects.expires_in")}: ${expiresStr} · ${t("prospects.services")}: ${p.services.join(", ") || "–"}</div>

      <div class="prospect-section-label">${t("prospects.wants")}</div>
      <div style="font-size:12px">${wantHtml}</div>

      ${
				vm
					? `
      <div class="prospect-section-label">${t("prospects.can_serve")} —
        <span style="color:${p.can_serve_now ? "var(--green)" : "var(--red)"};font-weight:700">${p.can_serve_now ? t("prospects.comfortable") : t("prospects.tight")}</span>
      </div>
      <div class="prospect-fit-row"><span style="width:38px">vCPU</span><div class="prospect-fit-bar"><div style="width:${vcpuPct.toFixed(0)}%;background:${vcpuPct > 90 ? "var(--red)" : "var(--cyan)"}"></div></div><span class="mono-cell">${p.best_host_free_vcpu.toFixed(0)} ${t("prospects.free")}</span></div>
      <div class="prospect-fit-row"><span style="width:38px">RAM</span><div class="prospect-fit-bar"><div style="width:${memPct.toFixed(0)}%;background:${memPct > 90 ? "var(--red)" : "var(--cyan)"}"></div></div><span class="mono-cell">${p.best_host_free_mem_gb.toFixed(0)} GB ${t("prospects.free")}</span></div>
      <div class="prospect-fit-row"><span style="width:38px">Disk</span><div class="prospect-fit-bar"><div style="width:${diskPct.toFixed(0)}%;background:${diskPct > 90 ? "var(--red)" : "var(--cyan)"}"></div></div><span class="mono-cell">${p.best_host_free_disk_tb.toFixed(1)} TB ${t("prospects.free")}</span></div>
      `
					: ""
			}

      <div class="prospect-flags">
        <span class="prospect-flag ${p.requires_multi_az ? "active" : ""}">${t("spread.multi_az_required")}: ${p.requires_multi_az ? t("customers.yes") : t("customers.no")}</span>
        <span class="prospect-flag ${p.requires_dedicated_hosts ? "active" : ""}">${t("spread.dedicated_hosts")}: ${p.requires_dedicated_hosts ? t("customers.yes") : t("customers.no")}</span>
        <span class="prospect-flag ${p.requires_private_segment ? "active" : ""}">${t("prospects.private_segment")}: ${p.requires_private_segment ? t("customers.yes") : t("customers.no")}</span>
        ${p.compliance_required && p.compliance_required !== "None" ? `<span class="prospect-flag active">${t("prospects.compliance")}: ${p.compliance_required}</span>` : ""}
        ${p.reservation_term_months ? `<span class="prospect-flag">${t("prospects.reservation")}: ${p.reservation_term_months}mo · -${p.reservation_discount_pct}%</span>` : ""}
      </div>
      <div class="prospect-actions">
        <button class="prospect-accept-btn" data-id="${p.id}">${t("prospects.accept")}</button>
        <button class="prospect-reject-btn" data-id="${p.id}">${t("prospects.reject")}</button>
      </div>`
		card.querySelector(".prospect-accept-btn").addEventListener("click", () => {
			sendGameCommand(
				"AcceptProspect",
				{
					prospect_id: p.id,
					isolate_mode: "",
					isolate_segment_id: 0,
					isolate_dedicate: false,
				},
				{ label: t("prospects.accept") + ": " + p.name },
			)
		})
		card.querySelector(".prospect-reject-btn").addEventListener("click", () => {
			sendGameCommand(
				"RejectProspect",
				{ prospect_id: p.id },
				{ label: t("prospects.reject") + ": " + p.name },
			)
		})
		grid.appendChild(card)
	}
}

// ===== Shop tab (catalog from the game, buying via the back channel) =====
// catalog comes from IpcClient.request_catalog() (real native engine data, exported
// by the mod to shop_catalog.json every ~15s) — the same sections/fields as
// the in-game shop view (scripts/ui/panels/ops_console/areas/shop_view.gd).
// "tray" has NO simple buy command (requires 3D placement in the game), so
// there's no buy button there, just info.
const SHOP_SECTIONS = [
	{ id: "hosts", catalogKey: "hosts", buyType: "BuyHost" },
	{ id: "racks", catalogKey: "racks", buyType: "BuyRack" },
	{ id: "switches", catalogKey: "switches", buyType: "BuySwitch" },
	{ id: "gateways", catalogKey: "gateway_skus", buyType: "BuyGateway" },
	{ id: "appliances", catalogKey: "appliances", buyType: "BuyAppliance" },
	{ id: "trays", catalogKey: "trays", buyType: null },
]
let _shopActiveSection = (function () {
	try {
		return localStorage.getItem("uptime-shop-section") || "hosts"
	} catch (e) {
		return "hosts"
	}
})()
let _lastShopCatalog = {}

function _shopSpecLine(item) {
	const bits = []
	if (item.vcpu) bits.push(item.vcpu + " vCPU")
	if (item.mem_mb) bits.push((item.mem_mb / 1024).toFixed(0) + " GB RAM")
	if (item.ssd_gb) bits.push(item.ssd_gb + " GB SSD")
	if (item.u_size) bits.push(item.u_size + "U")
	if (item.power_w) bits.push(item.power_w + " W")
	if (item.port_count) bits.push(item.port_count + "× Port")
	if (item.fabric_capacity_gbps)
		bits.push(item.fabric_capacity_gbps + " Gbps Fabric")
	if (item.capacity_u) bits.push(item.capacity_u + "U Rack")
	return bits.join(" · ")
}

function _bindShopSectionToggle() {
	const box = document.getElementById("shopSectionToggle")
	if (!box || box.dataset.bound) return
	box.dataset.bound = "1"
	box.innerHTML = SHOP_SECTIONS.map(
		s =>
			`<button class="infra-view-btn" data-section="${s.id}">${t("shop.section_" + s.id)}</button>`,
	).join("")
	box.querySelectorAll("button").forEach(btn => {
		btn.addEventListener("click", () => {
			_shopActiveSection = btn.dataset.section
			try {
				localStorage.setItem("uptime-shop-section", _shopActiveSection)
			} catch (e) {}
			renderShopTab(_lastShopCatalog)
		})
	})
}

function renderShopTab(catalog) {
	_lastShopCatalog = catalog || {}
	_bindShopSectionToggle()
	document.querySelectorAll("#shopSectionToggle button").forEach(btn => {
		btn.classList.toggle("active", btn.dataset.section === _shopActiveSection)
	})

	const grid = document.getElementById("shopGrid")
	const empty = document.getElementById("shopEmpty")
	if (!grid) return

	const hasAny = SHOP_SECTIONS.some(
		s =>
			Array.isArray(_lastShopCatalog[s.catalogKey]) &&
			_lastShopCatalog[s.catalogKey].length,
	)
	grid.style.display = hasAny ? "" : "none"
	empty.style.display = hasAny ? "none" : ""
	if (!hasAny) {
		grid.innerHTML = ""
		return
	}

	const section =
		SHOP_SECTIONS.find(s => s.id === _shopActiveSection) || SHOP_SECTIONS[0]
	const items = _lastShopCatalog[section.catalogKey] || []
	grid.innerHTML = ""
	if (!items.length) {
		grid.innerHTML = `<div class="panel" style="color:var(--dim)">${t("shop.section_empty")}</div>`
		return
	}
	for (const item of items) {
		const name = item.name || item.kind_id || "?"
		const price =
			item.capex_dollars != null
				? "$" + fmtMoney(item.capex_dollars, true)
				: "–"
		const specs = _shopSpecLine(item)
		const card = document.createElement("div")
		card.className = "prospect-card"
		card.innerHTML = `
      <div class="prospect-card-head">
        <span class="prospect-card-name">${name}</span>
        <div class="prospect-money"><div class="rev">${price}</div></div>
      </div>
      ${specs ? `<div class="dim" style="font-size:11px;margin-top:4px">${specs}</div>` : ""}
      ${
				section.buyType
					? `<div class="prospect-actions"><button class="prospect-accept-btn shop-buy-btn">${t("shop.buy")}</button></div>`
					: `<div class="dim" style="font-size:10px;margin-top:10px">${t("shop.needs_placement")}</div>`
			}`
		const buyBtn = card.querySelector(".shop-buy-btn")
		if (buyBtn)
			buyBtn.addEventListener("click", () => {
				sendGameCommand(
					section.buyType,
					{ sku_name: name },
					{ label: t("shop.buy") + ": " + name },
				)
			})
		grid.appendChild(card)
	}
}

// ===== Cheat menu (parameter tuning via the back channel) =====
const CHEAT_DIFF_WIRE = ["easy", "standard", "hard"]
const CHEAT_DIFF_LABELS = ["Easy", "Standard", "Hard"]
const CHEAT_HOSTILITY_WIRE = [null, 0.5, 1.0, 2.0]
const CHEAT_HOSTILITY_LABELS = ["Match", "Calm", "Standard", "Aggressive"]

function _bindCheatMenu() {
	const box = document.getElementById("tab-cheats")
	if (!box || box.dataset.bound) return
	box.dataset.bound = "1"

	document
		.getElementById("cheatOvercommitBtn")
		.addEventListener("click", () => {
			const v = parseFloat(
				document.getElementById("cheatOvercommitInput").value,
			)
			if (!isFinite(v)) return
			sendGameCommand(
				"SetFleetOvercommit",
				{ ratio: v },
				{ label: "Fleet Overcommit" },
			)
		})
	document.getElementById("cheatAutoApprove").addEventListener("change", e => {
		sendGameCommand(
			"SetBusinessPolicy",
			{ auto_approve_growth: e.target.checked },
			{ label: t("cheats.auto_approve_growth") },
		)
	})
	document.getElementById("cheatAutoEvacuate").addEventListener("change", e => {
		sendGameCommand(
			"SetStaffPolicy",
			{ auto_evacuate_stranded: e.target.checked },
			{ label: t("cheats.auto_evacuate") },
		)
	})

	const diffBox = document.getElementById("cheatDifficultyBtns")
	diffBox.innerHTML = CHEAT_DIFF_WIRE.map(
		(w, i) =>
			`<button class="diagnose-btn" data-i="${i}">${CHEAT_DIFF_LABELS[i]}</button>`,
	).join("")
	diffBox.querySelectorAll("button").forEach(btn => {
		btn.addEventListener("click", () => {
			const level = CHEAT_DIFF_WIRE[parseInt(btn.dataset.i)]
			sendGameCommand(
				"SetDifficulty",
				{ level },
				{ label: "Difficulty: " + level },
			)
		})
	})

	const hostBox = document.getElementById("cheatHostilityBtns")
	hostBox.innerHTML = CHEAT_HOSTILITY_LABELS.map(
		(l, i) => `<button class="diagnose-btn" data-i="${i}">${l}</button>`,
	).join("")
	hostBox.querySelectorAll("button").forEach(btn => {
		btn.addEventListener("click", () => {
			const hostility = CHEAT_HOSTILITY_WIRE[parseInt(btn.dataset.i)]
			sendGameCommand(
				"SetHostility",
				{ hostility },
				{
					label:
						"Hostility: " + CHEAT_HOSTILITY_LABELS[parseInt(btn.dataset.i)],
				},
			)
		})
	})

	// Cash/reputation: no real native command (see save_cheat.gd in the mod) --
	// mod_commands.gd instead patches the save file directly and reloads
	// it. Each field only sends the one changed value, the other one
	// stays untouched (mod_commands.gd/save_cheat.gd each keep whichever
	// value isn't specified).
	document.getElementById("cheatCashBtn").addEventListener("click", () => {
		const v = parseFloat(document.getElementById("cheatCashInput").value)
		if (!isFinite(v)) return
		sendGameCommand(
			"SetCashReputation",
			{ cash: v },
			{ label: t("cheats.cash_label") },
		)
	})
	document
		.getElementById("cheatReputationBtn")
		.addEventListener("click", () => {
			const v = parseFloat(
				document.getElementById("cheatReputationInput").value,
			)
			if (!isFinite(v)) return
			sendGameCommand(
				"SetCashReputation",
				{ reputation: v },
				{ label: t("cheats.reputation_label") },
			)
		})
	document
		.getElementById("dbResetBtn")
		.addEventListener("click", _showDbResetConfirm)
}

// Confirmation popup before completely deleting dashboard_state.db (layouts +
// history/events) -- uses the same modal mechanism as the detail modals
// (_ensureModal, see line ~1032), so it doesn't feel like a foreign
// browser confirm().
function _showDbResetConfirm() {
	const modal = _ensureModal("dbResetModal")
	modal.innerHTML = `
    <div class="modal-box">
      <div class="modal-head">
        <div style="font-size:16px;font-weight:800;color:var(--red)">${t("cheats.db_reset_confirm_title")}</div>
        <span class="pp-close" id="dbResetModalClose">✕</span>
      </div>
      <div class="dim" style="font-size:12px;margin:10px 0 16px">${t("cheats.db_reset_confirm_body")}</div>
      <div style="display:flex;gap:8px;justify-content:flex-end">
        <button id="dbResetCancelBtn" class="diagnose-btn">${t("cheats.db_reset_cancel")}</button>
        <button id="dbResetConfirmBtn" class="diagnose-btn" style="background:var(--red);color:#fff;border-color:var(--red)">${t("cheats.db_reset_confirm_btn")}</button>
      </div>
    </div>`
	modal.style.display = "flex"
	modal.querySelector("#dbResetModalClose").addEventListener("click", () => {
		modal.style.display = "none"
	})
	modal.querySelector("#dbResetCancelBtn").addEventListener("click", () => {
		modal.style.display = "none"
	})
	modal
		.querySelector("#dbResetConfirmBtn")
		.addEventListener("click", async () => {
			modal.style.display = "none"
			try {
				await fetch("/db_reset", { method: "POST", body: JSON.stringify({}) })
			} catch (e) {}
			location.reload()
		})
}

// ===== Network tab (overview like in the game: Map > Network) =====
function _networkHostNameMap(saveData) {
	const map = {}
	const pm = (saveData && saveData.port_map) || {}
	for (const p of Object.values(pm)) {
		if (p.owner_kind === "Host") map[p.owner_id] = p.owner_name
	}
	return map
}

function renderNetworkTab(metrics, saveData) {
	const kpisEl = document.getElementById("networkKpis")
	if (!kpisEl) return
	const net = (saveData && saveData.network) || {}
	const dev = (saveData && saveData.devices) || {}

	const uplinkM = metrics["fleet:uplink_capacity_gbps"]
	const uplinkCap = uplinkM ? decodeLatest(uplinkM).v : null

	const kpiDefs = [
		{
			label: t("network.egress"),
			v: net.egress_gbps != null ? net.egress_gbps.toFixed(2) + " Gbps" : "–",
			color: "var(--cyan)",
		},
		{
			label: t("network.ingress"),
			v: net.ingress_gbps != null ? net.ingress_gbps.toFixed(2) + " Gbps" : "–",
			color: "var(--accent2)",
		},
		{
			label: t("network.uplink_capacity"),
			v: uplinkCap != null ? uplinkCap.toFixed(2) + " Gbps" : "–",
			color: "var(--accent)",
		},
		{
			label: t("network.switches"),
			v: dev.switches ?? "–",
			color: "var(--cyan)",
		},
		{
			label: t("network.cables"),
			v: net.cables_count ?? "–",
			color: "var(--dim)",
		},
		{
			label: t("network.down_links"),
			v: net.down_links ?? 0,
			color: net.down_links > 0 ? "var(--red)" : "var(--green)",
		},
		{
			label: t("network.border"),
			v: net.border_ha ? t("network.border_ha") : t("network.border_spof"),
			color: net.border_ha ? "var(--green)" : "var(--red)",
		},
		{
			label: t("network.backbone"),
			v:
				net.backbone_load_gbps != null
					? (net.backbone_load_gbps * 1000).toFixed(1) + " Mbps"
					: "–",
			color: "var(--dim)",
		},
	]
	kpisEl.innerHTML = kpiDefs
		.map(
			d => `
    <div class="kpi"><div class="kpi-label">${d.label}</div><div class="kpi-value" style="color:${d.color};font-size:18px">${d.v}</div></div>`,
		)
		.join("")

	// Busy links: ports with TX or RX > 50% of their link capacity
	const busyEl = document.getElementById("networkBusyLinks")
	if (busyEl) {
		const portMap = (saveData && saveData.port_map) || {}
		const busy = []
		for (const pidKey of Object.keys(portMap)) {
			const info = portMap[pidKey]
			const cap = info.link_capacity_gbps
			if (!cap) continue
			const txM = metrics[`port:${pidKey}:gbps_tx`],
				rxM = metrics[`port:${pidKey}:gbps_rx`]
			const tx = txM ? decodeLatest(txM).v : null,
				rx = rxM ? decodeLatest(rxM).v : null
			const util = Math.max(tx || 0, rx || 0) / cap
			if (util > 0.5) busy.push({ pid: pidKey, info, util, tx, rx, cap })
		}
		busy.sort((a, b) => b.util - a.util)
		if (!busy.length) {
			busyEl.innerHTML = `<div class="dim" style="padding:10px 0">${t("network.busy_links_none")}</div>`
		} else {
			busyEl.innerHTML = busy
				.slice(0, 15)
				.map(
					b => `
        <div style="display:flex;align-items:center;gap:10px;padding:6px 0;border-bottom:1px dashed var(--line)">
          <span style="flex:1;font-size:12px">${b.info.owner_name} <span class="dim">· ${b.info.rack_name} · ${t("ports.col_port")} ${b.pid}</span></span>
          <div class="prospect-fit-bar" style="width:120px"><div style="width:${Math.min(100, b.util * 100).toFixed(0)}%;background:${b.util > 0.9 ? "var(--red)" : "var(--amber)"}"></div></div>
          <span class="mono-cell" style="width:50px;text-align:right">${(b.util * 100).toFixed(0)}%</span>
        </div>`,
				)
				.join("")
		}
	}

	// Top traffic — hosts
	const hostsEl = document.getElementById("networkTopHosts")
	if (hostsEl) {
		const hostNames = _networkHostNameMap(saveData)
		const hostRows = Object.keys(metrics)
			.filter(k => k.startsWith("host:") && k.endsWith(":egress_gbps"))
			.map(k => {
				const id = k.split(":")[1]
				const egM = metrics[k],
					inM = metrics[`host:${id}:ingress_gbps`]
				return {
					id,
					name: hostNames[id] || "Host #" + id,
					egress: decodeLatest(egM).v || 0,
					ingress: inM ? decodeLatest(inM).v || 0 : 0,
				}
			})
			.sort((a, b) => b.egress - a.egress)
			.slice(0, 8)
		const maxEg = Math.max(0.001, ...hostRows.map(r => r.egress))
		hostsEl.innerHTML = hostRows.length
			? hostRows
					.map(
						r => `
      <div style="padding:6px 0;border-bottom:1px dashed var(--line)">
        <div style="display:flex;justify-content:space-between;font-size:12px;font-weight:600"><span>${_escOps(r.name)}</span><span>${fmt(r.egress, "Gbps")}</span></div>
        <div class="prospect-fit-bar" style="margin-top:3px"><div style="width:${((r.egress / maxEg) * 100).toFixed(0)}%"></div></div>
        <div class="dim" style="font-size:10px;margin-top:2px">in ${fmt(r.ingress, "Gbps")}</div>
      </div>`,
					)
					.join("")
			: `<div class="dim">${t("network.no_live_data")}</div>`
	}

	// Top traffic — customers
	const custEl = document.getElementById("networkTopCustomers")
	if (custEl) {
		const custRows = Object.keys(metrics)
			.filter(k => k.startsWith("customer:") && k.endsWith(":egress_gbps"))
			.map(k => {
				const id = k.split(":")[1]
				const egM = metrics[k]
				const saved = ((saveData && saveData.customers) || []).find(
					c => String(c.id) === id,
				)
				return {
					id,
					name: saved ? saved.name : t("customers.id_prefix") + id,
					egress: decodeLatest(egM).v || 0,
				}
			})
			.sort((a, b) => b.egress - a.egress)
			.slice(0, 8)
		const maxEgC = Math.max(0.001, ...custRows.map(r => r.egress))
		custEl.innerHTML = custRows.length
			? custRows
					.map(
						r => `
      <div style="padding:6px 0;border-bottom:1px dashed var(--line)">
        <div style="display:flex;justify-content:space-between;font-size:12px;font-weight:600"><span>${_escOps(r.name)}</span><span>${fmt(r.egress, "Gbps")}</span></div>
        <div class="prospect-fit-bar" style="margin-top:3px"><div style="width:${((r.egress / maxEgC) * 100).toFixed(0)}%"></div></div>
      </div>`,
					)
					.join("")
			: `<div class="dim">${t("network.no_live_data")}</div>`
	}
}

// ===== Racks & Ports: "Rebalance all customers" =====
// No dedicated bulk command in the game -- simply calls RebalanceCustomerSpread for
// each customer one after another (a real command, the same one as the individual
// "Rebalance" button in the diagnose modal). Sequential instead of parallel, so
// mod_commands.gd (1 poll/second) doesn't get flooded with a queue.
let _rebalanceAllRunning = false
async function _rebalanceAllCustomers() {
	if (_rebalanceAllRunning) return
	const customers = (saveData && saveData.customers) || []
	if (!customers.length) {
		showToast(
			"warn",
			t("ports.rebalance_toast_title"),
			t("ports.rebalance_no_data"),
		)
		return
	}
	_rebalanceAllRunning = true
	const btn = document.getElementById("rebalanceAllBtn")
	if (btn) {
		btn.disabled = true
		btn.textContent = `⇄ ${t("ports.rebalance_running", { done: 0, total: customers.length })}`
	}
	let done = 0
	for (const c of customers) {
		await new Promise(resolve => {
			// sendGameCommand does NOT call onDone if it runs into its own timeout
			// (~10s without a response) -- a safety net is needed, otherwise the whole
			// loop would get stuck on a single unanswered customer.
			let settled = false
			const finish = () => {
				if (!settled) {
					settled = true
					resolve()
				}
			}
			sendGameCommand(
				"RebalanceCustomerSpread",
				{ customer_id: c.id },
				{
					label: t("ports.rebalance_customer_label", { name: c.name }),
					onDone: finish,
				},
			)
			setTimeout(finish, 11000)
		})
		done++
		if (btn)
			btn.textContent = `⇄ ${t("ports.rebalance_running", { done, total: customers.length })}`
	}
	if (btn) {
		btn.disabled = false
		btn.textContent = `⇄ ${t("ports.rebalance_all")}`
	}
	_rebalanceAllRunning = false
	showToast(
		"info",
		t("ports.rebalance_toast_title"),
		t("ports.rebalance_done", { n: customers.length }),
	)
}
document
	.getElementById("rebalanceAllBtn")
	.addEventListener("click", _rebalanceAllCustomers)

// ===== Ops tab (ops console replica) =====
// All values come from telemetry.json's "ops" field, which ipc_client.gd builds
// from a single IpcClient.snapshot() call per second (see _build_ops_snapshot()
// in the mod) -- live data from the running simulation, NOT from the save file.
function _escOps(s) {
	const d = document.createElement("span")
	d.textContent = String(s ?? "")
	return d.innerHTML
}

// ===== Generic sorting for all ops tables =====
// One sort state per table name (instead of a dedicated variable per table like
// usual elsewhere in the dashboard) -- with ~10 tables in one tab that would otherwise be a lot of duplication.
const _opsSort = {} // tableName -> {col, asc}
function _opsSortRows(tableName, rows, defaultCol) {
	const state = _opsSort[tableName] || { col: defaultCol, asc: true }
	_opsSort[tableName] = state
	const col = state.col,
		asc = state.asc
	return rows.slice().sort((a, b) => {
		let av = a[col],
			bv = b[col]
		if (typeof av === "string" || typeof bv === "string") {
			av = String(av ?? "").toLowerCase()
			bv = String(bv ?? "").toLowerCase()
			return asc ? av.localeCompare(bv) : bv.localeCompare(av)
		}
		av = av ?? 0
		bv = bv ?? 0
		return asc ? av - bv : bv - av
	})
}
function _opsTh(tableName, col, label) {
	const state = _opsSort[tableName]
	const active = state && state.col === col
	const arrow = active ? (state.asc ? " ▲" : " ▼") : ""
	return `<th class="sortable" data-ops-table="${tableName}" data-ops-col="${col}">${label}${arrow}</th>`
}
document.getElementById("betriebContent").addEventListener("click", e => {
	const th = e.target.closest("th[data-ops-table]")
	if (!th) return
	const tableName = th.dataset.opsTable,
		col = th.dataset.opsCol
	const state = _opsSort[tableName] || { col, asc: true }
	if (state.col === col) state.asc = !state.asc
	else {
		state.col = col
		state.asc = true
	}
	_opsSort[tableName] = state
	renderBetriebTab()
})

let _betriebSub = "map"
document.getElementById("betriebSubNav").addEventListener("click", e => {
	const btn = e.target.closest("button[data-sub]")
	if (!btn) return
	_betriebSub = btn.dataset.sub
	document
		.querySelectorAll("#betriebSubNav button")
		.forEach(b => b.classList.toggle("active", b === btn))
	renderBetriebTab()
})

function renderBetriebTab() {
	const el = document.getElementById("betriebContent")
	if (!el) return
	const ops = _opsData || {}
	switch (_betriebSub) {
		case "map":
			return _renderOpsMap(el, ops.map || {})
		case "network":
			return _renderOpsNetwork(el, ops.network || {})
		case "connectivity":
			return _renderOpsConnectivity(el, ops.connectivity || {})
		case "services":
			return _renderOpsServices(el, ops.services || {})
		case "capacity":
			return _renderOpsCapacity(el, ops.capacity || {})
		case "isolation":
			return _renderOpsIsolation(el, ops.isolation || {})
		case "power":
			return _renderOpsPower(el, ops.power || {})
		case "reliability":
			return _renderOpsReliability(el, ops.reliability || {})
		case "incidents":
			return _renderOpsIncidents(el)
		case "security":
			return _renderOpsSecurity(el, ops.security || {})
		default:
			el.innerHTML = ""
	}
}

function _opsKpiGrid(tiles) {
	return (
		`<div class="kpi-grid">` +
		tiles
			.map(
				([label, val, color]) =>
					`<div class="kpi"><div class="kpi-label">${label}</div><div class="kpi-value"${color ? ` style="color:${color}"` : ""}>${val}</div></div>`,
			)
			.join("") +
		`</div>`
	)
}
function _opsEmpty(msg) {
	return `<div class="panel"><p class="hint">${msg}</p></div>`
}

function _renderOpsMap(el, m) {
	if (!m || m.node_count === undefined) {
		el.innerHTML = _opsEmpty(
			"No live data (game not connected or snapshot not yet received).",
		)
		return
	}
	el.innerHTML = `<div class="panel">
    <h3>MAP</h3>
    ${_opsKpiGrid([
			[
				"Status",
				m.live ? "Live" : "Idle",
				m.live ? "var(--green)" : "var(--dim)",
			],
			["Devices in graph", m.node_count],
		])}
    <p class="hint" style="margin-top:12px">The full interactive topology graph (racks, cables, devices) is already available in the "Cabling" tab — this is just the live status from the running simulation.</p>
  </div>`
}

function _renderOpsNetwork(el, n) {
	if (!n || n.switch_count === undefined) {
		el.innerHTML = _opsEmpty("No live data.")
		return
	}
	const busySorted = _opsSortRows("opsBusyLinks", n.busy_links || [], "pct")
	const busyRows = busySorted
		.map(
			l => `
    <tr><td>${_escOps(l.name)}</td><td class="dim">${l.kind}</td>
      <td class="mono-cell">${fmt(l.load_gbps, "Gbps")} / ${fmt(l.capacity_gbps, "Gbps")}</td>
      <td class="mono-cell ${l.pct > 80 ? "badge-warn" : ""}">${l.pct.toFixed(0)}%</td>
      <td>${l.saturated ? '<span class="badge-err">Saturated</span>' : '<span class="badge-ok">OK</span>'}</td></tr>`,
		)
		.join("")
	const trafficSorted = _opsSortRows(
		"opsTopTraffic",
		n.top_traffic || [],
		"egress_gbps",
	)
	const trafficRows = trafficSorted
		.map(
			t => `
    <tr><td>${_escOps(t.name)}</td><td class="dim">${t.kind}</td>
      <td class="mono-cell">${fmt(t.egress_gbps, "Gbps")}</td><td class="mono-cell">${fmt(t.ingress_gbps, "Gbps")}</td></tr>`,
		)
		.join("")
	el.innerHTML = `
    <div class="panel">
      <h3>NETWORK</h3>
      ${_opsKpiGrid([
				["Egress (live)", fmt(n.egress_gbps, "Gbps")],
				["Ingress (live)", fmt(n.ingress_gbps, "Gbps")],
				[
					"Uplink usage",
					fmt(n.uplink_egress_gbps, "Gbps") +
						" / " +
						fmt(n.uplink_capacity_gbps, "Gbps"),
				],
				["Switches", n.switch_count],
				[
					"Failed cables",
					n.failed_cables,
					n.failed_cables > 0 ? "var(--red)" : null,
				],
			])}
    </div>
    <div class="panel"><h3>HEAVILY LOADED LINKS</h3>
      <table><tr>${_opsTh("opsBusyLinks", "name", "Device")}${_opsTh("opsBusyLinks", "kind", "Type")}${_opsTh("opsBusyLinks", "load_gbps", "Load")}${_opsTh("opsBusyLinks", "pct", "%")}${_opsTh("opsBusyLinks", "saturated", "Status")}</tr>${busyRows || '<tr><td colspan="5" class="dim">No data.</td></tr>'}</table>
    </div>
    <div class="panel"><h3>TOP TRAFFIC</h3>
      <table><tr>${_opsTh("opsTopTraffic", "name", "Name")}${_opsTh("opsTopTraffic", "kind", "Type")}${_opsTh("opsTopTraffic", "egress_gbps", "Egress")}${_opsTh("opsTopTraffic", "ingress_gbps", "Ingress")}</tr>${trafficRows || '<tr><td colspan="4" class="dim">No data.</td></tr>'}</table>
    </div>`
}

function _renderOpsConnectivity(el, c) {
	if (!c || c.status === undefined) {
		el.innerHTML = _opsEmpty("No live data.")
		return
	}
	const statusColor =
		c.status === "Online"
			? "var(--green)"
			: c.status === "Degraded"
				? "var(--amber)"
				: "var(--red)"
	const sorted = _opsSortRows("opsConnLines", c.lines || [], "used_gbps")
	const rows = sorted
		.map(
			l => `
    <tr><td>${_escOps(l.name)}</td><td class="dim">${_escOps(l.edd)}</td>
      <td class="mono-cell">${fmt(l.used_gbps, "Gbps")} / ${fmt(l.capacity_gbps, "Gbps")}</td>
      <td>${l.status === "OK" ? '<span class="badge-ok">OK</span>' : l.status === "Saturated" ? '<span class="badge-warn">Saturated</span>' : '<span class="badge-err">Down</span>'}</td></tr>`,
		)
		.join("")
	el.innerHTML = `
    <div class="panel">
      <h3>CONNECTIVITY (WAN)</h3>
      ${_opsKpiGrid([
				["Status", c.status, statusColor],
				["WAN capacity", fmt(c.wan_capacity_gbps, "Gbps")],
				["Used", fmt(c.wan_used_gbps, "Gbps")],
				["Monthly cost", "$" + c.monthly_cost.toFixed(0)],
			])}
    </div>
    <div class="panel"><h3>LINES</h3>
      <table><tr>${_opsTh("opsConnLines", "name", "Line")}${_opsTh("opsConnLines", "edd", "EDD")}${_opsTh("opsConnLines", "used_gbps", "Usage / capacity")}${_opsTh("opsConnLines", "status", "Status")}</tr>${rows || '<tr><td colspan="4" class="dim">No lines.</td></tr>'}</table>
    </div>`
}

const _OPS_SERVICE_LABELS = {
	vm: "VMs (Compute)",
	obj: "Object Storage",
	db: "Managed Database",
	lb: "Load Balancer",
	cdn: "CDN Edge",
	fn: "Functions (FaaS)",
	k8s: "Managed Kubernetes",
}
let _opsServiceSub = "vm"
function _renderOpsServices(el, services) {
	const tabs = Object.keys(_OPS_SERVICE_LABELS)
		.map(tag => {
			const s = services[tag]
			const n = s ? s.tenants : 0
			return `<button class="infra-view-btn ops-svc-btn${tag === _opsServiceSub ? " active" : ""}" data-svc="${tag}">${_OPS_SERVICE_LABELS[tag]}${n ? ` (${n})` : ""}</button>`
		})
		.join("")
	const s = services[_opsServiceSub]
	let body
	if (!s) {
		body = _opsEmpty("No live data for this service.")
	} else {
		const statusColor = s.overloaded
			? "var(--red)"
			: s.degraded
				? "var(--amber)"
				: "var(--green)"
		const statusLabel = s.overloaded
			? "Overloaded"
			: s.degraded
				? "Degraded"
				: "Healthy"
		const hostSorted = _opsSortRows(
			"opsSvcHosts:" + _opsServiceSub,
			s.hosts || [],
			"cpu_pct",
		)
		const hostRows = hostSorted
			.map(
				h => `
      <tr><td>${_escOps(h.name)}</td><td class="dim">${_escOps(h.sku)}</td>
        <td class="mono-cell ${h.cpu_pct > 90 ? "badge-warn" : ""}">${h.cpu_pct.toFixed(0)}%</td>
        <td class="mono-cell">${fmt(h.egress_gbps, "Gbps")}</td></tr>`,
			)
			.join("")
		const custSorted = _opsSortRows(
			"opsSvcCust:" + _opsServiceSub,
			s.customers || [],
			"revenue_hr",
		)
		const custRows = custSorted
			.map(
				c => `
      <tr><td>${_escOps(c.name)}</td><td><span class="tier-badge ${tierClass(c.tier)}">${c.tier || "–"}</span></td>
        <td class="mono-cell">$${c.revenue_hr.toFixed(2)}/h</td></tr>`,
			)
			.join("")
		const hTbl = "opsSvcHosts:" + _opsServiceSub,
			cTbl = "opsSvcCust:" + _opsServiceSub
		body = `
      <div class="panel">
        <h3>${_OPS_SERVICE_LABELS[_opsServiceSub]}</h3>
        ${_opsKpiGrid([
					["Tenants", s.tenants],
					["Hosts", s.host_count],
					["Control Plane", statusLabel, statusColor],
				])}
      </div>
      <div class="two-col">
        <div class="panel"><h3>ALLOCATED HOSTS</h3>
          <table><tr>${_opsTh(hTbl, "name", "Host")}${_opsTh(hTbl, "sku", "SKU")}${_opsTh(hTbl, "cpu_pct", "CPU")}${_opsTh(hTbl, "egress_gbps", "Egress")}</tr>${hostRows || '<tr><td colspan="4" class="dim">No hosts.</td></tr>'}</table>
        </div>
        <div class="panel"><h3>CUSTOMERS USING THIS SERVICE</h3>
          <table><tr>${_opsTh(cTbl, "name", "Customer")}${_opsTh(cTbl, "tier", "Tier")}${_opsTh(cTbl, "revenue_hr", "Revenue/h")}</tr>${custRows || '<tr><td colspan="3" class="dim">No customers.</td></tr>'}</table>
        </div>
      </div>`
	}
	el.innerHTML =
		`<div class="panel" style="margin-bottom:12px"><div style="display:flex;gap:6px;flex-wrap:wrap">${tabs}</div></div>` +
		body
	el.querySelectorAll(".ops-svc-btn").forEach(b =>
		b.addEventListener("click", () => {
			_opsServiceSub = b.dataset.svc
			renderBetriebTab()
		}),
	)
}

function _renderOpsCapacity(el, c) {
	if (!c || c.total_rack_u === undefined) {
		el.innerHTML = _opsEmpty("No live data.")
		return
	}
	el.innerHTML = `<div class="panel">
    <h3>CAPACITY</h3>
    ${_opsKpiGrid([
			["Rack-U free", c.free_rack_u + " / " + c.total_rack_u],
			["Power free", fmt(c.free_power_w, "W")],
			["Uplink free", fmt(c.free_uplink_gbps, "Gbps")],
			["Free public IPs", c.free_public_ips],
			["vCPU free", c.free_vcpu.toFixed(0) + " / " + c.total_vcpu.toFixed(0)],
			[
				"RAM free",
				c.free_mem_gb.toFixed(0) + " / " + c.total_mem_gb.toFixed(0) + " GB",
			],
			[
				"SSD free",
				c.free_ssd_gb.toFixed(0) + " / " + c.total_ssd_gb.toFixed(0) + " GB",
			],
			[
				"Unplaceable VMs",
				c.unplaceable_vm_count,
				c.unplaceable_vm_count > 0 ? "var(--red)" : null,
			],
		])}
  </div>`
}

function _renderOpsIsolation(el, iso) {
	const pools = ((iso && iso.pools) || []).map(p => ({
		...p,
		serves_str: (p.serves || []).join(", "),
	}))
	const sorted = _opsSortRows("opsPools", pools, "hosts")
	const rows = sorted
		.map(
			p => `
    <tr><td>${_escOps(p.name)}</td><td class="mono-cell">${p.hosts}</td>
      <td class="mono-cell ${p.cpu_pct > 90 ? "badge-warn" : ""}">${p.cpu_pct.toFixed(0)}%</td>
      <td class="dim">${_escOps(p.serves_str) || "–"}</td></tr>`,
		)
		.join("")
	el.innerHTML = `<div class="panel"><h3>ISOLATION (HOST POOLS)</h3>
    <table><tr>${_opsTh("opsPools", "name", "Pool")}${_opsTh("opsPools", "hosts", "Hosts")}${_opsTh("opsPools", "cpu_pct", "CPU")}${_opsTh("opsPools", "serves_str", "Serves")}</tr>${rows || '<tr><td colspan="4" class="dim">No pools found (or all hosts in the default pool).</td></tr>'}</table>
  </div>`
}

function _renderOpsPower(el, p) {
	if (!p || p.budget_w === undefined) {
		el.innerHTML = _opsEmpty("No live data.")
		return
	}
	const sorted = _opsSortRows("opsRacks", p.racks || [], "pct")
	const rows = sorted
		.map(
			r => `
    <tr><td>${_escOps(r.name)}</td><td class="mono-cell">${fmt(r.draw_w, "W")} / ${fmt(r.budget_w, "W")}</td>
      <td class="mono-cell ${r.pct > 90 ? "badge-warn" : ""}">${r.pct.toFixed(0)}%</td></tr>`,
		)
		.join("")
	el.innerHTML = `
    <div class="panel">
      <h3>POWER</h3>
      ${_opsKpiGrid([
				["Draw / Budget", fmt(p.draw_w, "W") + " / " + fmt(p.budget_w, "W")],
				[
					"Cooling / Heat",
					fmt(p.cooling_capacity_w, "W") + " / " + fmt(p.heat_load_w, "W"),
				],
				["Hosts powered", p.powered_hosts + " / " + p.total_hosts],
			])}
    </div>
    <div class="panel"><h3>RACKS</h3>
      <table><tr>${_opsTh("opsRacks", "name", "Rack")}${_opsTh("opsRacks", "draw_w", "Draw / Budget")}${_opsTh("opsRacks", "pct", "%")}</tr>${rows || '<tr><td colspan="3" class="dim">No racks.</td></tr>'}</table>
    </div>`
}

function _renderOpsReliability(el, r) {
	if (!r) {
		el.innerHTML = _opsEmpty("No live data.")
		return
	}
	const planes = (r.service_planes || []).map(sp => ({
		...sp,
		status_rank: sp.overloaded ? 2 : sp.degraded ? 1 : 0,
	}))
	const planesSorted = _opsSortRows("opsPlanes", planes, "status_rank")
	const planeRows = planesSorted
		.map(
			sp => `
    <tr><td>${_escOps(sp.label)}</td><td>${sp.overloaded ? '<span class="badge-err">Overloaded</span>' : sp.degraded ? '<span class="badge-warn">Degraded</span>' : '<span class="badge-ok">Healthy</span>'}</td></tr>`,
		)
		.join("")
	el.innerHTML = `
    <div class="panel">
      <h3>RELIABILITY</h3>
      ${_opsKpiGrid([
				[
					"Availability (avg)",
					r.availability_pct_avg != null
						? r.availability_pct_avg.toFixed(2) + " %"
						: "–",
				],
				[
					"Open incidents",
					r.open_incidents,
					r.open_incidents > 0 ? "var(--red)" : "var(--green)",
				],
				["MTTR", r.mttr_min != null ? r.mttr_min.toFixed(0) + " min" : "–"],
			])}
    </div>
    <div class="panel"><h3>RESILIENCE POLICY</h3>
      <div class="pp-row"><span class="dim">VM Anti-Affinity</span><span>${r.anti_affinity ? "On" : "Off"}</span></div>
      <div class="pp-row"><span class="dim">Reserved Headroom</span><span>${r.reserved_headroom_pct}%</span></div>
      <div class="pp-row"><span class="dim">Object Replication</span><span>${r.replication_factor}× (${r.durability || "–"})</span></div>
      <div class="pp-row"><span class="dim">DB Auto-Failover</span><span>${r.auto_failover ? "On" : "Off"}</span></div>
      <div class="pp-row"><span class="dim">Staff Auto-Evacuate</span><span>${r.staff_auto_evacuate ? "On" : "Off"}</span></div>
      <div class="pp-row"><span class="dim">Unplaceable VMs</span><span>${r.unplaceable_vm_count}</span></div>
    </div>
    <div class="panel"><h3>SERVICE PLANES</h3>
      <table><tr>${_opsTh("opsPlanes", "label", "Service")}${_opsTh("opsPlanes", "status_rank", "Status")}</tr>${planeRows || '<tr><td colspan="2" class="dim">No data.</td></tr>'}</table>
    </div>`
}

function _renderOpsIncidents(el) {
	const incidents = (saveData && saveData.incidents_list) || []
	const open = incidents.filter(i => i.status === "OPEN").length
	const resolved = incidents.filter(i => i.status === "RESOLVED").length
	el.innerHTML = `<div class="panel">
    <h3>INCIDENTS</h3>
    ${_opsKpiGrid([
			["Open", open, open > 0 ? "var(--red)" : "var(--green)"],
			["Recently resolved", resolved],
		])}
    <p class="hint" style="margin-top:12px">The full incidents table with diagnose/repair actions is already available in the "Incidents" tab — this is just the quick overview.</p>
  </div>`
}

function _renderOpsSecurity(el, s) {
	if (!s || s.active === undefined) {
		el.innerHTML = _opsEmpty("No live data.")
		return
	}
	const sorted = _opsSortRows("opsAttackClasses", s.per_class || [], "incoming")
	const rows = sorted
		.map(
			pc => `
    <tr><td>${_escOps(pc.class)}</td><td class="mono-cell">${pc.incoming.toFixed(1)} ${pc.unit}</td>
      <td class="mono-cell">${pc.mitigated.toFixed(1)} ${pc.unit}</td></tr>`,
		)
		.join("")
	el.innerHTML = `
    <div class="panel">
      <h3>SECURITY</h3>
      ${_opsKpiGrid([
				[
					"Active attack",
					s.active ? "YES" : "No",
					s.active ? "var(--red)" : "var(--green)",
				],
				["SIEM active", s.siem_active ? "On" : "Off"],
				[
					"SIEM storage",
					s.storage_used_tb.toFixed(1) +
						" / " +
						s.storage_capacity_tb.toFixed(1) +
						" TB",
				],
			])}
      ${s.summary ? `<p class="hint" style="margin-top:8px">${_escOps(s.summary)}</p>` : ""}
    </div>
    <div class="panel"><h3>ATTACK CLASSES</h3>
      <table><tr>${_opsTh("opsAttackClasses", "class", "Class")}${_opsTh("opsAttackClasses", "incoming", "Incoming")}${_opsTh("opsAttackClasses", "mitigated", "Mitigated")}</tr>${rows || '<tr><td colspan="3" class="dim">No active attack.</td></tr>'}</table>
    </div>`
}

// ===== "More Metrics" tab: fields from the game API that were previously
// (save file evaluation) not available at all -- staff, quests, work orders, events,
// cost/revenue breakdown, loop statistics. =====
let _extraSub = "finance"
document.getElementById("extraSubNav").addEventListener("click", e => {
	const btn = e.target.closest("button[data-sub]")
	if (!btn) return
	_extraSub = btn.dataset.sub
	document
		.querySelectorAll("#extraSubNav button")
		.forEach(b => b.classList.toggle("active", b === btn))
	renderExtraTab()
})

function _extraEmpty(msg) {
	return `<div class="panel"><p class="hint">${msg}</p></div>`
}

function _fmtDollarsFull(v) {
	if (v === null || v === undefined) return "–"
	return (
		"$" +
		Number(v).toLocaleString(currentLocale(), { maximumFractionDigits: 0 })
	)
}

function _renderExtraFinance(el, dx) {
	if (!dx || !dx.cost_breakdown) {
		el.innerHTML = _extraEmpty("No data (game not connected).")
		return
	}
	const rev = dx.revenue_breakdown || {},
		cost = dx.cost_breakdown || {},
		fin = dx.financing_breakdown || {}
	const custSum = dx.customers_summary || {}
	const rows = obj =>
		Object.entries(obj)
			.filter(([k, v]) => typeof v === "number" && v !== 0)
			.sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
			.map(
				([k, v]) =>
					`<tr><td class="dim">${k.replace(/_dollars$/, "").replace(/_/g, " ")}</td><td class="mono-cell ${v < 0 ? "up" : ""}">${_fmtDollarsFull(v)}</td></tr>`,
			)
			.join("")
	el.innerHTML = `
    <div class="panel">${_opsKpiGrid([
			["Active customers", custSum.active ?? "–"],
			["Prospects", custSum.prospects ?? "–"],
			[
				"At risk",
				custSum.at_risk ?? 0,
				(custSum.at_risk || 0) > 0 ? "var(--red)" : null,
			],
			[
				"MRR",
				custSum.mrr_total_cents != null
					? _fmtDollarsFull(custSum.mrr_total_cents / 100)
					: "–",
				"var(--green)",
			],
		])}</div>
    <div class="two-col">
      <div class="panel"><h3>REVENUE BY SERVICE</h3><table>${rows(rev) || '<tr><td class="dim">No data.</td></tr>'}</table></div>
      <div class="panel"><h3>COSTS BY TYPE</h3><table>${rows(cost) || '<tr><td class="dim">No data.</td></tr>'}</table></div>
    </div>
    <div class="panel"><h3>FINANCING</h3><table>${rows(fin) || '<tr><td class="dim">No external financing.</td></tr>'}</table></div>`
}

function _renderExtraQuests(el, quests) {
	if (!quests || !quests.length) {
		el.innerHTML = _extraEmpty("No quests loaded.")
		return
	}
	const stateColor = s =>
		s === "Done"
			? "var(--green)"
			: s === "Active"
				? "var(--accent)"
				: "var(--dim)"
	el.innerHTML = `<div class="panel"><h3>QUESTS (${quests.length})</h3><table>
    <tr><th>Title</th><th>Status</th><th>Reward</th><th>Description</th></tr>
    ${quests
			.map(
				q => `<tr>
      <td>${_escOps(q.title)}</td>
      <td style="color:${stateColor(q.state)}">${_escOps(q.state)}</td>
      <td class="dim">${_escOps(q.reward_label || "–")}</td>
      <td class="dim" style="font-size:11px">${_escOps(q.blurb || "")}</td>
    </tr>`,
			)
			.join("")}
  </table></div>`
}

function _renderExtraStaff(el, staff) {
	if (!staff || !staff.length) {
		el.innerHTML = _extraEmpty(
			"No staff hired (or feature not unlocked yet).",
		)
		return
	}
	el.innerHTML = `<div class="panel"><h3>STAFF (${staff.length})</h3><table>
    <tr><th>Name</th><th>Role</th><th>Status</th></tr>
    ${staff.map(s => `<tr><td>${_escOps(s.name || "?")}</td><td class="dim">${_escOps(s.role || "")}</td><td>${_escOps(s.status || "")}</td></tr>`).join("")}
  </table></div>`
}

function _renderExtraWorkOrders(el, wos) {
	if (!wos || !wos.length) {
		el.innerHTML = _extraEmpty("No open work orders.")
		return
	}
	el.innerHTML = `<div class="panel"><h3>WORK ORDERS (${wos.length})</h3><table>
    <tr><th>Type</th><th>Target</th><th>Status</th><th>Progress</th></tr>
    ${wos
			.map(
				w => `<tr><td>${_escOps(w.kind || w.type || "?")}</td><td class="dim">${_escOps(w.target || "")}</td>
      <td>${_escOps(w.state || w.status || "")}</td><td class="mono-cell">${w.progress_pct != null ? w.progress_pct.toFixed(0) + "%" : "–"}</td></tr>`,
			)
			.join("")}
  </table></div>`
}

const _EVENT_SEV_COLOR = {
	Error: "var(--red)",
	Warning: "var(--amber)",
	Info: "var(--dim)",
}
function _renderExtraEvents(el, events) {
	if (!events || !events.length) {
		el.innerHTML = _extraEmpty("No events received.")
		return
	}
	const sorted = events.slice().sort((a, b) => (b.at_ns || 0) - (a.at_ns || 0))
	el.innerHTML = `<div class="panel"><h3>RECENT EVENTS (${sorted.length})</h3><table>
    <tr><th>Time</th><th>Type</th><th>Message</th></tr>
    ${sorted
			.slice(0, 200)
			.map(e => {
				const t = e.at_ns
					? new Date(e.at_ns / 1e6).toLocaleTimeString(currentLocale())
					: "–"
				const col = _EVENT_SEV_COLOR[e.severity] || "var(--text)"
				return `<tr><td class="dim mono-cell">${t}</td><td style="color:${col}">${_escOps(e.kind || "")}</td><td>${_escOps(e.message || "")}</td></tr>`
			})
			.join("")}
  </table></div>`
}

function _renderExtraLoop(el, dx) {
	const ls = (dx && dx.loop_stats) || null
	if (!ls) {
		el.innerHTML = _extraEmpty("No data.")
		return
	}
	el.innerHTML = `<div class="panel">${_opsKpiGrid([
		["Active customers", ls.active_customers ?? "–"],
		[
			"Customers churned",
			ls.customers_churned ?? 0,
			(ls.customers_churned || 0) > 0 ? "var(--amber)" : null,
		],
		["Prospects arrived", ls.prospects_arrived ?? 0],
		["Prospects accepted", ls.prospects_accepted ?? 0, "var(--green)"],
		["Prospects rejected", ls.prospects_rejected ?? 0],
		[
			"Prospects expired",
			ls.prospects_expired ?? 0,
			(ls.prospects_expired || 0) > 0 ? "var(--red)" : null,
		],
		[
			"SLA breaches",
			ls.sla_breaches ?? 0,
			(ls.sla_breaches || 0) > 0 ? "var(--red)" : null,
		],
		[
			"Avg satisfaction",
			ls.avg_satisfaction != null
				? (ls.avg_satisfaction * 100).toFixed(1) + "%"
				: "–",
		],
		[
			"Host failures",
			ls.host_failures ?? 0,
			(ls.host_failures || 0) > 0 ? "var(--red)" : null,
		],
		["Reputation milestones ↑", ls.rep_milestones_up ?? 0, "var(--green)"],
		[
			"Reputation milestones ↓",
			ls.rep_milestones_down ?? 0,
			(ls.rep_milestones_down || 0) > 0 ? "var(--red)" : null,
		],
		["Customer praises", ls.customer_praises ?? 0, "var(--green)"],
	])}</div>`
}

function renderExtraTab() {
	const el = document.getElementById("extraContent")
	if (!el || !saveData) {
		if (el) el.innerHTML = _extraEmpty("Waiting for connection...")
		return
	}
	const dx = saveData.diagnostics_extra || {}
	switch (_extraSub) {
		case "finance":
			return _renderExtraFinance(el, dx)
		case "quests":
			return _renderExtraQuests(el, saveData.quests || [])
		case "staff":
			return _renderExtraStaff(el, saveData.staff || [])
		case "workorders":
			return _renderExtraWorkOrders(el, saveData.work_orders || [])
		case "events":
			return _renderExtraEvents(el, saveData.events || [])
		case "loop":
			return _renderExtraLoop(el, dx)
		default:
			el.innerHTML = ""
	}
}

// ===== History tab: one chart panel per metric + event markers =====
// Unlike the sparklines (client-side, ~5 minutes, from /telemetry.json) -- this
// data comes from server.py's SQLite history (/history.json), so it survives browser
// reloads AND server restarts. Curated list, MUST match HISTORY_METRIC_KEYS in
// server.py (selection options for the panel dropdowns).
const HISTORY_METRICS = [
	{ key: "fleet:cash_dollars", labelKey: "verlauf.metric_cash", unit: "$" },
	{
		key: "fleet:reputation_pct",
		labelKey: "verlauf.metric_reputation",
		unit: "%",
	},
	{
		key: "fleet:customer_count",
		labelKey: "verlauf.metric_customers",
		unit: "",
	},
	{ key: "fleet:total_rps", labelKey: "verlauf.metric_rps", unit: "RPS" },
	{ key: "fleet:power_draw_w", labelKey: "verlauf.metric_power", unit: "W" },
	{
		key: "fleet:utilization_pct",
		labelKey: "verlauf.metric_utilization",
		unit: "%",
	},
	{
		key: "fleet:uplink_capacity_gbps",
		labelKey: "verlauf.metric_uplink",
		unit: "Gbps",
	},
	{ key: "fleet:heat_load_w", labelKey: "verlauf.metric_heat", unit: "W" },
	{
		key: "fleet:active_ddos_gbps",
		labelKey: "verlauf.metric_ddos",
		unit: "Gbps",
	},
]
const HISTORY_RANGES = ["1h", "24h", "7d", "30d"]
let _verlaufRange = "24h"
let _verlaufPanels = null // [{id, metric, el, select, svg, axisEl, emptyEl, chartState}] -- null = not yet loaded from the server
let _verlaufTimer = null
let _verlaufRangeBound = false

function _metricDefOf(key) {
	return HISTORY_METRICS.find(m => m.key === key) || HISTORY_METRICS[0]
}
function _verlaufMetricOptions(selected) {
	return HISTORY_METRICS.map(
		m =>
			`<option value="${m.key}"${m.key === selected ? " selected" : ""}>${_escOps(t(m.labelKey))}</option>`,
	).join("")
}

function _populateVerlaufRangeBtns() {
	const rangeEl = document.getElementById("verlaufRangeBtns")
	if (!rangeEl) return
	rangeEl.innerHTML = HISTORY_RANGES.map(
		r =>
			`<button class="pp-tab-btn${r === _verlaufRange ? " active" : ""}" data-range="${r}">${t("verlauf.range_" + r)}</button>`,
	).join("")
}
function _initVerlaufRangeBtns() {
	_populateVerlaufRangeBtns()
	if (_verlaufRangeBound) return
	_verlaufRangeBound = true
	const rangeEl = document.getElementById("verlaufRangeBtns")
	if (rangeEl)
		rangeEl.addEventListener("click", e => {
			const btn = e.target.closest("button[data-range]")
			if (!btn) return
			_verlaufRange = btn.dataset.range
			rangeEl
				.querySelectorAll("button")
				.forEach(b => b.classList.toggle("active", b === btn))
			fetchAllVerlaufPanels()
		})
}
onLangChange(() => {
	_populateVerlaufRangeBtns()
	if (_verlaufPanels)
		_verlaufPanels.forEach(p => {
			if (!p.select) return
			p.select.innerHTML = _verlaufMetricOptions(p.metric)
			const removeBtn = p.el.querySelector(".verlauf-panel-remove")
			if (removeBtn) removeBtn.title = t("verlauf.remove_panel")
		})
	const addTile = document.querySelector(".verlauf-panel-add")
	if (addTile) addTile.title = t("verlauf.add_panel")
})

function _persistVerlaufPanels() {
	fetch("/verlauf_panels", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			panels: _verlaufPanels.map(p => ({ id: p.id, metric: p.metric })),
		}),
	}).catch(() => {})
}

// Builds a panel's DOM skeleton ONCE (dropdown/remove button/SVG) and
// binds its listeners -- NOT called again on periodic refreshes (only
// on initial creation in _rebuildVerlaufGrid), otherwise listeners would pile up.
function _buildVerlaufPanelDOM(panel) {
	const el = document.createElement("div")
	el.className = "panel verlauf-panel"
	el.dataset.layoutKey = "verlauf-panel-" + panel.id
	el.innerHTML = `
    <span class="verlauf-panel-remove" title="${t("verlauf.remove_panel")}">✕</span>
    <select style="width:100%;background:var(--panel2);border:1px solid var(--line);border-radius:8px;color:var(--text);
      font-family:inherit;font-size:12px;padding:5px 8px;cursor:pointer;margin-bottom:8px">${_verlaufMetricOptions(panel.metric)}</select>
    <div class="econ-chart" style="height:180px"><svg viewBox="0 0 420 180" preserveAspectRatio="none"></svg></div>
    <div class="dim verlauf-axis-labels" style="display:flex;justify-content:space-between;font-size:10px;margin-top:4px"></div>
    <div class="dim verlauf-empty" style="display:none;text-align:center;padding:20px;font-size:11px">${t("verlauf.no_data")}</div>`
	panel.el = el
	panel.select = el.querySelector("select")
	panel.svg = el.querySelector("svg")
	panel.axisEl = el.querySelector(".verlauf-axis-labels")
	panel.emptyEl = el.querySelector(".verlauf-empty")
	panel.chartState = null

	panel.select.addEventListener("change", () => {
		panel.metric = panel.select.value
		_persistVerlaufPanels()
		_fetchAndRenderPanel(panel)
	})
	el.querySelector(".verlauf-panel-remove").addEventListener("click", e => {
		e.stopPropagation()
		_verlaufPanels = _verlaufPanels.filter(p => p.id !== panel.id)
		_persistVerlaufPanels()
		_rebuildVerlaufGrid()
	})
	panel.svg.addEventListener("mousemove", evt => _onVerlaufHover(evt, panel))
	panel.svg.addEventListener("mouseleave", () => {
		const popup = document.getElementById("historyEventPopup")
		if (popup) popup.style.display = "none"
	})
	return el
}

// Syncs the DOM with _verlaufPanels: creates missing panel elements, removes ones for
// deleted panels, appends the "+" tile at the end -- then calls _onTabActivated (the
// existing layout editor function, see line ~241), so new panels are immediately
// recognized as layout blocks and any saved position gets applied right away.
function _rebuildVerlaufGrid() {
	const tabEl = document.getElementById("tab-verlauf")
	if (!tabEl || !_verlaufPanels) return

	tabEl
		.querySelectorAll(".verlauf-panel, .verlauf-panel-add")
		.forEach(n => n.remove())
	for (const panel of _verlaufPanels)
		tabEl.appendChild(_buildVerlaufPanelDOM(panel))

	const addTile = document.createElement("div")
	addTile.className = "verlauf-panel-add layout-skip"
	addTile.title = t("verlauf.add_panel")
	addTile.textContent = "+"
	addTile.addEventListener("click", () => {
		const panel = {
			id:
				"p_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
			metric: HISTORY_METRICS[0].key,
		}
		_verlaufPanels.push(panel)
		_persistVerlaufPanels()
		_rebuildVerlaufGrid()
	})
	tabEl.appendChild(addTile)

	_onTabActivated("verlauf")
	fetchAllVerlaufPanels()
}

async function _fetchAndRenderPanel(panel) {
	let data = null
	try {
		const res = await fetch(
			`/history.json?metric=${encodeURIComponent(panel.metric)}&range=${encodeURIComponent(_verlaufRange)}`,
		)
		data = await res.json()
	} catch (e) {
		data = null
	}
	_renderVerlaufPanelChart(panel, data)
}

function fetchAllVerlaufPanels() {
	if (_verlaufPanels) _verlaufPanels.forEach(_fetchAndRenderPanel)
}

// The server writes new points only once per minute -- nobody needs faster polling
// than that here, so this uses its own, much less frequent interval instead of hanging off the 1s telemetry poll.
function _startVerlaufAutoRefresh() {
	if (_verlaufTimer) return
	_verlaufTimer = setInterval(() => {
		if (_activeTab === "verlauf") fetchAllVerlaufPanels()
	}, 60000)
}

function _renderVerlaufPanelChart(panel, data) {
	const svg = panel.svg,
		emptyEl = panel.emptyEl,
		axisEl = panel.axisEl
	if (!svg || !emptyEl || !axisEl) return
	svg.innerHTML = ""
	axisEl.innerHTML = ""
	const series = (data && data.series) || []
	if (series.length < 2) {
		emptyEl.style.display = ""
		panel.chartState = null
		return
	}
	emptyEl.style.display = "none"

	const metricDef = _metricDefOf(panel.metric)
	const W = 420,
		H = 180,
		pad = 8
	const tMin = series[0][0],
		tMax = series[series.length - 1][0]
	const tRange = tMax - tMin || 1
	const vals = series.map(p => p[1])
	const vMin = Math.min(...vals),
		vMax = Math.max(...vals)
	const vRange = vMax - vMin || 1
	const ns = "http://www.w3.org/2000/svg"

	const xOf = ts => pad + ((ts - tMin) / tRange) * (W - pad * 2)
	const yOf = v => H - pad - ((v - vMin) / vRange) * (H - pad * 2)

	const linePts = series
		.map(p => xOf(p[0]).toFixed(1) + "," + yOf(p[1]).toFixed(1))
		.join(" ")
	const fillPts =
		linePts +
		" " +
		xOf(tMax).toFixed(1) +
		"," +
		(H - pad) +
		" " +
		xOf(tMin).toFixed(1) +
		"," +
		(H - pad)
	const fill = document.createElementNS(ns, "polygon")
	fill.setAttribute("points", fillPts)
	fill.setAttribute("fill", "var(--accent)")
	fill.setAttribute("opacity", "0.10")
	svg.appendChild(fill)
	const line = document.createElementNS(ns, "polyline")
	line.setAttribute("points", linePts)
	line.setAttribute("fill", "none")
	line.setAttribute("stroke", "var(--accent)")
	line.setAttribute("stroke-width", "2")
	line.setAttribute("stroke-linejoin", "round")
	svg.appendChild(line)

	const events = (data.events || []).filter(e => e.ts >= tMin && e.ts <= tMax)
	for (const ev of events) {
		const x = xOf(ev.ts)
		const col = _EVENT_SEV_COLOR[ev.severity] || "var(--dim)"
		const marker = document.createElementNS(ns, "line")
		marker.setAttribute("x1", x)
		marker.setAttribute("x2", x)
		marker.setAttribute("y1", pad)
		marker.setAttribute("y2", H - pad)
		marker.setAttribute("stroke", col)
		marker.setAttribute("stroke-width", "1")
		marker.setAttribute("stroke-dasharray", "3,3")
		marker.setAttribute("opacity", "0.6")
		svg.appendChild(marker)
		const dot = document.createElementNS(ns, "circle")
		dot.setAttribute("cx", x)
		dot.setAttribute("cy", pad + 4)
		dot.setAttribute("r", "3.5")
		dot.setAttribute("fill", col)
		dot.style.cursor = "pointer"
		dot.addEventListener("click", e => showHistoryEventPopup(e, ev))
		svg.appendChild(dot)
	}

	panel.chartState = { series, xOf, metricDef, W }

	const fmtTs = ts =>
		new Date(ts * 1000).toLocaleString(
			currentLocale(),
			_verlaufRange === "1h" || _verlaufRange === "24h"
				? { hour: "2-digit", minute: "2-digit" }
				: {
						day: "2-digit",
						month: "2-digit",
						hour: "2-digit",
						minute: "2-digit",
					},
		)
	axisEl.innerHTML = `<span>${fmtTs(tMin)}</span><span>${fmtTs(tMax)}</span>`
}

function _onVerlaufHover(evt, panel) {
	if (!panel.chartState) return
	const { series, xOf, metricDef, W } = panel.chartState
	const rect = evt.currentTarget.getBoundingClientRect()
	const relX = ((evt.clientX - rect.left) / rect.width) * W
	let nearest = series[0],
		nearestDist = Infinity
	for (const p of series) {
		const d = Math.abs(xOf(p[0]) - relX)
		if (d < nearestDist) {
			nearestDist = d
			nearest = p
		}
	}
	const popup = document.getElementById("historyEventPopup")
	if (!popup) return
	popup.innerHTML = `<div class="pp-title">${fmt(nearest[1], metricDef.unit)}</div>
    <div class="pp-sub">${new Date(nearest[0] * 1000).toLocaleString(currentLocale())}</div>`
	popup.style.display = "block"
	positionPopupAtCursor(popup, evt)
}

function showHistoryEventPopup(evt, ev) {
	evt.stopPropagation()
	const popup = document.getElementById("historyEventPopup")
	if (!popup) return
	const col = _EVENT_SEV_COLOR[ev.severity] || "var(--text)"
	popup.innerHTML = `<span class="pp-close">✕</span>
    <div class="pp-title" style="color:${col}">${_escOps(ev.kind || ev.severity)}</div>
    <div class="pp-sub">${new Date(ev.ts * 1000).toLocaleString(currentLocale())}</div>
    <div class="pp-row" style="border-top:none;padding-top:0">${_escOps(ev.message)}</div>`
	popup.querySelector(".pp-close").addEventListener("click", () => {
		popup.style.display = "none"
	})
	positionPopupAtCursor(popup, evt)
}

// Entry point on first activation of the History tab: loads the panel list from the
// server once (default = one panel per curated metric, see get_verlauf_panels in
// server.py), then _rebuildVerlaufGrid builds the DOM. On every further activation
// it's just a refresh of the existing panels (no repeated server roundtrip for the list).
async function initVerlaufTab() {
	_initVerlaufRangeBtns()
	if (_verlaufPanels) {
		fetchAllVerlaufPanels()
		return
	}
	try {
		const res = await fetch("/verlauf_panels.json")
		const data = await res.json()
		_verlaufPanels = (data && data.panels) || []
	} catch (e) {
		_verlaufPanels = []
	}
	_rebuildVerlaufGrid()
	_startVerlaufAutoRefresh()
}

// ===== Main render =====
// Only the purely visual, side-effect-free tab renderers get throttled (active
// tab: every second, inactive: every 10s). renderCustomersEnhanced/renderIncidentsTab/
// renderProspectsTab ALWAYS stay at full rate, because they have side effects that
// must run independent of the visible tab (toasts on new problems, the
// nav badges) -- those must not depend on which tab is currently open.
function renderActiveOrDueTabs(metrics) {
	if (_shouldRenderTab("fleet")) {
		renderFleet(metrics, saveData)
		_markTabRendered("fleet")
	}
	if (_shouldRenderTab("ports")) {
		renderPorts(metrics, saveData)
		_markTabRendered("ports")
	}
	if (_shouldRenderTab("infra")) {
		renderInfra(metrics, saveData)
		_markTabRendered("infra")
	}
	if (_shouldRenderTab("economy")) {
		renderEconomy(metrics, saveData)
		_markTabRendered("economy")
	}
	if (saveData && _shouldRenderTab("finance")) {
		renderFinance(saveData, careerData)
		_markTabRendered("finance")
	}
	if (_shouldRenderTab("betrieb")) {
		renderBetriebTab()
		_markTabRendered("betrieb")
	}
}

function renderAll(metrics) {
	_lastMetrics = metrics
	renderActiveOrDueTabs(metrics)
	// Customer Detail is an expensive single-customer view (sparklines, placement
	// table etc.) -- only needed when the tab is also open, see "only poll/
	// render what the active tab needs".
	if (_shouldRenderTab("customers")) {
		renderCustomersEnhanced(metrics, saveData)
		_markTabRendered("customers")
	}
	renderIncidentsTab(saveData)
	renderProspectsTab(saveData)
	prevMetrics = metrics
}

// ===== Poll telemetry =====
async function poll() {
	const badge = document.getElementById("liveBadge")
	const dot = document.getElementById("liveDot")
	const txt = document.getElementById("liveText")
	const tsEl = document.getElementById("tsSmall")
	try {
		// Instead of polling the local server.py, GameClient assembles the telemetry
		// directly in the browser from the local game API (127.0.0.1:9875) -- for this
		// the browser asks once on first access via Private Network Access for
		// permission for the local network. No local server process needed anymore.
		const data = GameClient.buildTelemetry()

		// connected==false means: the local game API was not reachable on the last
		// poll (game isn't running / browser permission still missing).
		const ageS = data.ts ? Date.now() / 1000 - data.ts : null
		if (!data.connected || (ageS !== null && ageS > 5)) {
			throw new Error(
				t("live.disconnected", { age: ageS !== null ? ageS.toFixed(0) : "?" }),
			)
		}

		badge.className = "live-badge"
		dot.className = "live-dot pulse"
		txt.textContent = t("live.live")
		if (data.ts) {
			const d = new Date(data.ts * 1000)
			tsEl.textContent = d.toLocaleTimeString(currentLocale())
		}

		// Connection is confirmed LIVE — an error while rendering (e.g. an
		// unexpected data format) must no longer reset the connection status above
		// to "offline", otherwise a display bug would be falsely
		// reported as a connection loss.
		try {
			_opsData = data.ops || {}
			renderAll(data.metrics || {})
			renderAllCustomers(data.customers_live || [], saveData)
			_refreshOpenHostDetailModal()
		} catch (renderErr) {
			console.error("Render error (connection stays LIVE):", renderErr)
		}
	} catch (e) {
		badge.className = "live-badge dead"
		dot.className = "live-dot"
		txt.textContent = t("live.offline")
		tsEl.textContent = e.message
	}
	setTimeout(poll, 1000)
}
_bindCheatMenu()
GameClient.startPolling()
poll()

// ===== Poll save data =====
// Reports via toast when a new autosave file is detected — either because the
// filename changed (timestamped saves) or because the reported file-age-in-seconds
// on this poll suddenly dropped below the previous one (the same
// file was just freshly overwritten). Derived purely from the save data that's
// polled anyway, no additional mod code needed.
let _lastAutosaveFile = null,
	_lastAutosaveAgeS = null
function _checkForNewAutosave(saveData) {
	const file = saveData.file || null
	const age = saveData.file_age_s
	if (_lastAutosaveFile !== null) {
		const fileChanged = file !== null && file !== _lastAutosaveFile
		const ageDropped =
			_lastAutosaveAgeS != null &&
			age != null &&
			age < _lastAutosaveAgeS - 5 &&
			age < 20
		if (fileChanged || ageDropped) {
			showToast(
				"warn",
				t("toast.title_autosave"),
				t("toast.body_autosave", {
					file: file || "?",
					time: new Date().toLocaleTimeString(currentLocale()),
				}),
			)
		}
	}
	_lastAutosaveFile = file
	_lastAutosaveAgeS = age
}

async function pollSave() {
	const ageEl = document.getElementById("saveAgeBadge")
	try {
		// save_data.json now comes directly from GameClient (local
		// game API in the browser) just like telemetry.json, instead of from server.py.
		// career.json is gone -- the career stats live in a local file
		// (AppData\Uptime\career.cfg) that a purely client-side setup has no access to;
		// careerData stays empty.
		saveData = GameClient.buildSaveData()
		careerData = {}
		if (saveData.error) {
			ageEl.textContent = "⚠ " + saveData.error
		} else {
			const age = saveData.file_age_s || 0
			const ageStr = age < 120 ? age + "s" : Math.floor(age / 60) + "min"
			ageEl.textContent =
				"💾 " +
				(saveData.file || "") +
				" · " +
				ageStr +
				" " +
				t("live.age_suffix")
		}
		// Always re-render the Finance tab, even if telemetry data is still missing
		if (saveData && !saveData.error) {
			_checkForNewAutosave(saveData)
			renderFinance(saveData, careerData)
			// The "All Customers" table and topology are expensive (large sortable table
			// resp. SVG graph build) and only needed when the respective tab is open.
			if (_shouldRenderTab("allcusts")) {
				renderAllCustomers(window._lastCustsLive || [], saveData)
				_markTabRendered("allcusts")
			}
			renderIncidentsTab(saveData)
			renderProspectsTab(saveData)
			// Topology is deliberately only rebuilt here (every ~15s on the save poll), not
			// in the 1s metrics poll — otherwise the SVG would get redrawn unnecessarily often, even
			// though the underlying save data barely changes. Also now only
			// when the topology tab is also open.
			if (_shouldRenderTab("topology")) {
				renderPortsTopology(window._lastMetrics || {}, saveData)
				_markTabRendered("topology")
			}
			renderNetworkTab(window._lastMetrics || {}, saveData)
			if (_shouldRenderTab("extra")) {
				renderExtraTab()
				_markTabRendered("extra")
			}
		}
		try {
			const shopRes = await fetch("./shop_catalog.json?_=" + Date.now(), {
				cache: "no-store",
			})
			if (shopRes.ok) renderShopTab(await shopRes.json())
		} catch (e) {
			/* Shop catalog optional, not a hard error */
		}
	} catch (e) {
		ageEl.textContent = "⚠ " + t("live.server_not_running")
	}
	setTimeout(pollSave, 15000)
}
pollSave()
