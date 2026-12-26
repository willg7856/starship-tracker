import { getMeta } from './path.js'
import { bindTrackpadZoom, zoomFromPinch } from './trackpad-zoom.js'

const STREET =
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}'

const BASEMAPS = {
  light: {
    base: STREET,
    space: '#c5dcea',
  },
  dark: {
    base: STREET,
    space: '#07090c',
  },
}

function rasterPaint() {
  return {
    'raster-saturation': 0,
    'raster-contrast': 0,
    'raster-brightness-min': 0,
    'raster-brightness-max': 1,
  }
}

function applySpace(container, theme) {
  const space = BASEMAPS[theme]?.space || BASEMAPS.light.space
  container.style.background = space
  container.dataset.basemap = theme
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

function hazardPaint(kind) {
  if (kind === 'contingency') {
    return { fill: '#e0a045', fillOpacity: 0.16, line: '#b45309' }
  }
  if (kind === 'reentry') {
    return { fill: '#e0a045', fillOpacity: 0.28, line: '#b45309' }
  }
  return { fill: '#ff5a1f', fillOpacity: 0.26, line: '#c2410c' }
}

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

function splitAtAntimeridian(points) {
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

function toLngLat(latlng) {
  return [latlng[1], latlng[0]]
}

function rasterStyle(theme) {
  const tiles = BASEMAPS[theme]
  return {
    version: 8,
    name: 'starship-globe',
    projection: { type: 'globe' },
    sources: {
      base: {
        type: 'raster',
        tiles: [tiles.base],
        tileSize: 256,
        maxzoom: 18,
      },
    },
    layers: [
      {
        id: 'background',
        type: 'background',
        paint: { 'background-color': tiles.space },
      },
      { id: 'base', type: 'raster', source: 'base', paint: rasterPaint() },
    ],
  }
}

function emptyCollection() {
  return { type: 'FeatureCollection', features: [] }
}

function lineFeatures(points, color) {
  if (!points || points.length < 2) return []
  return splitAtAntimeridian(points)
    .filter((piece) => piece.length >= 2)
    .map((piece) => ({
      type: 'Feature',
      properties: { color },
      geometry: {
        type: 'LineString',
        coordinates: piece.map(toLngLat),
      },
    }))
}

function pointFeature(latlng, props) {
  if (!latlng || !Number.isFinite(latlng[0]) || !Number.isFinite(latlng[1])) return null
  return {
    type: 'Feature',
    properties: props,
    geometry: { type: 'Point', coordinates: toLngLat(latlng) },
  }
}

export function createGlobe(container, { prelaunch = false, onDrag } = {}) {
  if (!window.maplibregl) {
    throw new Error('MapLibre failed to load')
  }

  const meta = getMeta()
  const pad = [meta.launchPad.lat, meta.launchPad.lon]
  let theme = currentTheme()
  let follow = true
  let followFramed = false
  let userZooming = false
  let ready = false
  let latestView = null
  let padMarker = null
  // "Starlinks · ≈ 600 km from Starship", as on the flat map.
  let starlinkMarker = null

  applySpace(container, theme)
  const map = new window.maplibregl.Map({
    container,
    style: rasterStyle(theme),
    center: toLngLat(pad),
    zoom: prelaunch ? 1.85 : 1.55,
    attributionControl: false,
    pitchWithRotate: false,
    dragRotate: true,
    scrollZoom: false,
  })
  map.addControl(new window.maplibregl.NavigationControl({ showCompass: false }), 'top-left')
  const unbindTrackpadZoom = bindTrackpadZoom(container, (delta, event) => {
    const rect = map.getCanvas().getBoundingClientRect()
    const point = [event.clientX - rect.left, event.clientY - rect.top]
    const next = zoomFromPinch(map.getZoom(), delta, map.getMinZoom(), map.getMaxZoom())
    const around = map.unproject(point)
    if (around.lat < -90 || around.lat > 90) {
      map.setZoom(next)
      return
    }
    map.easeTo({ zoom: next, around, duration: 0 })
  })

  function applySky() {
    try {
      map.setSky({
        'atmosphere-blend': [
          'interpolate',
          ['linear'],
          ['zoom'],
          0,
          1,
          5,
          1,
          7,
          0,
        ],
      })
    } catch {
      /* older MapLibre builds still draw the globe without a sky layer */
    }
  }

  function ensureOverlayLayers() {
    if (map.getSource('hazards')) return
    map.addSource('night', { type: 'geojson', data: emptyCollection() })
    map.addSource('hazards', { type: 'geojson', data: emptyCollection() })
    map.addSource('paths', { type: 'geojson', data: emptyCollection() })
    map.addSource('points', { type: 'geojson', data: emptyCollection() })
    map.addLayer({
      id: 'night-fill',
      type: 'fill',
      source: 'night',
      paint: {
        'fill-color': '#1b2740',
        'fill-opacity': 0.34,
        'fill-antialias': false,
      },
    })
    map.addSource('terminator', { type: 'geojson', data: emptyCollection() })
    map.addLayer({
      id: 'terminator-line',
      type: 'line',
      source: 'terminator',
      paint: {
        'line-color': '#d7c48a',
        'line-width': 1.2,
        'line-opacity': 0.75,
      },
    })
    map.addLayer({
      id: 'hazards-fill',
      type: 'fill',
      source: 'hazards',
      paint: {
        'fill-color': ['get', 'fill'],
        'fill-opacity': ['get', 'fillOpacity'],
      },
    })
    map.addLayer({
      id: 'hazards-line',
      type: 'line',
      source: 'hazards',
      paint: {
        'line-color': ['get', 'line'],
        'line-width': 1,
      },
    })
    map.addLayer({
      id: 'paths-line',
      type: 'line',
      source: 'paths',
      paint: {
        'line-color': ['get', 'color'],
        'line-width': 2.5,
        'line-opacity': 0.95,
      },
    })
    map.addLayer({
      id: 'points-halo',
      type: 'circle',
      source: 'points',
      filter: ['==', ['get', 'kind'], 'ship'],
      paint: {
        'circle-radius': 14,
        'circle-color': '#ff5a1f',
        'circle-opacity': 0.22,
      },
    })
    map.addLayer({
      id: 'points-circle',
      type: 'circle',
      source: 'points',
      paint: {
        'circle-radius': ['get', 'radius'],
        'circle-color': ['get', 'fill'],
        'circle-stroke-color': ['get', 'stroke'],
        'circle-stroke-width': 2,
      },
    })
  }

  function lookAt(latlng, zoom) {
    if (!latlng) return
    const center = toLngLat(latlng)
    if (zoom == null) {
      const current = map.getCenter()
      if (Math.abs(current.lng - center[0]) < 1e-6 && Math.abs(current.lat - center[1]) < 1e-6) {
        return
      }
      map.jumpTo({ center })
      return
    }
    map.easeTo({
      center,
      zoom,
      duration: 700,
    })
  }

  function followTarget(view) {
    return view?.ship || view?.launch || pad
  }

  function frameFollow(view) {
    lookAt(followTarget(view), view?.ship ? 2.4 : prelaunch ? 1.85 : 1.55)
    followFramed = true
  }

  function paint(view) {
    if (!ready || !view) return
    const hazardFeatures = []
    for (const notice of view.hazards || []) {
      const paintStyle = hazardPaint(hazardKind(notice))
      for (const ring of notice.polygons || []) {
        const unwrapped = unwrapRing(ring)
        if (!unwrapped || unwrapped.length < 3) continue
        hazardFeatures.push({
          type: 'Feature',
          properties: paintStyle,
          geometry: {
            type: 'Polygon',
            coordinates: [unwrapped.map(toLngLat)],
          },
        })
      }
    }

    const pathFeatures = [
      ...lineFeatures(view.ascent, '#ff5a1f'),
      ...lineFeatures(view.reentry, '#e64613'),
      ...lineFeatures(view.live, '#ff5a1f'),
      ...lineFeatures(view.planned, '#ff5a1f'),
      ...lineFeatures(view.starlinkTrail, '#3b82f6'),
    ]

    const pointFeatures = [
      pointFeature(view.launch, {
        kind: 'launch',
        radius: 6,
        fill: '#ff5a1f',
        stroke: '#ffffff',
      }),
      pointFeature(view.plannedLanding, {
        kind: 'landing',
        radius: 6,
        fill: '#c9a227',
        stroke: '#ffffff',
      }),
      pointFeature(view.landing, {
        kind: 'landing',
        radius: 6,
        fill: '#c9a227',
        stroke: '#ffffff',
      }),
      pointFeature(view.booster, {
        kind: 'booster',
        radius: 6,
        fill: '#f2f1ec',
        stroke: '#12141a',
      }),
      pointFeature(view.starlink, {
        kind: 'starlink',
        radius: 6,
        fill: '#60a5fa',
        stroke: '#1d4ed8',
      }),
      pointFeature(view.ship, {
        kind: 'ship',
        radius: 7,
        fill: '#ff5a1f',
        stroke: '#ff5a1f',
      }),
    ].filter(Boolean)

    const nightFeatures = []
    const sunFeatures = []
    for (const strip of view.sun?.nightStrips || []) {
      if (!strip || strip.length < 4) continue
      nightFeatures.push({
        type: 'Feature',
        properties: {},
        geometry: {
          type: 'Polygon',
          coordinates: [strip.map(toLngLat)],
        },
      })
    }
    const terminatorFeatures = []
    if (view.sun?.terminator?.length >= 2) {
      terminatorFeatures.push({
        type: 'Feature',
        properties: {},
        geometry: {
          type: 'LineString',
          coordinates: view.sun.terminator.map(toLngLat),
        },
      })
    }
    map.getSource('night')?.setData({ type: 'FeatureCollection', features: nightFeatures })
    map.getSource('terminator')?.setData({ type: 'FeatureCollection', features: terminatorFeatures })
    map.getSource('hazards')?.setData({ type: 'FeatureCollection', features: hazardFeatures })
    map.getSource('paths')?.setData({ type: 'FeatureCollection', features: pathFeatures })
    map.getSource('points')?.setData({
      type: 'FeatureCollection',
      features: [...pointFeatures, ...sunFeatures.filter(Boolean)],
    })

    if (prelaunch && view.launch) {
      if (!padMarker) {
        const el = document.createElement('div')
        el.className = 'globe-pad-label'
        el.textContent = meta.launchPad.label || 'Starbase'
        padMarker = new window.maplibregl.Marker({
          element: el,
          anchor: 'left',
          offset: [10, 0],
          opacityWhenCovered: 0,
        })
          .setLngLat(toLngLat(view.launch))
          .addTo(map)
      } else {
        padMarker.setLngLat(toLngLat(view.launch))
      }
    } else if (padMarker) {
      padMarker.remove()
      padMarker = null
    }

    if (view.starlink && view.starlinkLabel) {
      if (!starlinkMarker) {
        const el = document.createElement('div')
        el.className = 'globe-starlink-label'
        starlinkMarker = new window.maplibregl.Marker({
          element: el,
          anchor: 'left',
          offset: [12, 0],
          opacityWhenCovered: 0,
        })
          .setLngLat(toLngLat(view.starlink))
          .addTo(map)
      } else {
        starlinkMarker.setLngLat(toLngLat(view.starlink))
      }
      const el = starlinkMarker.getElement()
      if (el.textContent !== view.starlinkLabel) el.textContent = view.starlinkLabel
    } else if (starlinkMarker) {
      starlinkMarker.remove()
      starlinkMarker = null
    }

    if (follow && !userZooming) {
      if (!followFramed) frameFollow(view)
      else lookAt(followTarget(view))
    }
  }

  function onStyleReady() {
    try {
      map.setProjection({ type: 'globe' })
      applySky()
      ensureOverlayLayers()
    } catch {
      map.once('style.load', onStyleReady)
      return
    }
    ready = true
    paint(latestView)
  }

  function refresh() {
    map.resize()
    if (!map.getSource('hazards')) {
      onStyleReady()
      return
    }
    ready = true
    paint(latestView)
  }

  map.on('style.load', onStyleReady)
  function leaveFollow(event) {
    if (event && !event.originalEvent) return
    follow = false
    followFramed = false
    onDrag?.()
  }
  map.on('dragstart', leaveFollow)
  map.on('rotatestart', leaveFollow)
  map.on('zoomstart', (event) => {
    if (event.originalEvent) userZooming = true
  })
  map.on('zoomend', () => {
    userZooming = false
    if (follow && latestView) lookAt(followTarget(latestView))
  })

  const themeObserver = new MutationObserver(() => {
    const next = currentTheme()
    if (next === theme) return
    theme = next
    applySpace(container, theme)
    const tiles = BASEMAPS[theme]
    const base = map.getSource('base')
    if (base?.setTiles) {
      base.setTiles([tiles.base])
      if (map.getLayer('base')) {
        const paint = rasterPaint()
        for (const [key, value] of Object.entries(paint)) {
          map.setPaintProperty('base', key, value)
        }
      }
      if (map.getLayer('background')) {
        map.setPaintProperty('background', 'background-color', tiles.space)
      }
      paint(latestView)
      return
    }
    ready = false
    map.setStyle(rasterStyle(theme))
  })
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  })

  return {
    update(view) {
      latestView = view
      paint(view)
    },
    setFollow(next, { reframe = false } = {}) {
      const wasFollowing = follow
      follow = next
      if (!follow) {
        followFramed = false
        return
      }
      if (!wasFollowing || reframe || !followFramed) {
        followFramed = false
        paint(latestView)
      }
    },
    showOverview() {
      follow = false
      followFramed = false
      map.easeTo({
        zoom: 1.15,
        duration: 700,
      })
    },
    resize() {
      refresh()
    },
    destroy() {
      unbindTrackpadZoom()
      themeObserver.disconnect()
      padMarker?.remove()
      starlinkMarker?.remove()
      map.remove()
    },
  }
}
