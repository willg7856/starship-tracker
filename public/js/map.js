import {
  buildFlightPath,
  getMeta,
  getNoticePolygons,
} from './path.js'
import { thinLatLonPath } from './trail.js'
import { formatLatLon, haversineKm, isNearSurface } from './utils.js'
import { createGlobe } from './globe.js'
import { orbitFixAt } from './orbit.js'
import { lightStatus, nightRing, nightStripPolygons, sunPosition, terminatorLine } from './sun.js'
import { bindTrackpadZoom, zoomFromPinch } from './trackpad-zoom.js'

const FOLLOW_ZOOM = 8
const PAD_ZOOM = 9
const ORBIT_FOLLOW_ZOOM = 4
const PAD_STILL_ALT_M = 1500
const PAD_STILL_KM = 5

const STREET =
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}'

const BASEMAPS = {
  light: { base: STREET, labels: null },
  dark: { base: STREET, labels: null },
}

function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
}

function hazardKind(notice) {
  const text = `${notice.id || ''} ${notice.name || ''} ${notice.type || ''}`.toUpperCase()
  if (text.includes('CONTINGENCY')) return 'contingency'
  if (
    text.includes('RE-ENTRY') ||
    text.includes('REENTRY') ||
    text.includes('SPLASHDOWN') ||
    text.includes('RETURN') ||
    text.includes('DEORBIT')
  ) {
    return 'reentry'
  }
  return 'launch'
}

function hazardStyle(notice) {
  const kind = hazardKind(notice)
  // Backup return areas, only used if the ship cannot come home: dashed.
  if (kind === 'contingency') {
    return {
      color: '#b45309',
      fillColor: '#e0a045',
      fillOpacity: 0.1,
      weight: 1,
      opacity: 0.7,
      dashArray: '4 4',
    }
  }
  // Merged unions use a single outline — no internal section borders.
  if (kind === 'reentry') {
    return {
      color: '#b45309',
      fillColor: '#e0a045',
      fillOpacity: 0.18,
      weight: 1,
      opacity: 0.7,
    }
  }
  return {
    color: '#c2410c',
    fillColor: '#ff5a1f',
    fillOpacity: 0.16,
    weight: 1,
    opacity: 0.65,
  }
}

/** Keep rings continuous across the antimeridian for Leaflet. */
function unwrapRing(ring) {
  if (!Array.isArray(ring) || ring.length < 2) return ring
  const out = [[ring[0][0], ring[0][1]]]
  for (let i = 1; i < ring.length; i++) {
    const lat = ring[i][0]
    let lon = ring[i][1]
    const prev = out[out.length - 1][1]
    while (lon - prev > 180) lon -= 360
    while (lon - prev < -180) lon += 360
    out.push([lat, lon])
  }
  return out
}

/**
 * Split a [lat, lon] path where it crosses the antimeridian, into pieces
 * whose longitudes all lie in [-180, 180]. Each cut gets an interpolated
 * point on the ±180 line so neighbouring pieces meet exactly.
 */
export function splitAtAntimeridian(points) {
  const norm = (lon) => ((((lon + 180) % 360) + 360) % 360) - 180
  const pieces = []
  let cur = []
  let prev = null
  for (const p of points) {
    if (!Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue
    const pt = [p[0], norm(p[1])]
    if (prev) {
      const d = pt[1] - prev[1]
      if (Math.abs(d) > 180) {
        // Crossing: continue the longitude across the edge, interpolate.
        const edge = d < 0 ? 180 : -180
        const lonU = pt[1] + (d < 0 ? 360 : -360)
        const t = (edge - prev[1]) / (lonU - prev[1])
        const lat = prev[0] + t * (pt[0] - prev[0])
        cur.push([lat, edge])
        pieces.push(cur)
        cur = [[lat, -edge]]
      }
    }
    cur.push(pt)
    prev = pt
  }
  if (cur.length) pieces.push(cur)
  return pieces
}

function shiftLatLng(latlng, lonOffset) {
  return [latlng[0], latlng[1] + lonOffset]
}

function shiftLatLngs(points, lonOffset) {
  return points.map((p) => shiftLatLng(p, lonOffset))
}

function clearLayerList(map, list) {
  for (const layer of list) map.removeLayer(layer)
  list.length = 0
}

function sameWraps(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

export function createMap(container, { prelaunch = false } = {}) {
  const meta = getMeta()
  const paths = buildFlightPath()
  const notices = getNoticePolygons()
  /**
   * follow: keep the ship centred every update (zoom is the viewer's).
   * wide: fit the whole flight. free: the viewer dragged the map.
   * @type {'follow' | 'wide' | 'free'}
   */
  // Pre-launch watches the pad. Wide still fits the whole flight on request.
  let camera = 'follow'
  const VIEW_KEY = 'bsz-map-view'
  let view = 'map'
  try {
    if (localStorage.getItem(VIEW_KEY) === 'globe') view = 'globe'
  } catch {
    /* private mode keeps the default flat map */
  }
  // Until the viewer picks a camera, switch to Follow once the ship flies.
  let viewerChoseCamera = false
  let latestAltitude = null
  // Off by default: the zones cover a lot of ocean. The toggle shows them.
  let showHazards = false
  const SUN_KEY = 'bsz-map-sun'
  let showSun = false
  try {
    showSun = localStorage.getItem(SUN_KEY) === '1'
  } catch {
    /* private mode keeps the sun overlay off */
  }
  let fittedCamera = null
  let latestLive = null
  let latestFullPath = []
  let activeWraps = [0]

  const layers = {
    ascent: [],
    reentry: [],
    hazards: [],
    live: [],
    planned: [],
    booster: [],
    starlink: [],
    ship: [],
    shipHalo: [],
    launch: [],
    landing: [],
    plannedLanding: [],
    night: [],
    sun: [],
    observer: [],
  }
  // The place chosen for pass predictions, and a pending "tap the map to
  // choose" request.
  let observer = null
  let pickCallback = null

  // Canonical geometry (unwrapped, primary world). Rebuild wraps from these.
  const source = {
    ascent: paths.ascent.length >= 2 ? paths.ascent : null,
    reentry: paths.reentry.length >= 2 ? paths.reentry : null,
    ascentStyle: { color: '#ff5a1f', weight: 3, opacity: 0.95 },
    reentryStyle: { color: '#e64613', weight: 3, opacity: 0.95 },
    live: null,
    liveStyle: null,
    launch: {
      latlng: [meta.launchPad.lat, meta.launchPad.lon],
      popup: `<strong>Liftoff</strong><br>${meta.launchPad.label}`,
    },
    landing: null,
    plannedLanding:
      prelaunch && meta.landingFix
        ? {
            latlng: [meta.landingFix.lat, meta.landingFix.lon],
            popup: `<strong>${landingTitle(meta, true)}</strong><br>${meta.landingFix.label}<br>${formatLatLon(
              meta.landingFix.lat,
              meta.landingFix.lon,
            )}`,
          }
        : null,
    ship: null,
    // Planned re-entry path into the launch site (dashed).
    planned: null,
    // Super Heavy, when SpaceX publishes its position.
    booster: null,
    // The Starlink batch the ship deployed (toggle).
    starlink: null,
  }
  let showStarlink = false

  const initialCenter = prelaunch
    ? [meta.launchPad.lat, meta.launchPad.lon]
    : meta.landingFix
      ? [meta.landingFix.lat, meta.landingFix.lon]
      : [meta.launchPad.lat, meta.launchPad.lon]

  const map = L.map(container, {
    zoomControl: true,
    attributionControl: false,
    worldCopyJump: true,
    maxZoom: 18,
    minZoom: 1,
    zoomSnap: 0.1,
    zoomDelta: 0.5,
    scrollWheelZoom: false,
  }).setView(initialCenter, prelaunch ? PAD_ZOOM : FOLLOW_ZOOM)

  bindTrackpadZoom(map.getContainer(), (delta, event) => {
    const point = map.mouseEventToContainerPoint(event)
    const next = zoomFromPinch(map.getZoom(), delta, map.getMinZoom(), map.getMaxZoom())
    map.setZoomAround(point, next)
  })

  let baseLayer = null
  let labelLayer = null
  let basemapTheme = null

  function applyBasemap() {
    const theme = currentTheme()
    if (theme === basemapTheme && baseLayer) return
    const tiles = BASEMAPS[theme]
    if (baseLayer) map.removeLayer(baseLayer)
    if (labelLayer) map.removeLayer(labelLayer)
    labelLayer = null
    baseLayer = L.tileLayer(tiles.base, { maxZoom: 18, maxNativeZoom: 18 }).addTo(map)
    if (tiles.labels) {
      labelLayer = L.tileLayer(tiles.labels, {
        maxZoom: 18,
        maxNativeZoom: 18,
        pane: 'basemapLabels',
      }).addTo(map)
    }
    basemapTheme = theme
    container.dataset.basemap = theme
  }

  map.createPane('basemapLabels')
  map.getPane('basemapLabels').style.zIndex = 350
  applyBasemap()
  const themeObserver = new MutationObserver(() => {
    applyBasemap()
    rebuildSun()
  })
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  })

  // Canvas is more reliable for many wrapped polygons than SVG.
  const vectorRenderer = L.canvas({ padding: 0.75 })

  const launchIcon = L.divIcon({
    className: 'path-marker launch-marker',
    html: '<span></span>',
    iconSize: [14, 14],
    iconAnchor: [7, 7],
  })
  const landingIcon = L.divIcon({
    className: 'path-marker landing-marker',
    html: '<span></span>',
    iconSize: [14, 14],
    iconAnchor: [7, 7],
  })

  function wrapsForView() {
    const bounds = map.getBounds()
    const west = bounds.getWest()
    const east = bounds.getEast()
    // Cover the visible range plus one world on each side for smooth pans.
    const start = Math.floor(west / 360) * 360 - 360
    const end = Math.ceil(east / 360) * 360 + 360
    const out = []
    for (let offset = start; offset <= end; offset += 360) out.push(offset)
    return out.length ? out : [0]
  }

  function addPolylineCopies(points, style, bucket) {
    if (!points || points.length < 2) return
    // Cut the path at the antimeridian so every piece lies in [-180, 180]:
    // a multi-orbit ground track then draws every orbit in the visible
    // world (one continuous unwrapped line spans many worlds, and only the
    // few copies around the view were drawn, dropping earlier orbits).
    const pieces = splitAtAntimeridian(points)
    for (const piece of pieces) {
      if (piece.length < 2) continue
      for (const offset of activeWraps) {
        bucket.push(
          L.polyline(shiftLatLngs(piece, offset), {
            ...style,
            renderer: vectorRenderer,
          }).addTo(map),
        )
      }
    }
  }

  function addPolygonCopies(ring, style, popupHtml, bucket) {
    if (!ring || ring.length < 3) return
    const unwrapped = unwrapRing(ring)
    for (const offset of activeWraps) {
      const layer = L.polygon(shiftLatLngs(unwrapped, offset), {
        ...style,
        renderer: vectorRenderer,
      })
      if (popupHtml) layer.bindPopup(popupHtml)
      layer.addTo(map)
      bucket.push(layer)
    }
  }

  function addMarkerCopies(latlng, icon, popupHtml, bucket, tooltip) {
    for (const offset of activeWraps) {
      const marker = L.marker(shiftLatLng(latlng, offset), { icon }).bindPopup(popupHtml)
      if (tooltip) {
        marker.bindTooltip(tooltip, {
          permanent: true,
          direction: 'right',
          offset: [8, 0],
          className: 'pad-label',
        })
      }
      marker.addTo(map)
      bucket.push(marker)
    }
  }

  function shipLightFix() {
    if (source.ship?.latlng) {
      return {
        lat: source.ship.latlng[0],
        lon: source.ship.latlng[1],
        altM: Number.isFinite(latestAltitude) ? latestAltitude : 0,
      }
    }
    return {
      lat: meta.launchPad.lat,
      lon: meta.launchPad.lon,
      altM: 0,
    }
  }

  function futureShipFix(ms) {
    const orbit = orbitFixAt(ms)
    if (orbit) return orbit
    const here = shipLightFix()
    if (here.altM > 1500) return null
    return { latitude: here.lat, longitude: here.lon, altitude: here.altM }
  }

  function rebuildSun() {
    clearLayerList(map, layers.night)
    clearLayerList(map, layers.sun)
    if (!showSun) {
      syncSunStatus(null)
      return
    }
    const now = new Date()
    // One wide ring covers wrapped world copies without stacking extra night fills.
    const ring = nightRing(now, -540, 540)
    layers.night.push(
      L.polygon(ring, {
        stroke: false,
        fillColor: '#1b2740',
        fillOpacity: 0.28,
        interactive: false,
        renderer: vectorRenderer,
      }).addTo(map),
    )
    layers.night.push(
      L.polyline(terminatorLine(now, -540, 540), {
        color: '#d7c48a',
        weight: 1,
        opacity: 0.7,
        interactive: false,
        renderer: vectorRenderer,
      }).addTo(map),
    )
    const here = shipLightFix()
    syncSunStatus(
      lightStatus({
        lat: here.lat,
        lon: here.lon,
        altM: here.altM,
        date: now,
        futureFix: futureShipFix,
      }),
    )
  }

  function rebuildHazards() {
    clearLayerList(map, layers.hazards)
    if (!showHazards) return
    for (const notice of notices) {
      // No click popup: notice titles are truncated NOTAM/LNM jargon and
      // add little beyond the visual hazard fill itself.
      const style = hazardStyle(notice)
      for (const ring of notice.polygons || []) {
        addPolygonCopies(ring, style, null, layers.hazards)
      }
    }
  }

  function rebuildStaticMarkers() {
    clearLayerList(map, layers.launch)
    clearLayerList(map, layers.plannedLanding)
    clearLayerList(map, layers.landing)
    if (source.launch) {
      addMarkerCopies(
        source.launch.latlng,
        launchIcon,
        source.launch.popup,
        layers.launch,
        prelaunch ? meta.launchPad.label : null,
      )
    }
    const plannedAtPad =
      source.plannedLanding &&
      source.launch &&
      haversineKm(
        source.launch.latlng[0],
        source.launch.latlng[1],
        source.plannedLanding.latlng[0],
        source.plannedLanding.latlng[1],
      ) < 1
    if (source.plannedLanding && !plannedAtPad) {
      addMarkerCopies(
        source.plannedLanding.latlng,
        landingIcon,
        source.plannedLanding.popup,
        layers.plannedLanding,
      )
    }
    if (source.landing) {
      addMarkerCopies(
        source.landing.latlng,
        landingIcon,
        source.landing.popup,
        layers.landing,
      )
    }
  }

  function rebuildPaths() {
    clearLayerList(map, layers.ascent)
    clearLayerList(map, layers.reentry)
    clearLayerList(map, layers.live)
    if (source.ascent) addPolylineCopies(source.ascent, source.ascentStyle, layers.ascent)
    if (source.reentry) {
      addPolylineCopies(source.reentry, source.reentryStyle, layers.reentry)
    }
    if (source.live) {
      addPolylineCopies(source.live, source.liveStyle, layers.live)
    }
    clearLayerList(map, layers.planned)
    if (source.planned) {
      addPolylineCopies(
        source.planned,
        { color: '#ff5a1f', weight: 2, opacity: 0.8, dashArray: '6 6' },
        layers.planned,
      )
    }
  }

  function rebuildStarlink() {
    clearLayerList(map, layers.starlink)
    if (!showStarlink || !source.starlink) return
    // Trail behind the batch that fades out the further back it goes: one
    // short segment per step, opacity rising toward the marker.
    const trail = source.starlink.trail
    if (Array.isArray(trail) && trail.length >= 2) {
      let pts = unwrapRing(trail)
      const anchor = Math.round(pts[pts.length - 1][1] / 360) * 360
      if (anchor !== 0) pts = shiftLatLngs(pts, -anchor)
      const n = pts.length - 1
      for (const offset of activeWraps) {
        for (let i = 0; i < n; i++) {
          const opacity = 0.05 + 0.85 * ((i + 1) / n) ** 1.5
          layers.starlink.push(
            L.polyline(shiftLatLngs([pts[i], pts[i + 1]], offset), {
              color: '#3b82f6',
              weight: 3,
              opacity,
              lineCap: 'round',
              interactive: false,
              renderer: vectorRenderer,
            }).addTo(map),
          )
        }
      }
    }
    for (const offset of activeWraps) {
      layers.starlink.push(
        L.circleMarker(shiftLatLng(source.starlink.latlng, offset), {
          radius: 6,
          color: '#1d4ed8',
          fillColor: '#60a5fa',
          fillOpacity: 0.95,
          weight: 2,
          renderer: vectorRenderer,
        })
          .bindPopup(source.starlink.popup)
          .bindTooltip(source.starlink.label, {
            permanent: true,
            direction: 'right',
            offset: [8, 0],
            className: 'starlink-label',
          })
          .addTo(map),
      )
    }
  }

  function rebuildBooster() {
    clearLayerList(map, layers.booster)
    if (!source.booster) return
    for (const offset of activeWraps) {
      layers.booster.push(
        L.circleMarker(shiftLatLng(source.booster.latlng, offset), {
          radius: 7,
          color: '#12141a',
          fillColor: '#f2f1ec',
          fillOpacity: 0.95,
          weight: 2,
          renderer: vectorRenderer,
        })
          .bindPopup(source.booster.popup)
          .addTo(map),
      )
    }
  }

  function rebuildShip() {
    rebuildBooster()
    rebuildStarlink()
    clearLayerList(map, layers.ship)
    clearLayerList(map, layers.shipHalo)
    if (!source.ship) return
    const { latlng, radius, halo, popup } = source.ship
    for (const offset of activeWraps) {
      const pos = shiftLatLng(latlng, offset)
      layers.shipHalo.push(
        L.circleMarker(pos, {
          radius: halo,
          color: '#ff5a1f',
          fillOpacity: 0,
          weight: 1,
          opacity: 0.45,
          renderer: vectorRenderer,
        }).addTo(map),
      )
      layers.ship.push(
        L.circleMarker(pos, {
          radius,
          color: '#ff5a1f',
          fillColor: '#ff5a1f',
          fillOpacity: 0.95,
          weight: 2,
          renderer: vectorRenderer,
        })
          .bindPopup(popup)
          .addTo(map),
      )
    }
  }

  function rebuildObserver() {
    clearLayerList(map, layers.observer)
    if (!observer) return
    for (const offset of activeWraps) {
      layers.observer.push(
        L.circleMarker(shiftLatLng([observer.lat, observer.lon], offset), {
          radius: 6,
          color: '#12141a',
          fillColor: '#ffffff',
          fillOpacity: 1,
          weight: 2.5,
          interactive: false,
          renderer: vectorRenderer,
        }).addTo(map),
      )
    }
  }

  function rebuildAllWraps(force = false) {
    const next = wrapsForView()
    if (!force && sameWraps(next, activeWraps)) return
    activeWraps = next
    rebuildHazards()
    rebuildSun()
    rebuildStaticMarkers()
    rebuildPaths()
    rebuildShip()
    rebuildObserver()
  }

  function setPicking(cb) {
    pickCallback = cb
    container.classList.toggle('picking', !!cb)
  }
  map.on('click', (e) => {
    if (!pickCallback) return
    const cb = pickCallback
    setPicking(null)
    const lon = ((((e.latlng.lng + 180) % 360) + 360) % 360) - 180
    cb({ lat: Math.max(-90, Math.min(90, e.latlng.lat)), lon })
  })

  const shell = container.closest('.map-shell') || container.parentElement

  let legendEl = shell?.querySelector('.map-hazard-legend')
  if (!legendEl && shell) {
    legendEl = document.createElement('div')
    legendEl.className = 'map-hazard-legend'
    legendEl.hidden = true
    legendEl.setAttribute('aria-hidden', 'true')
    shell.append(legendEl)
  }

  let sunStatusEl = shell?.querySelector('.map-sun-status')
  if (!sunStatusEl && shell) {
    sunStatusEl = document.createElement('div')
    sunStatusEl.className = 'map-sun-status'
    sunStatusEl.hidden = true
    sunStatusEl.setAttribute('aria-live', 'polite')
    shell.append(sunStatusEl)
  }

  function syncSunStatus(status) {
    if (!sunStatusEl) return
    if (!showSun || !status) {
      sunStatusEl.hidden = true
      sunStatusEl.textContent = ''
      return
    }
    sunStatusEl.hidden = false
    sunStatusEl.textContent = status.label
  }

  rebuildAllWraps(true)

  function syncHazardLegend() {
    if (!legendEl) return
    if (!showHazards || !notices.length) {
      legendEl.hidden = true
      legendEl.setAttribute('aria-hidden', 'true')
      legendEl.replaceChildren()
      return
    }
    const kinds = new Set(notices.map(hazardKind))
    const rows = [
      kinds.has('launch')
        ? '<li><span class="map-hazard-swatch launch"></span>Launch / ascent</li>'
        : '',
      kinds.has('reentry')
        ? '<li><span class="map-hazard-swatch reentry"></span>Re-entry / return</li>'
        : '',
      kinds.has('contingency')
        ? '<li><span class="map-hazard-swatch contingency"></span>Contingency return</li>'
        : '',
    ].join('')
    legendEl.innerHTML = `<p>Hazard areas</p><ul>${rows}</ul>`
    legendEl.hidden = false
    legendEl.setAttribute('aria-hidden', 'false')
  }

  let cameraEl = shell?.querySelector('.map-camera-controls')
  if (!cameraEl && shell) {
    cameraEl = document.createElement('div')
    cameraEl.className = 'map-camera-controls'
    cameraEl.setAttribute('role', 'group')
    cameraEl.setAttribute('aria-label', 'Map options')
    cameraEl.innerHTML =
      '<button type="button" class="map-options-toggle" data-options="toggle" aria-expanded="false" aria-controls="map-options-panel">' +
      '<span class="map-options-label">Map · Follow</span>' +
      '</button>' +
      '<div class="map-options-panel" id="map-options-panel" hidden>' +
      '<div class="map-options-row"><span class="map-options-kicker">View</span>' +
      '<div class="map-options-seg" role="group" aria-label="Map view">' +
      '<button type="button" data-view="map">Map</button>' +
      '<button type="button" data-view="globe">Globe</button>' +
      '</div></div>' +
      '<div class="map-options-row"><span class="map-options-kicker">Camera</span>' +
      '<div class="map-options-seg" role="group" aria-label="Map camera">' +
      '<button type="button" data-camera="follow">Follow</button>' +
      '<button type="button" data-camera="wide">Wide</button>' +
      '</div></div>' +
      '<div class="map-options-row"><span class="map-options-kicker">Show</span>' +
      '<div class="map-options-seg" role="group" aria-label="Map overlays">' +
      (getNoticePolygons().length
        ? '<button type="button" data-hazards="toggle" aria-pressed="false">Hazards</button>'
        : '') +
      '<button type="button" data-sun="toggle" aria-pressed="false" title="Show the Sun, day and night, and when the ship next crosses">Sun</button>' +
      '<button type="button" data-starlink="toggle" aria-pressed="false" hidden title="Show the Starlink satellites the ship deployed">Starlinks</button>' +
      '</div></div></div>'
    shell.append(cameraEl)

    const optionsToggle = cameraEl.querySelector('[data-options="toggle"]')
    const optionsPanel = cameraEl.querySelector('.map-options-panel')

    function setOptionsOpen(open) {
      if (!optionsToggle || !optionsPanel) return
      optionsPanel.hidden = !open
      optionsToggle.setAttribute('aria-expanded', String(open))
      cameraEl.classList.toggle('is-open', open)
    }

    optionsToggle?.addEventListener('click', (e) => {
      e.stopPropagation()
      setOptionsOpen(optionsPanel?.hidden !== false)
    })
    document.addEventListener('click', (e) => {
      if (!cameraEl.contains(e.target)) setOptionsOpen(false)
    })
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') setOptionsOpen(false)
    })

    cameraEl.addEventListener('click', (e) => {
      if (e.target.closest('[data-options="toggle"]')) return
      const starlinkBtn = e.target.closest('button[data-starlink]')
      if (starlinkBtn) {
        showStarlink = !showStarlink
        starlinkBtn.classList.toggle('active', showStarlink)
        starlinkBtn.setAttribute('aria-pressed', String(showStarlink))
        rebuildStarlink()
        syncGlobe()
        return
      }
      const sunBtn = e.target.closest('button[data-sun]')
      if (sunBtn) {
        showSun = !showSun
        try {
          localStorage.setItem(SUN_KEY, showSun ? '1' : '0')
        } catch {
          /* ignore */
        }
        sunBtn.classList.toggle('active', showSun)
        sunBtn.setAttribute('aria-pressed', String(showSun))
        rebuildSun()
        syncGlobe()
        return
      }
      const hazardBtn = e.target.closest('button[data-hazards]')
      if (hazardBtn) {
        showHazards = !showHazards
        hazardBtn.classList.toggle('active', showHazards)
        hazardBtn.setAttribute('aria-pressed', String(showHazards))
        rebuildHazards()
        syncHazardLegend()
        syncGlobe()
        if (camera === 'wide') {
          fittedCamera = null
          applyCamera(true)
        }
        return
      }
      const viewBtn = e.target.closest('button[data-view]')
      if (viewBtn) {
        setView(viewBtn.dataset.view)
        return
      }
      const btn = e.target.closest('button[data-camera]')
      if (!btn) return
      viewerChoseCamera = true
      setCamera(btn.dataset.camera, true)
    })
  }

  function syncCameraButtons() {
    if (!cameraEl) return
    cameraEl.querySelectorAll('button[data-camera]').forEach((b) => {
      b.classList.toggle('active', b.dataset.camera === camera)
    })
    cameraEl.querySelectorAll('button[data-view]').forEach((b) => {
      b.classList.toggle('active', b.dataset.view === view)
    })
    const sunBtn = cameraEl.querySelector('button[data-sun]')
    if (sunBtn) {
      sunBtn.classList.toggle('active', showSun)
      sunBtn.setAttribute('aria-pressed', String(showSun))
    }
    const hazardBtn = cameraEl.querySelector('button[data-hazards]')
    if (hazardBtn) {
      hazardBtn.classList.toggle('active', showHazards)
      hazardBtn.setAttribute('aria-pressed', String(showHazards))
    }
    const starlinkBtn = cameraEl.querySelector('button[data-starlink]')
    if (starlinkBtn) {
      starlinkBtn.classList.toggle('active', showStarlink)
      starlinkBtn.setAttribute('aria-pressed', String(showStarlink))
    }
    const label = cameraEl.querySelector('.map-options-label')
    if (label) {
      const viewLabel = view === 'globe' ? 'Globe' : 'Map'
      const cameraLabel = camera === 'follow' ? 'Follow' : camera === 'wide' ? 'Wide' : ''
      label.textContent = cameraLabel ? `${viewLabel} · ${cameraLabel}` : viewLabel
    }
  }

  const globeEl = shell?.querySelector('#track-globe')
  let globeApi = null

  function setGlobeVisible(visible) {
    if (!shell) return
    shell.classList.toggle('is-globe', visible)
    if (globeEl) {
      globeEl.hidden = false
      globeEl.classList.toggle('is-inactive', !visible)
    }
    container.hidden = false
    container.classList.toggle('is-inactive', visible)
    if (visible) {
      if (!globeApi && globeEl) {
        globeApi = createGlobe(globeEl, {
          prelaunch,
          onDrag() {
            if (camera === 'free') return
            viewerChoseCamera = true
            camera = 'free'
            fittedCamera = null
            syncCameraButtons()
          },
        })
      }
      globeApi?.resize()
      if (camera === 'follow') globeApi?.setFollow(true, { reframe: true })
      else globeApi?.setFollow(false)
      syncGlobe()
    } else {
      map.invalidateSize()
    }
  }

  function syncGlobe() {
    if (!globeApi || view !== 'globe') return
    const plannedAtPad =
      source.plannedLanding &&
      source.launch &&
      haversineKm(
        source.launch.latlng[0],
        source.launch.latlng[1],
        source.plannedLanding.latlng[0],
        source.plannedLanding.latlng[1],
      ) < 1
    globeApi.update({
      launch: source.launch?.latlng || null,
      plannedLanding: plannedAtPad ? null : source.plannedLanding?.latlng || null,
      landing: source.landing?.latlng || null,
      ship: source.ship?.latlng || null,
      booster: source.booster?.latlng || null,
      starlink: showStarlink ? source.starlink?.latlng || null : null,
      starlinkLabel: showStarlink ? source.starlink?.label || null : null,
      starlinkTrail: showStarlink ? source.starlink?.trail || null : null,
      live: source.live,
      planned: source.planned,
      ascent: source.ascent,
      reentry: source.reentry,
      hazards: showHazards ? notices : [],
      sun: showSun
        ? {
            position: [sunPosition().lat, sunPosition().lon],
            nightStrips: nightStripPolygons(),
            terminator: terminatorLine(),
          }
        : null,
    })
  }

  function setView(next) {
    view = next === 'globe' ? 'globe' : 'map'
    try {
      localStorage.setItem(VIEW_KEY, view)
    } catch {
      /* ignore */
    }
    syncCameraButtons()
    setGlobeVisible(view === 'globe')
    applyCamera(true)
  }

  function setCamera(next, force = false) {
    camera = next
    fittedCamera = null
    syncCameraButtons()
    applyCamera(force)
  }

  function overviewBounds() {
    const points = []
    points.push([meta.launchPad.lat, meta.launchPad.lon])
    if (meta.landingFix) {
      points.push([meta.landingFix.lat, meta.landingFix.lon])
    }
    for (const p of latestFullPath) points.push(p)
    if (latestLive) points.push(latestLive)
    if (showHazards) {
      for (const notice of notices) {
        for (const ring of notice.polygons || []) {
          for (const pt of unwrapRing(ring)) {
            if (
              Array.isArray(pt) &&
              Number.isFinite(pt[0]) &&
              Number.isFinite(pt[1])
            ) {
              points.push(pt)
            }
          }
        }
      }
    }
    if (points.length < 2) {
      return L.latLngBounds(
        points[0] || initialCenter,
        points[0] || initialCenter,
      )
    }
    return L.latLngBounds(points)
  }

  /** The ship's position on the world copy nearest the current view. */
  function nearestCopy(latlng) {
    const centerLng = map.getCenter().lng
    const shift = Math.round((centerLng - latlng[1]) / 360) * 360
    return [latlng[0], latlng[1] + shift]
  }

  function applyCamera(force = false) {
    if (view === 'globe') {
      if (camera === 'wide') globeApi?.showOverview()
      else if (camera === 'follow') globeApi?.setFollow(true, { reframe: force })
      else globeApi?.setFollow(false)
      syncGlobe()
      return
    }
    if (camera === 'free') return

    if (camera === 'follow') {
      if (!latestLive) {
        if (!prelaunch) return
        const pad = [meta.launchPad.lat, meta.launchPad.lon]
        if (!force && fittedCamera === 'follow') return
        fittedCamera = 'follow'
        map.setView(pad, PAD_ZOOM, { animate: !force, duration: 0.5 })
        return
      }
      const target = nearestCopy(latestLive)
      if (!force && fittedCamera === 'follow') {
        // Keep the viewer's zoom; just keep the ship centred.
        map.panTo(target, { animate: true, duration: 0.45, noMoveStart: true })
        return
      }
      fittedCamera = 'follow'
      // Orbit needs a much wider view than ascent or landing.
      const zoom =
        Number.isFinite(latestAltitude) && latestAltitude > 100_000 ? ORBIT_FOLLOW_ZOOM : FOLLOW_ZOOM
      map.setView(target, zoom, { animate: !force, duration: 0.5 })
      return
    }

    if (camera === 'wide') {
      if (!force && fittedCamera === 'wide') return
      fittedCamera = 'wide'
      const bounds = overviewBounds()
      map.fitBounds(bounds.pad(0.18), {
        animate: !force,
        duration: 0.55,
        maxZoom: 4,
      })
    }
  }

  syncCameraButtons()
  if (prelaunch) {
    latestFullPath = paths.full.length
      ? paths.full
      : [
          [meta.launchPad.lat, meta.launchPad.lon],
          meta.landingFix
            ? [meta.landingFix.lat, meta.landingFix.lon]
            : [meta.launchPad.lat, meta.launchPad.lon],
        ]
    setCamera('follow', true)
  }
  if (view === 'globe') setView('globe')

  // Only a drag means the viewer wants to look elsewhere. Zooming (buttons,
  // wheel, pinch) keeps following. Programmatic moves never fire dragstart.
  map.on('dragstart', () => {
    if (camera === 'free') return
    viewerChoseCamera = true
    camera = 'free'
    fittedCamera = null
    syncCameraButtons()
  })

  map.on('moveend zoomend', () => {
    rebuildAllWraps(false)
  })

  return {
    destroy() {
      themeObserver.disconnect()
      globeApi?.destroy()
      map.remove()
    },
    /** Mark the place chosen for pass predictions (null clears it). */
    setObserver(place) {
      observer = place && Number.isFinite(place.lat) && Number.isFinite(place.lon) ? place : null
      rebuildObserver()
    },
    /** The next tap on the map picks a place: cb({ lat, lon }); null cancels. */
    pickLocation(cb) {
      if (cb && view === 'globe') setView('map')
      setPicking(cb || null)
    },
    update({ ship, liveTrail = [], plannedPath = null, booster = null, starlink = null }) {
      const shipName = meta.vehicle || 'Starship'
      const apart = Number.isFinite(starlink?.distanceKm)
        ? `≈ ${Math.round(starlink.distanceKm).toLocaleString('en-US')} km from ${shipName}`
        : null
      source.starlink = starlink
        ? {
            latlng: [starlink.latitude, starlink.longitude],
            trail: starlink.trail,
            label: apart ? `Starlinks · ${apart}` : 'Starlinks',
            popup: `<strong>${starlink.name}</strong><br>${formatLatLon(
              starlink.latitude,
              starlink.longitude,
            )}<br>${Math.round(starlink.altitude / 1000)} km · ${Math.round(
              starlink.speed * 3.6,
            ).toLocaleString('en-US')} km/h${apart ? `<br>${apart}` : ''}<br>From SpaceX's published orbit`,
          }
        : null
      // Update the distance label at once, in the same moment as the ship's
      // numbers, before the slower redraw below.
      if (source.starlink) {
        for (const layer of layers.starlink) {
          if (layer.getTooltip?.()) layer.setTooltipContent(source.starlink.label)
        }
      }
      const starlinkBtn = cameraEl?.querySelector('button[data-starlink]')
      if (starlinkBtn) starlinkBtn.hidden = !starlink
      source.planned = plannedPath && plannedPath.length >= 2 ? plannedPath : null
      source.booster = booster?.current
        ? {
            latlng: [booster.current.latitude, booster.current.longitude],
            popup: `<strong>${booster.label}</strong><br>${formatLatLon(
              booster.current.latitude,
              booster.current.longitude,
            )}<br>Live from SpaceX`,
          }
        : null
      if (!ship?.current) {
        rebuildPaths()
        rebuildShip()
        rebuildSun()
        rebuildAllWraps(false)
        syncGlobe()
        map.invalidateSize()
        return
      }

      const current = ship.current
      const live = [current.latitude, current.longitude]
      latestLive = live
      const landed = isNearSurface(current.altitude)
      const stillOnPad =
        Number.isFinite(current.altitude) &&
        current.altitude < PAD_STILL_ALT_M &&
        haversineKm(
          meta.launchPad.lat,
          meta.launchPad.lon,
          current.latitude,
          current.longitude,
        ) < PAD_STILL_KM

      // Keep the planned splashdown marker while the ship is still on the pad.
      if (stillOnPad && meta.landingFix) {
        source.plannedLanding = {
          latlng: [meta.landingFix.lat, meta.landingFix.lon],
          popup: `<strong>${landingTitle(meta, true)}</strong><br>${meta.landingFix.label}<br>${formatLatLon(
            meta.landingFix.lat,
            meta.landingFix.lon,
          )}`,
        }
      } else {
        source.plannedLanding = null
      }

      latestAltitude = current.altitude
      if (!viewerChoseCamera && camera !== 'follow' && !landed && !stillOnPad) {
        camera = 'follow'
        fittedCamera = null
        syncCameraButtons()
      }

      // Only the fixes already recorded. SpaceX `trajectory` is the predicted path ahead.
      const flown = []
      for (const p of liveTrail) {
        if (Number.isFinite(p.latitude) && Number.isFinite(p.longitude)) {
          flown.push([p.latitude, p.longitude])
        }
      }
      const tip = flown[flown.length - 1]
      if (!tip || tip[0] !== live[0] || tip[1] !== live[1]) flown.push(live)
      latestFullPath = flown

      source.ascent = null
      source.reentry = null
      source.live = flown.length >= 2 ? thinLatLonPath(flown) : null
      source.liveStyle = source.live
        ? { color: '#ff5a1f', weight: 3, opacity: 0.95 }
        : null

      if (landed && meta.landingFix && !stillOnPad) {
        source.landing = {
          latlng: [meta.landingFix.lat, meta.landingFix.lon],
          popup: `<strong>${landingTitle(meta, false)}</strong><br>${formatLatLon(
            meta.landingFix.lat,
            meta.landingFix.lon,
          )}`,
        }
      } else {
        source.landing = null
      }

      const shipLabel = meta.vehicle || 'Starship'
      source.ship = {
        latlng: live,
        radius: 9,
        halo: 18,
        popup: `<strong>${shipLabel}</strong><br>${formatLatLon(live[0], live[1])}<br>${
          current.estimated === 'webcast'
            ? "Pulled from SpaceX's livestream"
            : current.estimated
              ? 'Estimated from published orbit'
              : 'Live from SpaceX'
        }`,
      }

      // Keep wrap copies in sync with the viewport, then redraw live layers.
      const nextWraps = wrapsForView()
      if (!sameWraps(nextWraps, activeWraps)) {
        activeWraps = nextWraps
        rebuildHazards()
      }
      rebuildStaticMarkers()
      rebuildPaths()
      rebuildShip()
      rebuildSun()
      applyCamera(false)
      syncGlobe()
      map.invalidateSize()
    },
  }
}

function landingTitle(meta, planned) {
  const word = meta.landingFix?.kind === 'catch' ? 'catch' : 'splashdown'
  return planned ? `Planned ${word}` : word[0].toUpperCase() + word.slice(1)
}
