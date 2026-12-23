import { distanceAlongTrailKm, loadLiveTrail } from './trail.js'
import { createMap } from './map.js'
import {
  getMeta,
  loadTrack,
  setActualLiftoffMs,
  setLandingMissionTime,
  setPlannedLiftoffMs,
} from './path.js'
import { fetchFlightInfo, flight, flightLabel, flightStorageKey, missionPageUrl } from './flight.js'
import { fetchShipTracker, startTracker } from './tracker.js'
import { renderTimeline, setupTimeline } from './timeline.js'
import { predictPasses } from './passes.js'
import { orbitFixAt, orbitPeriodS, orbitSource, orbitWindow, refreshOrbit, starlinkFixAt } from './orbit.js'
import {
  GPS_TO_UNIX_OFFSET,
  MAX_MISSION_S,
  SPACEX_VEHICLE_TRACKER,
  describeLocation,
  formatAltitudeKm,
  formatDownrange,
  formatLatLon,
  haversineKm,
  formatSignedMissionClock,
  formatSpeedKmh,
  formatUpdateAge,
} from './utils.js'

const THEME_KEY = 'bsz-theme'
const SPACEX_WEBCAST = missionPageUrl
/**
 * YouTube simulcast of the SpaceX webcast (the official player
 * cannot be embedded). Empty until a simulcast link is published; viewers can
 * paste one in the meantime.
 */
/**
 * SpaceX's own webcast is only on X, which cannot be embedded, so the Watch
 * panel defaults to a YouTube simulcast of it. Keyed by flight so a stale
 * stream never shows on the next flight. Muted autoplay is the only kind
 * browsers allow without a click.
 */
/** YouTube streams picked per flight, for flights with no official embed. */
const SIMULCASTS = {}

/**
 * SpaceX's official webcast, embedded the way spacex.com does it (from
 * SpaceX's mission data); else a YouTube stream picked for the flight.
 */
function defaultEmbed(slot = 0) {
  const official = flight.webcastEmbedUrl
  return slot === 0 ? official || youtubeCoverage() : ''
}

/** A YouTube stream picked for the flight, if any. */
function youtubeCoverage() {
  const video = SIMULCASTS[flight.flight]
  return video
    ? `https://www.youtube-nocookie.com/embed/${video}?rel=0&modestbranding=1&autoplay=1&mute=1&playsinline=1`
    : ''
}
/** Open the Watch panel by itself from webcast start until well after liftoff. */
const AUTO_OPEN_FROM_S = -50 * 60
const AUTO_OPEN_UNTIL_S = 2 * 3600
const LIVESTREAM_DISMISSED_KEY = 'bsz-livestream-dismissed'
const RESTORE_KEY = 'bsz-restore-view'
let restoreView = () => {}
let reloadScheduled = false

/**
 * Reload for a new deploy after a random 0-45 s, so open pages do not all
 * reload at the same moment; keep Fullscreen / the open stream.
 */
function scheduleReload() {
  if (reloadScheduled) return
  reloadScheduled = true
  setTimeout(() => {
    try {
      sessionStorage.setItem(
        RESTORE_KEY,
        JSON.stringify({
          monitor: document.querySelector('.app')?.classList.contains('monitor') ?? false,
          watch: !(document.querySelector('.livestream')?.hidden ?? true),
        }),
      )
    } catch {
      /* ignore */
    }
    window.location.reload()
  }, Math.random() * 45_000)
}
let openLivestream = null
let livestreamWindow = 'launch'
const LIVESTREAM_KEY = 'bsz-livestream-urls'
/**
 * Movement off the pad, not the planned clock. SpaceX mission_time already
 * ticks while the ship is sitting at Starbase, so T+ starts only after we
 * see the ship leave.
 */
const MOVE_ALT_M = 200
const MOVE_SPEED_MS = 10
const MOVE_RANGE_KM = 0.15
const LIFTOFF_AT_KEY = flightStorageKey('liftoff-ms')
const LANDED_ELAPSED_KEY = flightStorageKey('landed-elapsed-s')
const ALTITUDE_ZERO_KEY = flightStorageKey('altitude-zero-s')
let liftoffAtMs = readLiftoffAt()
let liftoffConfirmed = liftoffAtMs != null
let sawOnPad = false
let moveStreak = 0
let firstMoveAtMs = null
let lastSampleKey = null
let samplesSeen = 0
let seenFlying = false
let landedElapsedSeconds = readLandedElapsed()
let altitudeZeroElapsedSeconds = readAltitudeZero()
let clockStopped = false

function readAltitudeZero() {
  try {
    const n = Number(localStorage.getItem(ALTITUDE_ZERO_KEY))
    return Number.isFinite(n) && n > 30 ? n : null
  } catch {
    return null
  }
}

function rememberAltitudeZero(seconds) {
  if (!(seconds > 30) || seconds > MAX_MISSION_S) return
  if (
    altitudeZeroElapsedSeconds != null &&
    seconds >= altitudeZeroElapsedSeconds - 0.5
  ) {
    return
  }
  altitudeZeroElapsedSeconds = seconds
  try {
    localStorage.setItem(ALTITUDE_ZERO_KEY, String(seconds))
  } catch {
    /* ignore */
  }
}

function readLandedElapsed() {
  try {
    const n = Number(localStorage.getItem(LANDED_ELAPSED_KEY))
    return Number.isFinite(n) && n > 30 ? n : null
  } catch {
    return null
  }
}

function rememberLandedElapsed(seconds, fromTrail) {
  if (!(seconds > 30) || seconds > MAX_MISSION_S) return
  if (fromTrail) {
    if (
      landedElapsedSeconds != null &&
      seconds >= landedElapsedSeconds - 0.5
    ) {
      return
    }
    landedElapsedSeconds = seconds
    try {
      localStorage.setItem(LANDED_ELAPSED_KEY, String(seconds))
    } catch {
      /* ignore */
    }
    return
  }
  if (landedElapsedSeconds != null) return
  landedElapsedSeconds = seconds
}

function readLiftoffAt() {
  try {
    const n = Number(sessionStorage.getItem(LIFTOFF_AT_KEY))
    return Number.isFinite(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

function getTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
}

function setTheme(theme) {
  document.documentElement.dataset.theme = theme
  try {
    localStorage.setItem(THEME_KEY, theme)
  } catch {
    /* ignore */
  }
  const monitorThemeBtn = document.querySelector('.monitor-theme')
  if (monitorThemeBtn) monitorThemeBtn.textContent = theme === 'dark' ? 'Light' : 'Dark'
  const btn = document.querySelector('.theme-toggle')
  if (btn) {
    btn.textContent = theme === 'dark' ? 'Light' : 'Dark'
    btn.setAttribute('aria-pressed', String(theme === 'dark'))
    btn.setAttribute(
      'aria-label',
      theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode',
    )
  }
}

/** Beyond Stage Zero logo, as on beyondstagezero.com. */
const BSZ_LOGO = `<span class="brand-logo"><svg class="brand-logo-mark" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" aria-hidden="true"><circle cx="25.6" cy="60" r="18" fill="currentColor"></circle><path d="M45.1 23 L55.1 23 L55.1 97 L45.1 97" fill="none" stroke="currentColor" stroke-width="9"></path><line x1="70.7" y1="82" x2="90.7" y2="38" stroke="currentColor" stroke-width="9"></line><line x1="88.3" y1="82" x2="108.3" y2="38" stroke="currentColor" stroke-width="9"></line></svg><span class="brand-logo-text">Beyond <span class="brand-logo-bracket"><span class="brand-logo-bracket-mark">[</span>Stage Zero<span class="brand-logo-bracket-mark">]</span></span></span></span>`

function renderShell(root) {
  root.innerHTML = `
    <div class="app">
      <header class="topbar">
        <div class="topbar-inner">
          <a class="powered-by" href="https://www.beyondstagezero.com/">
            <span class="brand-mark" aria-hidden="true"></span>
            Powered by Beyond Stage Zero
          </a>
          <div class="topbar-metrics">
            <p class="mission-clock" data-phase="prelaunch" aria-live="polite">T- —</p>
            <div class="topbar-metric since-landing" hidden>
              <span class="topbar-metric-label">Since landing</span>
              <span class="topbar-metric-value" data-live="since-landing">0:00:00</span>
            </div>
            <div class="topbar-metric">
              <span class="topbar-metric-label">Altitude</span>
              <span class="topbar-metric-value" data-live="altitude">— <span>km</span></span>
            </div>
            <div class="topbar-metric">
              <span class="topbar-metric-label">Speed</span>
              <span class="topbar-metric-value" data-live="speed">— <span>km/h</span></span>
            </div>
            <p class="status-line" data-state="loading">Updated —</p>
            ${
              flight.webcastUrl
                ? `<a class="monitor-x" href="${flight.webcastUrl}" target="_blank" rel="noreferrer" hidden>SpaceX on X ↗</a>`
                : ''
            }
            <label class="monitor-stream" hidden>
              <span class="visually-hidden">Stream</span>
              <select aria-label="Choose a stream"></select>
            </label>
            <button type="button" class="monitor-theme" hidden aria-label="Switch theme">Dark</button>
            <button type="button" class="monitor-exit" hidden title="Exit Fullscreen (Esc)">Exit</button>
          </div>
        </div>
      </header>
      <header class="masthead">
        <div class="masthead-inner">
          <div class="masthead-brand-block">
            <h1 class="masthead-title">
              Live Starship Tracking
              <span class="masthead-title-meta">${flightLabel}</span>
            </h1>
            <p class="masthead-sub">
              Live location from SpaceX's public vehicle tracker.
            </p>
          </div>
          <div class="masthead-side">
          <p class="liftoff-target" hidden></p>
          <p class="estimate-note" hidden></p>
          <p class="next-event" aria-live="off" hidden></p>
          <div class="masthead-actions">
            <button type="button" class="monitor-toggle" aria-describedby="fullscreen-hint" title="One-screen monitoring display: stream, map and flight timeline (F)">
              <svg class="monitor-toggle-icon" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="square"/>
              </svg>
              Fullscreen
            </button>
            <button type="button" class="watch-toggle" aria-expanded="false" aria-controls="livestream">
              Watch
            </button>
            <button type="button" class="theme-toggle">Dark</button>
            <button type="button" class="install-toggle" hidden aria-haspopup="dialog">
              <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M8 1.5v8m0 0L4.8 6.3M8 9.5l3.2-3.2M2.5 11v2.5h11V11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="square"/></svg>
              Install app
            </button>
            ${
              flight.webcastUrl
                ? `<a class="masthead-link" href="${flight.webcastUrl}" target="_blank" rel="noreferrer">SpaceX webcast</a>`
                : ''
            }
            <a class="masthead-link" href="${SPACEX_VEHICLE_TRACKER}" target="_blank" rel="noreferrer">
              SpaceX tracker
            </a>
          </div>
          <div class="install-help" role="dialog" aria-label="Install the app" hidden>
            <p class="install-help-text"></p>
            <button type="button" class="install-help-close">Got it</button>
          </div>
          <p class="fullscreen-hint" id="fullscreen-hint">Best way to use the site: stream, map, and timeline on one screen.</p>
          </div>
        </div>
      </header>

      <section class="section summary" aria-label="Flight summary" hidden>
        <div class="section-inner">
          <div class="summary-head">
            <h2>${flightLabel ? `${escapeHtml(flightLabel)} summary` : 'Flight summary'}</h2>
            <p class="summary-outcome"></p>
          </div>
          <dl class="summary-grid"></dl>
          <p class="summary-note">From SpaceX's live tracker and the ship's published orbit, as recorded by this tracker. Distances and speeds are approximate.</p>
        </div>
      </section>

      <div class="stage">
      <section class="livestream" id="livestream" aria-label="Livestreams" hidden>
        <div class="livestream-inner">
          <div class="livestream-head">
            <div>
              <h2>Livestreams</h2>
              <p>
                ${
                  flight.webcastEmbedUrl
                    ? "SpaceX's official webcast."
                    : "Live coverage."
                }
                <a href="${flight.webcastUrl || SPACEX_WEBCAST}" target="_blank" rel="noreferrer">Open SpaceX's webcast on X ↗</a>.
                Pick another stream below, or paste a YouTube or Twitch link.
              </p>
              <div class="stream-choices" role="group" aria-label="Choose a stream"></div>
            </div>
            <button type="button" class="livestream-close">Close</button>
          </div>
          <div class="livestream-grid">
            ${[0]
              .map(
                (slot) => `
            <div class="livestream-slot" data-slot="${slot}">
              <form class="livestream-form">
                <label class="visually-hidden" for="livestream-url-${slot}">Stream ${slot + 1} link</label>
                <input
                  id="livestream-url-${slot}"
                  type="url"
                  inputmode="url"
                  placeholder="Paste a YouTube or Twitch link"
                  autocomplete="off"
                  spellcheck="false"
                />
                <button type="submit">Play</button>
                ${
                  slot === 0
                    ? `<button type="button" class="livestream-reset">${flightLabel || 'Reset'}</button>`
                    : '<button type="button" class="livestream-clear">Clear</button>'
                }
              </form>
              <p class="livestream-note" hidden></p>
              <div class="livestream-frame">
                <iframe
                  title="Livestream ${slot + 1}"
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                  allowfullscreen
                  referrerpolicy="strict-origin-when-cross-origin"
                ></iframe>
              </div>
            </div>`,
              )
              .join('')}
          </div>
        </div>
      </section>

      <section class="map-section" aria-label="Starship ${flightLabel} map">
        <div class="map-skeleton"><p>Acquiring telemetry…</p></div>
      </section>
      </div>

      <div class="lower">
      <section class="section timeline" aria-label="Flight timeline" hidden>
        <div class="section-inner">
          <div class="timeline-head">
            <h2>Flight timeline</h2>
            <p class="timeline-source">From SpaceX · all times approximate</p>
            <p class="next-event next-event--monitor" aria-live="off" hidden></p>
          </div>
          <ol class="timeline-list"></ol>
        </div>
      </section>

      <section class="section telemetry" aria-label="Starship telemetry" hidden>
        <div class="section-inner">
          <div class="telemetry-head">
            <div>
              <h2>Last known fix</h2>
              <p class="telemetry-place"></p>
            </div>
          </div>
          <dl class="telemetry-grid"></dl>
          <div class="compare" hidden>
            <h3>Ship vs Starlink satellites</h3>
            <p class="compare-note" data-compare="compare-note"></p>
            <table class="compare-table">
              <thead><tr><th></th><th data-compare="ship-name">Ship</th><th data-compare="sat-name">Starlinks</th><th>Difference</th></tr></thead>
              <tbody>
                <tr>
                  <th>Altitude</th>
                  <td data-compare="ship-alt" data-label="Ship"></td>
                  <td data-compare="sat-alt" data-label="Starlinks"></td>
                  <td data-compare="d-alt" data-label="Difference"></td>
                </tr>
                <tr>
                  <th>Speed</th>
                  <td data-compare="ship-spd" data-label="Ship"></td>
                  <td data-compare="sat-spd" data-label="Starlinks"></td>
                  <td data-compare="d-spd" data-label="Difference"></td>
                </tr>
                <tr><th>Distance apart</th><td colspan="3" data-compare="sep"></td></tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>
      </div>

      <section class="section passes-section" aria-label="When the ship passes over a place">
        <div class="section-inner passes">
          <div class="passes-head">
            <div>
              <h2>When will it pass over?</h2>
              <p class="passes-intro">Choose a place to see when the ship next passes over it before it comes home.</p>
            </div>
            <div class="passes-controls">
              <div class="passes-actions">
                <button type="button" data-passes="locate">Use my location</button>
                <button type="button" data-passes="pick" aria-pressed="false">Pick on map</button>
              </div>
              <p class="passes-place" hidden></p>
            </div>
          </div>
          <ol class="passes-list"></ol>
          <p class="passes-foot" hidden>From SpaceX's published orbit, so times are approximate (about a minute). Height is degrees above the horizon (90° is straight overhead). Visible means the ship is in sunlight while it's dark where you are.</p>
        </div>
      </section>

      <footer class="footer">
        <div class="footer-inner">
          <div class="footer-about">
            <a class="nav-brand" href="https://www.beyondstagezero.com/" aria-label="Beyond Stage Zero home">
              ${BSZ_LOGO}
            </a>
            <p>
              An unofficial live tracker for SpaceX Starship, built by Beyond Stage Zero
              from SpaceX's public telemetry.
            </p>
          </div>
          <nav class="footer-links" aria-label="Beyond Stage Zero">
            <a href="https://www.beyondstagezero.com/">Beyond Stage Zero</a>
            <a href="https://www.beyondstagezero.com/missions">Missions</a>
            <a href="https://www.beyondstagezero.com/support">Support us</a>
          </nav>
        </div>
        <div class="footer-bottom">
          <span>© ${new Date().getFullYear()} Beyond Stage Zero</span>
          <span>Unofficial · SpaceX public telemetry</span>
        </div>
      </footer>
    </div>
  `

  setupTimeline(flight.timeline)

  document.querySelector('.theme-toggle').addEventListener('click', () => {
    setTheme(getTheme() === 'dark' ? 'light' : 'dark')
  })
  setTheme(getTheme())

  const watchBtn = document.querySelector('.watch-toggle')
  const livestream = document.querySelector('.livestream')
  const slots = [...livestream.querySelectorAll('.livestream-slot')]

  const savedStreams = loadSavedStreams()
  slots.forEach((slot, index) => {
    const input = slot.querySelector('input')
    if (savedStreams[index]) input.value = savedStreams[index]
  })

  const rememberStreams = () => {
    const urls = slots.map((slot) => slot.querySelector('input').value.trim())
    try {
      localStorage.setItem(LIVESTREAM_KEY, JSON.stringify(urls))
    } catch {
      /* ignore */
    }
  }

  const showSlotNote = (slot, message) => {
    const note = slot.querySelector('.livestream-note')
    if (!message) {
      note.hidden = true
      note.textContent = ''
      return
    }
    note.hidden = false
    note.textContent = message
  }

  const playSlot = (slot, embed) => {
    slot.querySelector('iframe').src = embed || 'about:blank'
    showSlotNote(slot, '')
  }

  // Stream picker: SpaceX's webcast plus live Starship coverage found on
  // YouTube (/api/streams). The choice is remembered for this flight.
  const CHOICE_KEY = flightStorageKey('stream-choice')
  const choicesEl = livestream.querySelector('.stream-choices')
  const monitorSelect = document.querySelector('.monitor-stream select')
  let liveStreams = []
  let choice = (() => {
    try {
      return localStorage.getItem(CHOICE_KEY) || ''
    } catch {
      return ''
    }
  })()
  const ytEmbed = (id) =>
    `https://www.youtube-nocookie.com/embed/${encodeURIComponent(id)}?rel=0&modestbranding=1&autoplay=1&mute=1&playsinline=1`
  const streamOptions = () => {
    const opts = []
    if (flight.webcastEmbedUrl) opts.push({ key: 'spacex', label: 'SpaceX', title: "SpaceX's official webcast", embed: flight.webcastEmbedUrl })
    const seen = {}
    for (const st of liveStreams) {
      seen[st.channel] = (seen[st.channel] || 0) + 1
      const base = st.allDay ? `${st.channel} · pad cam` : st.channel
      opts.push({
        key: st.id,
        label: seen[st.channel] > 1 && !st.allDay ? `${base} ${seen[st.channel]}` : base,
        title: `${st.title}${st.viewers ? ` (${st.viewers.toLocaleString()} watching)` : ''}`,
        embed: ytEmbed(st.id),
      })
    }
    return opts
  }
  const currentKey = () => {
    const custom = slots[0].querySelector('input').value.trim()
    if (custom) return 'custom'
    const listed = streamOptions().some((o) => o.key === choice)
    return (listed && choice) || (flight.webcastEmbedUrl ? 'spacex' : liveStreams[0]?.id || '')
  }
  const renderChoices = () => {
    const opts = streamOptions()
    const active = currentKey()
    choicesEl.innerHTML = opts
      .map(
        (o) =>
          `<button type="button" data-stream="${escapeHtml(o.key)}" aria-pressed="${o.key === active}" title="${escapeHtml(o.title)}">${escapeHtml(o.label)}</button>`,
      )
      .join('')
    choicesEl.hidden = opts.length < 2
    if (monitorSelect) {
      monitorSelect.innerHTML =
        opts.map((o) => `<option value="${escapeHtml(o.key)}">${escapeHtml(o.label)}</option>`).join('') +
        (active === 'custom' ? '<option value="custom">Your link</option>' : '')
      monitorSelect.value = active
      monitorSelect.closest('.monitor-stream').classList.toggle('single', opts.length < 2)
    }
  }
  const pickStream = (key) => {
    const opt = streamOptions().find((o) => o.key === key)
    if (!opt) return
    choice = key
    try {
      localStorage.setItem(CHOICE_KEY, key)
    } catch {
      /* ignore */
    }
    slots[0].querySelector('input').value = ''
    rememberStreams()
    playSlot(slots[0], opt.embed)
    renderChoices()
  }
  choicesEl.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-stream]')
    if (btn) pickStream(btn.dataset.stream)
  })
  monitorSelect?.addEventListener('change', () => {
    if (monitorSelect.value !== 'custom') pickStream(monitorSelect.value)
  })
  let streamsLoadedAt = 0
  let streamsKnown = false
  const forgetChoice = () => {
    choice = ''
    try {
      localStorage.removeItem(CHOICE_KEY)
    } catch {
      /* ignore */
    }
  }
  const loadStreams = async () => {
    if (Date.now() - streamsLoadedAt < 4 * 60_000) return
    streamsLoadedAt = Date.now()
    try {
      const res = await fetch('/api/streams')
      if (res.ok) {
        const body = await res.json()
        if (Array.isArray(body?.streams)) liveStreams = body.streams
      }
    } catch {
      /* keep the last list */
    }
    streamsKnown = true
    // A stream picked earlier that is no longer live: back to SpaceX's
    // webcast (or whatever plays by default).
    const slot0 = slots[0]
    const frame0 = slot0.querySelector('iframe')
    const custom = slot0.querySelector('input').value.trim()
    if (choice && choice !== 'spacex' && !liveStreams.some((st) => st.id === choice)) {
      const src = frame0.getAttribute('src') || ''
      const replace = src.includes(choice) || !src || src === 'about:blank'
      forgetChoice()
      if (!livestream.hidden && !custom && replace && defaultEmbed(0)) playSlot(slot0, defaultEmbed(0))
    }
    // A picked stream still live, waiting for this list to start.
    if (!livestream.hidden && !custom && choice && choice !== 'spacex') {
      const src0 = frame0.getAttribute('src')
      if (!src0 || src0 === 'about:blank') playSlot(slot0, ytEmbed(choice))
    }
    renderChoices()
    // No official webcast to show: start the most-watched live stream.
    const frame = slots[0].querySelector('iframe')
    const src = frame.getAttribute('src')
    if (!livestream.hidden && (!src || src === 'about:blank') && !slots[0].querySelector('input').value.trim()) {
      const first = streamOptions()[0]
      if (first) {
        playSlot(slots[0], first.embed)
        renderChoices()
      }
    }
  }
  renderChoices()
  // Refresh the list now and then while the panel is open.
  setInterval(() => {
    if (!livestream.hidden && !document.hidden) void loadStreams()
  }, 5 * 60_000)

  const startSlots = () => {
    void loadStreams()
    slots.forEach((slot, index) => {
      const frame = slot.querySelector('iframe')
      const assigned = frame.getAttribute('src')
      if (assigned && assigned !== 'about:blank') return
      const raw = slot.querySelector('input').value.trim()
      const custom = embedFromLivestreamUrl(raw)
      if (custom) {
        playSlot(slot, custom)
        return
      }
      if (raw) {
        showSlotNote(slot, 'That link can’t be embedded. Use a YouTube or Twitch URL.')
        return
      }
      // A YouTube pick plays only once the live list confirms it is still on.
      if (index === 0 && choice && choice !== 'spacex' && !streamsKnown) return
      const picked = index === 0 && choice ? streamOptions().find((o) => o.key === choice) : null
      const fallback = picked?.embed || defaultEmbed(index)
      if (fallback) playSlot(slot, fallback)
      else showSlotNote(slot, 'No webcast published yet. Paste a YouTube or Twitch link to watch one.')
    })
  }

  const appEl = document.querySelector('.app')
  const setLivestreamOpen = (open) => {
    livestream.hidden = !open
    // Wide screens show the stream and the map side by side (see .watching).
    document.querySelector('.app')?.classList.toggle('watching', open)
    watchBtn.setAttribute('aria-expanded', String(open))
    watchBtn.classList.toggle('active', open)
    if (open) startSlots()
    requestAnimationFrame(() => window.dispatchEvent(new Event('resize')))
  }

  // After an automatic reload for a new deploy, put the viewer back where
  // they were (browser fullscreen itself needs a click, so only the layout).
  restoreView = () => {
    let saved = null
    try {
      saved = JSON.parse(sessionStorage.getItem(RESTORE_KEY) || 'null')
      sessionStorage.removeItem(RESTORE_KEY)
    } catch {
      saved = null
    }
    if (!saved) {
      // App icon shortcuts (and links) can open straight into a view.
      const view = new URLSearchParams(window.location.search).get('view')
      if (view === 'watch' && livestream.hidden) setLivestreamOpen(true)
      if (view === 'fullscreen') document.querySelector('.monitor-toggle')?.click()
      return
    }
    if (saved.watch && livestream.hidden) setLivestreamOpen(true)
    if (saved.monitor) document.querySelector('.monitor-toggle')?.click()
  }

  // Fullscreen monitoring display: stream + map side by side, flight
  // timeline along the bottom, no page scrolling.
  const monitorExit = document.querySelector('.monitor-exit')
  const relayout = () =>
    requestAnimationFrame(() => {
      syncTopbar()
      window.dispatchEvent(new Event('resize'))
    })
  // Keep the screen awake while monitoring (where the browser allows).
  let wakeLock = null
  const holdWakeLock = async () => {
    try {
      if (!appEl.classList.contains('monitor') || wakeLock || !navigator.wakeLock) return
      wakeLock = await navigator.wakeLock.request('screen')
      wakeLock.addEventListener?.('release', () => {
        wakeLock = null
      })
    } catch {
      wakeLock = null
    }
  }
  const dropWakeLock = () => {
    try {
      wakeLock?.release?.()
    } catch {
      /* ignore */
    }
    wakeLock = null
  }
  // The browser drops the lock when the tab is hidden; take it back.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void holdWakeLock()
  })

  // Hide the mouse cursor after 3 s without movement while monitoring.
  let idleTimer = null
  const wakeCursor = () => {
    appEl.classList.remove('monitor-idle')
    clearTimeout(idleTimer)
    if (appEl.classList.contains('monitor')) {
      idleTimer = setTimeout(() => appEl.classList.add('monitor-idle'), 3000)
    }
  }
  for (const ev of ['mousemove', 'mousedown', 'keydown', 'touchstart', 'wheel']) {
    document.addEventListener(ev, wakeCursor, { passive: true })
  }

  const monitorTheme = document.querySelector('.monitor-theme')
  monitorTheme?.addEventListener('click', () => setTheme(getTheme() === 'dark' ? 'light' : 'dark'))

  const enterMonitor = async () => {
    if (appEl.classList.contains('monitor')) return
    appEl.classList.add('monitor')
    document.documentElement.classList.add('monitoring')
    monitorExit.hidden = false
    if (monitorTheme) monitorTheme.hidden = false
    void holdWakeLock()
    wakeCursor()
    document.querySelector('.monitor-x')?.removeAttribute('hidden')
    document.querySelector('.monitor-stream')?.removeAttribute('hidden')
    if (livestream.hidden) setLivestreamOpen(true)
    window.scrollTo(0, 0)
    try {
      if (document.fullscreenEnabled && !document.fullscreenElement) {
        await document.documentElement.requestFullscreen({ navigationUI: 'hide' })
      }
    } catch {
      /* not allowed (e.g. iPhone): the one-screen layout still applies */
    }
    relayout()
  }
  const exitMonitor = () => {
    if (!appEl.classList.contains('monitor')) return
    appEl.classList.remove('monitor', 'monitor-idle')
    document.documentElement.classList.remove('monitoring')
    monitorExit.hidden = true
    if (monitorTheme) monitorTheme.hidden = true
    clearTimeout(idleTimer)
    dropWakeLock()
    document.querySelector('.monitor-x')?.setAttribute('hidden', '')
    document.querySelector('.monitor-stream')?.setAttribute('hidden', '')
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {})
    relayout()
  }
  document.querySelector('.monitor-toggle').addEventListener('click', () => void enterMonitor())
  monitorExit.addEventListener('click', exitMonitor)
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement) exitMonitor()
    else relayout()
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      exitMonitor()
      return
    }
    // F toggles Fullscreen (not while typing, or with modifier keys).
    const typing = e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable]')
    if ((e.key === 'f' || e.key === 'F') && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      if (appEl.classList.contains('monitor')) exitMonitor()
      else void enterMonitor()
    }
  })
  const rememberDismissed = () => {
    try {
      sessionStorage.setItem(`${LIVESTREAM_DISMISSED_KEY}-${livestreamWindow}`, '1')
    } catch {
      /* ignore */
    }
  }
  watchBtn.addEventListener('click', () => {
    const open = livestream.hidden
    if (!open) rememberDismissed()
    setLivestreamOpen(open)
    // Phones stack the stream below the header: bring it into view.
    if (open && window.matchMedia('(max-width: 720px)').matches) {
      requestAnimationFrame(() => livestream.scrollIntoView({ behavior: 'smooth', block: 'start' }))
    }
  })
  livestream.querySelector('.livestream-close').addEventListener('click', () => {
    rememberDismissed()
    setLivestreamOpen(false)
  })
  openLivestream = () => {
    if (livestream.hidden) setLivestreamOpen(true)
  }
  slots.forEach((slot) => {
    slot.querySelector('form').addEventListener('submit', (event) => {
      event.preventDefault()
      const raw = slot.querySelector('input').value.trim()
      const embed = embedFromLivestreamUrl(raw)
      if (!embed) {
        showSlotNote(slot, 'That link can’t be embedded. Use a YouTube or Twitch URL.')
        return
      }
      playSlot(slot, embed)
      rememberStreams()
      renderChoices()
    })
    slot.querySelector('.livestream-reset')?.addEventListener('click', () => {
      if (flight.webcastEmbedUrl) {
        pickStream('spacex')
        return
      }
      slot.querySelector('input').value = ''
      playSlot(slot, defaultEmbed(0))
      rememberStreams()
    })
    slot.querySelector('.livestream-clear')?.addEventListener('click', () => {
      slot.querySelector('input').value = ''
      playSlot(slot, '')
      rememberStreams()
    })
  })

  const topbar = document.querySelector('.topbar')
  const syncTopbar = () => {
    document.documentElement.style.setProperty('--topbar-h', `${topbar.offsetHeight}px`)
  }
  syncTopbar()
  // The bar changes height after web fonts and live readouts arrive (and
  // wraps on phones); keep the page offset in step so it never covers content.
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => syncTopbar()).observe(topbar)
  }
  document.fonts?.ready?.then(syncTopbar).catch(() => {})
  window.addEventListener('resize', () => {
    syncTopbar()
  })
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

function loadSavedStreams() {
  try {
    const raw = localStorage.getItem(LIVESTREAM_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) return [parsed[0] || '', parsed[1] || '']
    }
    const legacy = localStorage.getItem('bsz-livestream-url')
    return legacy ? [legacy, ''] : ['', '']
  } catch {
    return ['', '']
  }
}

function youtubeEmbed(id) {
  if (!/^[\w-]{6,}$/.test(id)) return null
  return `https://www.youtube-nocookie.com/embed/${encodeURIComponent(id)}?rel=0&modestbranding=1`
}

/** Turn a pasted YouTube or Twitch link into an embeddable player URL. */
function embedFromLivestreamUrl(raw) {
  if (!raw || !raw.trim()) return null
  let url
  try {
    url = new URL(raw.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  const host = url.hostname.replace(/^www\./, '').replace(/^m\./, '')

  if (host === 'youtu.be') {
    const id = url.pathname.split('/').filter(Boolean)[0]
    return id ? youtubeEmbed(id) : null
  }
  if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (url.pathname === '/watch') return youtubeEmbed(url.searchParams.get('v') || '')
    const match = url.pathname.match(/^\/(?:live|embed|shorts)\/([^/?]+)/)
    if (match) return youtubeEmbed(match[1])
    return null
  }
  if (host === 'twitch.tv' || host === 'player.twitch.tv') {
    const parent = encodeURIComponent(window.location.hostname)
    const channelParam = url.searchParams.get('channel')
    if (channelParam) {
      return `https://player.twitch.tv/?channel=${encodeURIComponent(channelParam)}&parent=${parent}`
    }
    const videoParam = url.searchParams.get('video')
    if (videoParam) {
      return `https://player.twitch.tv/?video=${encodeURIComponent(videoParam)}&parent=${parent}`
    }
    const video = url.pathname.match(/^\/videos\/(\d+)/)
    if (video) return `https://player.twitch.tv/?video=${video[1]}&parent=${parent}`
    const channel = url.pathname.split('/').filter(Boolean)[0]
    if (
      channel &&
      !['directory', 'downloads', 'settings', 'subscriptions', 'wallet'].includes(channel)
    ) {
      return `https://player.twitch.tv/?channel=${encodeURIComponent(channel)}&parent=${parent}`
    }
  }
  return null
}

function sampleKey(state) {
  const current = state?.ship?.current
  if (!current) return null
  return [current.gps_time, current.altitude, current.speed, current.latitude, current.longitude].join('|')
}

/** True once the live fix is no longer pad GPS noise. */
function startedToMove(state) {
  const current = state?.ship?.current
  if (!current) return false
  const { altitude, speed, latitude, longitude } = current
  if (Number.isFinite(speed) && speed >= MOVE_SPEED_MS) return true
  if (
    Number.isFinite(altitude) &&
    altitude >= MOVE_ALT_M &&
    altitude < 600_000
  ) {
    return true
  }
  if (Number.isFinite(latitude) && Number.isFinite(longitude)) {
    const pad = getMeta().launchPad
    if (haversineKm(pad.lat, pad.lon, latitude, longitude) >= MOVE_RANGE_KM) {
      return true
    }
  }
  return false
}

function clearStoredLiftoff() {
  liftoffAtMs = null
  liftoffConfirmed = false
  try {
    sessionStorage.removeItem(LIFTOFF_AT_KEY)
  } catch {
    /* ignore */
  }
}

function confirmLiftoff(atMs) {
  liftoffAtMs = atMs
  liftoffConfirmed = true
  try {
    sessionStorage.setItem(LIFTOFF_AT_KEY, String(atMs))
  } catch {
    /* ignore */
  }
}

/**
 * Liftoff implied by SpaceX mission_time. On the pad that field has already
 * been ticking for hours, so it only counts once the ship is clearly flying
 * and the result sits near the planned T-0.
 */
function officialLiftoffMs(state) {
  if (!clearlyAirborne(state)) return null
  const current = state.ship.current
  const mission = current.mission_time
  const gps = current.gps_time
  if (!Number.isFinite(mission) || !Number.isFinite(gps)) return null
  if (mission < 1 || mission > MAX_MISSION_S) return null
  const fixMs = (gps + GPS_TO_UNIX_OFFSET) * 1000
  const liftoff = fixMs - mission * 1000
  if (liftoff > fixMs || fixMs - liftoff > MAX_MISSION_S * 1000) return null
  const planned = getMeta().plannedLiftoffMs
  // A sanity check on SpaceX's clock, loose enough for a liftoff anywhere
  // in a long launch window.
  if (typeof planned === 'number' && Math.abs(liftoff - planned) > 3 * 3600 * 1000) {
    return null
  }
  return liftoff
}

function clearlyAirborne(state) {
  const current = state?.ship?.current
  if (!current) return false
  if (
    Number.isFinite(current.altitude) &&
    current.altitude >= 2000 &&
    current.altitude < 600_000
  ) {
    return true
  }
  if (Number.isFinite(current.latitude) && Number.isFinite(current.longitude)) {
    const pad = getMeta().launchPad
    if (haversineKm(pad.lat, pad.lon, current.latitude, current.longitude) >= 5) {
      return true
    }
  }
  return false
}

/**
 * Watch live fixes. T+ starts only after two moving samples, and only if we
 * already saw the ship sitting on the pad. A page opened mid-flight uses
 * SpaceX mission elapsed time instead of the planned clock.
 */
function observePad(state, nowMs) {
  const key = sampleKey(state)
  if (!state?.ship?.current || key == null || key === lastSampleKey) return
  lastSampleKey = key
  samplesSeen += 1
  const moving = startedToMove(state)

  if (samplesSeen === 1 && !moving) {
    sawOnPad = true
    clearStoredLiftoff()
    return
  }
  if (liftoffConfirmed) return
  if (!moving) {
    sawOnPad = true
    moveStreak = 0
    firstMoveAtMs = null
    return
  }
  if (!sawOnPad) return
  if (moveStreak === 0) firstMoveAtMs = nowMs
  moveStreak += 1
  if (moveStreak >= 2) confirmLiftoff(firstMoveAtMs ?? nowMs)
}

/** Still on the countdown, including a frozen T- 0:00:00 after the planned time. */
let countdownPaused = flight.paused === true

/**
 * SpaceX does not always publish live Starship telemetry (Flight 15 has its
 * vehicle tracker switched off). With no telemetry at all, an unpaused T-0
 * that passed more than 2 minutes ago means the launch happened: SpaceX moves
 * T-0 or pauses the countdown for holds. Count T+ from SpaceX's T-0.
 */
function launchedPerSpaceXClock(state) {
  if (state?.ship?.current || countdownPaused) return false
  // Only the window's opening, not a set T-0: wait to see the ship move.
  if (flight.liftoffConfirmed === false) return false
  const planned = getMeta().plannedLiftoffMs
  return typeof planned === 'number' && Date.now() - planned > 120_000
}

/**
 * The time the countdown runs to, in the viewer's time zone. Before SpaceX
 * sets T-0 this is the launch window's opening, so say it is provisional.
 */
let lastLiftoffTarget = null
function renderLiftoffTarget(state, nowMs) {
  const el = document.querySelector('.liftoff-target')
  if (!el) return
  let planned = null
  try {
    planned = getMeta().plannedLiftoffMs
  } catch {
    planned = null
  }
  let text = ''
  if (Number.isFinite(planned) && holdingCountdown(state) && nowMs < planned + 3600_000) {
    const when = new Date(planned).toLocaleString(undefined, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    })
    text =
      flight.liftoffConfirmed === false
        ? `Launch window opens <strong>${escapeHtml(when)}</strong> · time not yet confirmed by SpaceX`
        : `Liftoff target <strong>${escapeHtml(when)}</strong>`
  }
  if (text === lastLiftoffTarget) return
  lastLiftoffTarget = text
  el.innerHTML = text
  el.hidden = !text
}

function holdingCountdown(state) {
  // Stopped at landing: after a tower catch the ship is back on the pad, but
  // the flight has happened.
  if (clockStopped) return false
  if (launchedPerSpaceXClock(state)) return false
  if (officialLiftoffMs(state) != null) return false
  if (liftoffConfirmed) return false
  if (startedToMove(state) && !sawOnPad && samplesSeen > 0) return false
  return true
}

/**
 * Seconds from liftoff: negative before launch (T-), zero while held, positive after (T+).
 */
function downrangeFromPadKm(current) {
  if (!Number.isFinite(current?.latitude) || !Number.isFinite(current?.longitude)) {
    return null
  }
  try {
    const pad = getMeta().launchPad
    return haversineKm(pad.lat, pad.lon, current.latitude, current.longitude)
  } catch {
    return null
  }
}

/**
 * After liftoff, freeze T+ once the readouts are both 0. On the pad those
 * readouts are already 0, so a ship still at Starbase does not stop the clock.
 */
function landedClockSeconds(state) {
  const current = state?.ship?.current
  if (!current) return null
  if (
    (Number.isFinite(current.altitude) && current.altitude >= 500) ||
    (Number.isFinite(current.speed) && current.speed > 1)
  ) {
    seenFlying = true
  }
  const rangeKm = downrangeFromPadKm(current)
  const atRest =
    formatAltitudeKm(current.altitude) === '0' &&
    formatSpeedKmh(current.speed) === '0' &&
    Number.isFinite(rangeKm) &&
    (rangeKm >= 5 || caughtBackAtStarbase(state))
  if (!atRest) return null
  if (Number.isFinite(state.altitudeZeroElapsedSeconds)) {
    rememberAltitudeZero(state.altitudeZeroElapsedSeconds)
  }
  if (Number.isFinite(state.landedElapsedSeconds)) {
    rememberLandedElapsed(state.landedElapsedSeconds, true)
  } else if (
    seenFlying &&
    Number.isFinite(current.mission_time) &&
    current.mission_time > 30
  ) {
    rememberLandedElapsed(current.mission_time, false)
  } else if (flownPerSpaceXClock(state)) {
    // Opened after the flight: this browser never saw it fly, so stop the
    // clock at SpaceX's planned landing time.
    rememberLandedElapsed(flight.landingMissionTime, false)
  }
  return landedElapsedSeconds
}

/**
 * SpaceX's own mission clock is past the planned landing, and so is the
 * planned timeline: the flight has happened, even if this browser only ever
 * saw the ship at rest (opened after a catch). Before launch, or after a
 * scrub that moves T-0, neither holds.
 */
function flownPerSpaceXClock(state) {
  const current = state?.ship?.current
  const landing = flight.landingMissionTime
  let planned = null
  try {
    planned = getMeta().plannedLiftoffMs
  } catch {
    planned = null
  }
  if (!current || current.estimated || !Number.isFinite(landing) || typeof planned !== 'number') return false
  return (
    Number.isFinite(current.mission_time) &&
    current.mission_time > landing &&
    current.mission_time < MAX_MISSION_S &&
    Date.now() - planned > landing * 1000
  )
}

/**
 * A tower catch ends the flight at the pad it left from, so "far from the pad"
 * cannot tell landed from not-yet-launched. Count it once the ship has really
 * flown: liftoff more than an hour ago, or the shared track shows it at rest.
 */
function caughtBackAtStarbase(state) {
  let meta
  try {
    meta = getMeta()
  } catch {
    return false
  }
  if (meta.landingFix?.kind !== 'catch') return false
  if (Number.isFinite(state.landedElapsedSeconds)) return true
  if (flownPerSpaceXClock(state)) return true
  const liftoff = liftoffConfirmed ? liftoffAtMs : meta.actualLiftoffMs
  return seenFlying && Number.isFinite(liftoff) && Date.now() - liftoff > 3600 * 1000
}

function missionOffsetSeconds(state, nowMs) {
  observePad(state, nowMs)
  clockStopped = false
  const official = officialLiftoffMs(state)
  if (official != null) {
    setActualLiftoffMs(official)
  }
  const landed = landedClockSeconds(state)
  if (landed != null) {
    clockStopped = true
    return landed
  }
  if (official != null) {
    return Math.max(0, (nowMs - official) / 1000)
  }
  if (liftoffConfirmed && liftoffAtMs != null) {
    return Math.max(0, (nowMs - liftoffAtMs) / 1000)
  }
  const planned = getMeta().plannedLiftoffMs
  if (!holdingCountdown(state)) {
    if (typeof planned !== 'number') return 0
    return Math.max(0, (nowMs - planned) / 1000)
  }
  if (typeof planned !== 'number') return null
  // Hold at T- 0:00:00 once the planned time passes without movement off the pad.
  return Math.min(0, (nowMs - planned) / 1000)
}

function formatDuration(seconds) {
  const total = Math.floor(Math.max(0, seconds))
  const days = Math.floor(total / 86400)
  const h = Math.floor((total % 86400) / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const clock = `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return days > 0 ? `${days}d ${clock}` : clock
}

/** Seconds after the frozen landing mark. Counts up while T+ stays put. */
function secondsSinceLanding(state, nowMs) {
  if (landedElapsedSeconds == null) return null
  let liftoffMs = null
  try {
    const actual = getMeta().actualLiftoffMs
    if (typeof actual === 'number') liftoffMs = actual
  } catch {
    liftoffMs = null
  }
  const current = state?.ship?.current
  // Estimated fixes pin mission time at the catch, so use SpaceX's T-0.
  if (liftoffMs == null && current?.estimated) {
    try {
      const planned = getMeta().plannedLiftoffMs
      if (typeof planned === 'number') liftoffMs = planned
    } catch {
      /* ignore */
    }
  }
  if (
    liftoffMs == null &&
    current &&
    Number.isFinite(current.gps_time) &&
    Number.isFinite(current.mission_time) &&
    current.mission_time > 1
  ) {
    liftoffMs = (current.gps_time - current.mission_time + GPS_TO_UNIX_OFFSET) * 1000
  }
  if (liftoffMs == null) return null
  return Math.max(0, (nowMs - liftoffMs) / 1000 - landedElapsedSeconds)
}

function renderSinceLanding(state, nowMs, landed) {
  const el = document.querySelector('.since-landing')
  const value = document.querySelector('[data-live="since-landing"]')
  if (!el || !value) return
  const since = landed ? secondsSinceLanding(state, nowMs) : null
  if (since == null) {
    el.hidden = true
    return
  }
  el.hidden = false
  value.textContent = formatDuration(since)
  el.setAttribute('aria-label', `Time since Starship landed, ${value.textContent}`)
}

function renderMissionClock(state, nowMs) {
  const el = document.querySelector('.mission-clock')
  if (!el) return
  const offset = missionOffsetSeconds(state, nowMs)
  const launched = !holdingCountdown(state)
  const holding =
    !launched && typeof offset === 'number' && offset === 0
  el.textContent = formatSignedMissionClock(offset ?? 0, launched ? 'T+' : 'T-')
  el.dataset.phase = launched ? 'flight' : 'prelaunch'
  el.dataset.hold = holding ? 'true' : 'false'
  el.dataset.stopped = clockStopped ? 'true' : 'false'
  el.setAttribute(
    'aria-label',
    clockStopped
      ? 'Mission elapsed time, stopped at landing'
      : launched
        ? 'Mission elapsed time'
        : holding
          ? 'Holding at T-0 until Starship leaves the pad'
          : 'Countdown to planned liftoff',
  )
  renderSinceLanding(state, nowMs, clockStopped)
  renderTimeline(offset, { holding, stopped: clockStopped, launched })
  maybeAutoOpenLivestream()
  renderTabTitle(el.textContent, state)
}

/** Pop the stream open once per visit while the webcast is on, unless closed. */
/**
 * Pop the stream open once per visit in each window, unless closed in that
 * window: launch (T-50 min to T+2 h) and landing (30 min before the deorbit
 * burn to 30 min after landing).
 */
const autoOpenedWindows = new Set()
function maybeAutoOpenLivestream() {
  if (!openLivestream) return
  if (!flight.webcastEmbedUrl && !SIMULCASTS[flight.flight]) return
  // Wall clock against SpaceX's T-0 (or the observed liftoff), not the
  // displayed clock, which sits at T-0 during a hold or a telemetry gap.
  let t0 = null
  try {
    t0 = getMeta().actualLiftoffMs ?? getMeta().plannedLiftoffMs
  } catch {
    return
  }
  if (!Number.isFinite(t0)) return
  const offset = (Date.now() - t0) / 1000
  const w = orbitWindow()
  const windows = [
    ['launch', AUTO_OPEN_FROM_S, AUTO_OPEN_UNTIL_S],
    ['landing', w.deorbit - 30 * 60, w.landing + 30 * 60],
  ]
  const hit = windows.find(([, from, until]) => offset >= from && offset <= until)
  if (!hit || autoOpenedWindows.has(hit[0])) return
  autoOpenedWindows.add(hit[0])
  livestreamWindow = hit[0]
  try {
    if (sessionStorage.getItem(`${LIVESTREAM_DISMISSED_KEY}-${hit[0]}`)) return
  } catch {
    /* ignore */
  }
  openLivestream()
}

const BASE_TITLE = document.title
let lastTitle = null

/** Live status in the browser tab: "T+ 0:08:12 · 160 km · Flight 15". */
function renderTabTitle(clockText, state) {
  const alt = state?.ship?.current?.altitude
  const parts = [clockText]
  if (Number.isFinite(alt)) parts.push(`${formatAltitudeKm(alt)} km`)
  if (flightLabel) parts.push(flightLabel)
  const title = clockText && !clockText.includes('—') ? parts.join(' · ') : BASE_TITLE
  if (title !== lastTitle) {
    document.title = title
    lastTitle = title
  }
}

function renderLiveReadouts(state) {
  const altEl = document.querySelector('[data-live="altitude"]')
  const spdEl = document.querySelector('[data-live="speed"]')
  if (!altEl || !spdEl) return
  const current = state?.ship?.current
  if (!current) {
    altEl.innerHTML = '— <span>km</span>'
    spdEl.innerHTML = '— <span>km/h</span>'
    return
  }
  altEl.innerHTML = `${formatAltitudeKm(current.altitude)} <span>km</span>`
  spdEl.innerHTML = `${formatSpeedKmh(current.speed)} <span>km/h</span>`
}

function renderTelemetry(state) {
  const section = document.querySelector('.telemetry')
  const current = state.ship?.current
  if (!current) {
    section.hidden = true
    return
  }
  section.hidden = false
  const place = describeLocation(
    current.latitude,
    current.longitude,
    current.altitude,
  )
  document.querySelector('.telemetry-place').textContent = place

  const pad = getMeta().launchPad
  const rangeKm = haversineKm(
    pad.lat,
    pad.lon,
    current.latitude,
    current.longitude,
  )
  // Pad GPS sits a few metres off the surveyed point. Show that as still on the pad.
  const onPad = Number.isFinite(rangeKm) && rangeKm < 0.15
  const downrange = onPad ? '0 m' : formatDownrange(rangeKm)
  const rangeNote = onPad ? (clockStopped ? 'back on the pad' : 'on the pad') : 'from pad'
  let traveledKm = 0
  try {
    traveledKm = distanceAlongTrailKm(loadLiveTrail())
  } catch {
    traveledKm = 0
  }
  // The whole flight path (this browser's record plus the orbit-based
  // backfill), so a visitor who arrives late still sees the full distance.
  traveledKm = Math.max(traveledKm, pathStats(state.mapTrail || state.liveTrail).distanceKm)
  // Back on the pad after a catch is still a flight flown.
  let traveled = onPad && traveledKm < 1 ? '0 m' : formatDownrange(traveledKm)
  let traveledNote = 'total'
  if (current.estimated === 'reentry' || current.estimated === 'plan') {
    traveled = '—'
    traveledNote = 'estimate'
  } else if (
    current.estimated !== 'webcast' &&
    Number.isFinite(current.mission_time) &&
    orbitalSpeed(state, current)
  ) {
    // On orbit: distance flown since engine cutoff. Used for estimates, and
    // for live data when this browser has only seen part of the flight.
    const onOrbitS = Math.max(0, current.mission_time - orbitWindow().from)
    const orbitKm = (orbitalSpeed(state, current) * onOrbitS) / 1000
    if (current.estimated || (onOrbitS > 600 && traveledKm < orbitKm * 0.5)) {
      traveled = `≈ ${formatDownrange(orbitKm)}`
      traveledNote = 'on orbit'
    }
  }

  const extra = flightProgress(state, current)
  const grid = document.querySelector('.telemetry-grid')
  const html = `
    <div><dt>Coordinates</dt><dd>${formatLatLon(current.latitude, current.longitude)}</dd></div>
    <div><dt>Downrange</dt><dd>${downrange} <span>${rangeNote}</span></dd></div>
    <div><dt>Traveled</dt><dd>${traveled} <span>${traveledNote}</span></dd></div>
    ${extra.map(([k, v, note]) => `<div><dt>${k}</dt><dd>${v}${note ? ` <span>${note}</span>` : ''}</dd></div>`).join('')}
  `
  if (grid.innerHTML !== html) grid.innerHTML = html
}

/**
 * The ship's speed on orbit (m/s). SpaceX's feed needs two fixes (~30 s)
 * before a speed can be measured; meanwhile, on orbit, use the Starlink
 * batch's speed, which matched the ship's to within ~40 km/h on Flight 15.
 */
function orbitalSpeed(state, current) {
  if (Number.isFinite(current.speed) && current.speed > 1000) return current.speed
  if (Number.isFinite(current.altitude) && current.altitude > 100_000) {
    return Number.isFinite(state.starlink?.speed) ? state.starlink.speed : 7340
  }
  return null
}

/**
 * Orbit count, countdown to landing, and where the numbers come from.
 * Returns [label, value, note] rows.
 */
function flightProgress(state, current) {
  const rows = []
  let met = null
  try {
    const m = getMeta()
    const t0 = m.actualLiftoffMs ?? m.plannedLiftoffMs
    if (Number.isFinite(t0)) met = (Date.now() - t0) / 1000
  } catch {
    met = null
  }
  const w = orbitWindow()
  const insertion = (flight.timeline || []).find((e) => /orbital insertion burn shutdown|insertion/i.test(e.label))?.t ?? w.from
  if (Number.isFinite(met) && met >= insertion && met < w.deorbit) {
    const period = orbitPeriodS()
    // Laps between orbit insertion and the deorbit burn, to the nearest
    // whole orbit (Flight 15: ~14.1 at 89.9 min, so "of ~14"). The few
    // minutes of the last partial lap count as the final orbit.
    const total = Math.max(1, Math.round((w.deorbit - insertion) / period))
    const n = Math.min(total, Math.floor((met - insertion) / period) + 1)
    rows.push(['Orbit', `${n} <span>of ~${total}</span>`, `${(period / 60).toFixed(1)} min each`])
  }
  if (Number.isFinite(met) && Number.isFinite(w.landing)) {
    const word = flight.landingKind === 'catch' ? 'Catch' : flight.landingKind === 'splashdown' ? 'Splashdown' : 'Landing'
    const left = w.landing - met
    if (left > 0 && met > 0) {
      const h = Math.floor(left / 3600)
      const mm = String(Math.floor((left % 3600) / 60)).padStart(2, '0')
      const ss = String(Math.floor(left % 60)).padStart(2, '0')
      rows.push([`${word} in`, `${h}:${mm}:${ss}`, 'planned'])
    }
  }
  if (current.estimated === 'webcast' && (Number.isFinite(current.booster_speed) || Number.isFinite(current.booster_altitude))) {
    const spd = Number.isFinite(current.booster_speed) ? `${formatSpeedKmh(current.booster_speed)} km/h` : '—'
    const alt = Number.isFinite(current.booster_altitude) ? `${formatAltitudeKm(current.booster_altitude)} km` : '—'
    rows.push(['Booster', spd, alt])
  }
  if (current.estimated === 'webcast' && current.engines) {
    rows.push(['Engines', escapeHtml(current.engines), 'lit'])
  }
  if (state.positionSource === 'spacex' && Number.isFinite(current.gps_time)) {
    const age = Math.max(0, Math.round(Date.now() / 1000 - (current.gps_time + GPS_TO_UNIX_OFFSET - GPS_LEAP_SECONDS)))
    rows.push(['Source', 'SpaceX live', `fix ${age}s old`])
  } else if (current.estimated === 'webcast') {
    rows.push(['Source', 'Livestream', 'live'])
  } else if (current.estimated) {
    rows.push(['Source', 'Estimate', orbitSource()?.phase === 'orbit' ? 'published orbit' : 'flight plan'])
  }
  return rows
}

/**
 * Ship (SpaceX's live data, or the estimate) next to the Starlink batch it
 * deployed (SpaceX's published orbit). Speeds are both ground-relative.
 */
/** GPS time has run 18 s ahead of UTC since 2017. */
const GPS_LEAP_SECONDS = 18

/**
 * Flight summary, shown once the flight is over: outcome, duration and the
 * extremes of the tracked path. Recomputed at most every 30 s.
 */
const STARBASE = { lat: 25.9967, lon: -97.1573 }
let summaryAt = 0
let summaryKey = ''

function flightOutcome(state) {
  const cur = state.ship?.current
  let pad = STARBASE
  try {
    const p = getMeta().launchPad
    if (Number.isFinite(p?.lat) && Number.isFinite(p?.lon)) pad = p
  } catch {
    /* default pad */
  }
  const shipName = flight.ship ? `Ship ${flight.ship}` : 'The ship'
  if (cur && !cur.estimated && state.positionSource === 'spacex') {
    const km = haversineKm(cur.latitude, cur.longitude, pad.lat, pad.lon)
    if (km < 3 && Number.isFinite(cur.altitude)) {
      // The catch arms hold the ship roughly 60-150 m up the tower.
      if (cur.altitude > 30 && cur.altitude < 200) {
        return `${shipName} was caught by the tower at Starbase. SpaceX's tracker shows it held about ${Math.round(cur.altitude)} m up the tower.`
      }
      if (cur.altitude <= 30) return `${shipName} is back at Starbase, according to SpaceX's tracker.`
    }
    return `${shipName}'s last tracked position: ${formatLatLon(cur.latitude, cur.longitude)}.`
  }
  const word = flight.landingKind === 'catch' ? 'catch' : flight.landingKind === 'splashdown' ? 'splashdown' : 'landing'
  return `Flight complete at SpaceX's planned ${word} time. No live data confirms the outcome.`
}

/** Earth-fixed position (m) of a fix: SpaceX's own, else from lat/lon/alt (WGS84). */
function fixEcef(p) {
  if (Array.isArray(p.r_ecef) && p.r_ecef.length >= 3 && p.r_ecef.every(Number.isFinite)) return p.r_ecef
  if (![p.latitude, p.longitude].every(Number.isFinite)) return null
  const a = 6378137
  const e2 = 6.69437999014e-3
  const φ = (p.latitude * Math.PI) / 180
  const λ = (p.longitude * Math.PI) / 180
  const h = Number.isFinite(p.altitude) ? p.altitude : 0
  const n = a / Math.sqrt(1 - e2 * Math.sin(φ) ** 2)
  return [(n + h) * Math.cos(φ) * Math.cos(λ), (n + h) * Math.cos(φ) * Math.sin(λ), (n * (1 - e2) + h) * Math.sin(φ)]
}

/**
 * Distance flown and top speed along a path, in 3D at the ship's altitude
 * (Earth-fixed, so relative to the ground). Cached per path.
 */
let pathStatsCache = { key: '', value: { distanceKm: 0, topSpeed: null } }
function pathStats(trail) {
  const list = Array.isArray(trail) ? trail : []
  const key = `${list.length}/${list[0]?.gps_time}/${list[list.length - 1]?.gps_time}`
  if (key === pathStatsCache.key) return pathStatsCache.value
  const speeds = []
  let distanceKm = 0
  let prev = null
  for (const p of list) {
    if (!p || !Number.isFinite(p.gps_time)) continue
    const pos = fixEcef(p)
    if (!pos) continue
    if (prev) {
      const d = Math.hypot(pos[0] - prev.pos[0], pos[1] - prev.pos[1], pos[2] - prev.pos[2])
      const dt = p.gps_time - prev.t
      if (dt > 0 && d / dt < 9000) {
        distanceKm += d / 1000
        if (dt >= 1 && dt <= 180) speeds.push(d / dt)
      }
    }
    prev = { pos, t: p.gps_time }
  }
  speeds.sort((a, b) => a - b)
  const value = { distanceKm, topSpeed: speeds.length >= 5 ? speeds[Math.floor(speeds.length * 0.98)] : null }
  pathStatsCache = { key, value }
  return value
}

function formatFlightTime(seconds) {
  const s = Math.max(0, Math.round(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h ? `${h} h ${String(m).padStart(2, '0')} min` : `${m} min ${String(s % 60).padStart(2, '0')} s`
}

function renderSummary(state, nowMs) {
  const section = document.querySelector('.summary')
  if (!section) return
  const meta = getMeta()
  const t0 = meta.actualLiftoffMs ?? meta.plannedLiftoffMs
  const met = Number.isFinite(t0) ? (nowMs - t0) / 1000 : null
  const landingS = Number.isFinite(state.landedElapsedSeconds)
    ? state.landedElapsedSeconds
    : landedElapsedSeconds ?? flight.landingMissionTime
  const over =
    landedElapsedSeconds != null ||
    (Number.isFinite(met) && Number.isFinite(flight.landingMissionTime) && met > flight.landingMissionTime + 600)
  if (!over) {
    section.hidden = true
    return
  }
  const key = `${state.ship?.current?.gps_time}|${state.positionSource}`
  if (!section.hidden && nowMs - summaryAt < 30_000 && key === summaryKey) return
  summaryAt = nowMs
  summaryKey = key

  const trail = (state.mapTrail || state.liveTrail || []).filter(
    (p) => p && Number.isFinite(p.gps_time) && (Number.isFinite(p.altitude) || Array.isArray(p.r_ecef)),
  )
  let maxAlt = state.summaryStats?.maxAlt ?? null
  if (maxAlt == null) {
    for (const p of trail) if (Number.isFinite(p.altitude) && (maxAlt == null || p.altitude > maxAlt)) maxAlt = p.altitude
  }
  // Top speed: a high percentile of fix-to-fix speeds, so one noisy pair
  // can't set the record.
  const { distanceKm: distance, topSpeed } = state.summaryStats ?? pathStats(trail)

  const w = orbitWindow()
  const insertion = (flight.timeline || []).find((e) => /insertion/i.test(e.label))?.t ?? w.from
  const orbits = Math.round((w.deorbit - insertion) / orbitPeriodS())
  const events = (flight.timeline || []).filter((e) => e.t >= 0)
  const doneCount = Number.isFinite(landingS) ? events.filter((e) => e.t <= landingS + 1).length : events.length

  const rows = []
  if (Number.isFinite(t0)) {
    const when = new Date(t0).toLocaleString(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    })
    rows.push(['Liftoff', when, meta.actualLiftoffMs ? "SpaceX's mission clock" : "SpaceX's T-0"])
  }
  if (Number.isFinite(landingS)) rows.push(['Flight time', formatFlightTime(landingS), `T+${formatClock(landingS)}`])
  if (Number.isFinite(maxAlt) && maxAlt > 1000) rows.push(['Highest point', `${Math.round(maxAlt / 1000).toLocaleString()} km`, 'tracked'])
  if (Number.isFinite(topSpeed)) rows.push(['Top speed', `${formatSpeedKmh(topSpeed)} km/h`, 'relative to the ground'])
  if (distance > 100) rows.push(['Distance flown', `${Math.round(distance).toLocaleString()} km`, 'along the track'])
  if (orbits > 0 && orbits < 100) rows.push(['Orbits', `~${orbits}`, `${(orbitPeriodS() / 60).toFixed(1)} min each`])
  if (state.starlink?.name) rows.push(['Payload', state.starlink.name, 'deployed in orbit'])
  if (events.length) rows.push(['Milestones', `${doneCount} of ${events.length}`, 'from SpaceX\'s timeline'])

  section.querySelector('.summary-outcome').textContent = state.outcome || flightOutcome(state)
  section.querySelector('.summary-grid').innerHTML = rows
    .map(
      ([label, value, sub]) =>
        `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}${sub ? `<span>${escapeHtml(sub)}</span>` : ''}</dd></div>`,
    )
    .join('')
  section.hidden = false
}

function formatClock(seconds) {
  const s = Math.max(0, Math.round(seconds))
  return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

function renderCompare(state) {
  const box = document.querySelector('.compare')
  if (!box) return
  const ship = state.ship?.current
  // Compare at the moment of the ship's fix (SpaceX publishes about every
  // 30 s; at 7 km/s that alone is ~200 km). SpaceX's gps_time is true GPS
  // time, 18 s ahead of UTC.
  const fixMs = Number.isFinite(ship?.gps_time) && !ship.estimated
    ? (ship.gps_time + GPS_TO_UNIX_OFFSET - GPS_LEAP_SECONDS) * 1000
    : Date.now()
  const sat = starlinkFixAt(fixMs)
  if (!ship || !sat) {
    box.hidden = true
    return
  }
  box.hidden = false
  const set = (k, v) => {
    const el = box.querySelector(`[data-compare="${k}"]`)
    if (el && el.textContent !== v) el.textContent = v
  }
  const km = (m) => (Number.isFinite(m) ? `${(m / 1000).toFixed(1)} km` : '—')
  const kmh = (ms) => (Number.isFinite(ms) && ms > 0 ? `${Math.round(ms * 3.6).toLocaleString('en-US')} km/h` : '—')
  const signed = (v, unit) => (Number.isFinite(v) ? `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toLocaleString('en-US')} ${unit}` : '—')
  set('ship-name', getMeta().vehicle || 'Ship')
  set('sat-name', sat.name)
  set('ship-alt', km(ship.altitude))
  set('sat-alt', km(sat.altitude))
  set('d-alt', Number.isFinite(ship.altitude) ? signed(Math.round((ship.altitude - sat.altitude) / 100) / 10, 'km') : '—')
  set('ship-spd', kmh(ship.speed))
  set('sat-spd', kmh(sat.speed))
  set('d-spd', Number.isFinite(ship.speed) && ship.speed > 0 ? signed(Math.round((ship.speed - sat.speed) * 3.6), 'km/h') : '—')
  let sep = null
  const a = ship.r_ecef
  const b = sat.r_ecef
  if (Array.isArray(a) && Array.isArray(b) && a.length >= 3) {
    sep = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) / 1000
  } else if (Number.isFinite(ship.latitude)) {
    sep = haversineKm(ship.latitude, ship.longitude, sat.latitude, sat.longitude)
  }
  // Same figure as the map label: changes only when the ship's position does.
  if (Number.isFinite(state.starlink?.distanceKm)) sep = state.starlink.distanceKm
  set('sep', Number.isFinite(sep) ? `${Math.round(sep).toLocaleString('en-US')} km` : '—')
  set(
    'compare-note',
    ship.estimated === 'webcast'
      ? "Ship: pulled from SpaceX's livestream. Starlinks: SpaceX's published orbit for the batch the ship deployed (via Celestrak)."
      : ship.estimated
        ? "The ship's numbers are an estimate right now, so this comparison isn't meaningful until SpaceX's live data returns."
        : "Ship: SpaceX's live tracker. Starlinks: SpaceX's published orbit for the batch the ship deployed (via Celestrak).",
  )
}

function renderStatus(state, nowMs) {
  const el = document.querySelector('.status-line')
  let label = 'Updated —'
  let dataState = 'loading'
  const updatedAt = state.fetchedAt || state.lastMovedAt
  const estimate = currentEstimate(state)
  renderEstimateNote(estimate)
  if (state.error) {
    label = 'Offline'
    dataState = 'error'
  } else if (!state.loading && estimate && state.ship?.current) {
    label =
      estimate.phase === 'landed'
        ? 'Caught (planned time)'
        : estimate.phase === 'reentry'
          ? 'Estimated re-entry'
          : estimate.phase === 'webcast'
            ? 'Livestream'
            : 'Estimated position'
    dataState = 'estimated'
  } else if (!state.loading && updatedAt) {
    // Age of SpaceX's latest position (from its own timestamp), not of our
    // last request: counts up between SpaceX's ~30 s updates and drops back
    // the moment a new fix arrives. gps_time is true GPS time (UTC + 18 s).
    const gps = state.ship?.current?.gps_time
    const fixMs =
      state.positionSource === 'spacex' && Number.isFinite(gps)
        ? (gps + GPS_TO_UNIX_OFFSET - GPS_LEAP_SECONDS) * 1000
        : updatedAt.getTime()
    const age = Math.max(0, Math.floor((nowMs - fixMs) / 1000))
    label = `Updated ${formatUpdateAge(age)}`
    dataState = age > 90 ? 'waiting' : 'live'
  } else if (!state.loading && !state.ship?.current) {
    label = launchedPerSpaceXClock(state)
      ? 'No live position from SpaceX'
      : 'Waiting for telemetry'
    dataState = 'waiting'
  }
  el.textContent = label
  el.dataset.state = dataState
}

let lastEstimateLabel = null

/** Where the position on screen comes from, when it is not SpaceX's tracker. */
function currentEstimate(state) {
  if (state.positionSource === 'webcast') {
    return {
      source: 'webcast',
      phase: 'webcast',
      label: "from SpaceX's livestream",
    }
  }
  return state.positionSource === 'orbit' ? orbitSource() : null
}

/** Say plainly where an estimated position comes from. */
function renderEstimateNote(estimate) {
  const el = document.querySelector('.estimate-note')
  if (!el) return
  if (!el.dataset.tappable) {
    // Phones show two lines; a tap shows the rest.
    el.dataset.tappable = '1'
    el.addEventListener('click', () => el.classList.toggle('expanded'))
  }
  const label = estimate?.label || ''
  if (label === lastEstimateLabel) return
  lastEstimateLabel = label
  el.hidden = !label
  if (estimate?.source === 'webcast') {
    el.textContent =
      "Speed, altitude and position are being pulled live from SpaceX's livestream."
  } else {
    el.textContent = label
      ? `SpaceX isn't publishing live tracking for this flight. Position, altitude and speed are estimated ${label}.`
      : ''
  }
  const sub = document.querySelector('.masthead-sub')
  if (sub) {
    sub.textContent =
      estimate?.source === 'webcast'
        ? "Pulled live from SpaceX's livestream."
        : label
          ? 'Estimated location from published orbit data.'
          : "Live location from SpaceX's public vehicle tracker."
  }
}

function ensureMap(mapApi, prelaunch) {
  const mapSection = document.querySelector('.map-section')
  const needsCreate =
    !mapApi ||
    (mapApi.prelaunch && !prelaunch) ||
    !document.getElementById('track-map')
  if (!needsCreate) return mapApi
  mapApi?.destroy?.()
  mapSection.innerHTML =
    '<div class="map-shell"><div id="track-map" class="track-map"></div><div id="track-globe" class="track-globe" hidden></div></div>'
  const next = createMap(document.getElementById('track-map'), { prelaunch })
  next.prelaunch = prelaunch
  return next
}

/**
 * "Install app": the site as its own app (own window on a computer, home
 * screen icon on a phone). Chrome and Edge offer a real install prompt;
 * Safari on iPhone, iPad and Mac only installs from its own menus, so the
 * button shows the steps there. Hidden once installed, or in browsers that
 * can't install web apps.
 */
function setupInstall() {
  const btn = document.querySelector('.install-toggle')
  const help = document.querySelector('.install-help')
  if (!btn || !help) return
  const standalone =
    window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true
  if (standalone) return
  const ua = navigator.userAgent
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
  const macSafari =
    !ios && /Macintosh/.test(ua) && /Safari\//.test(ua) && !/Chrome|Chromium|Edg\/|Firefox|OPR\//.test(ua)
  const text = help.querySelector('.install-help-text')
  const showHelp = (html) => {
    text.innerHTML = html
    help.hidden = false
  }
  help.querySelector('.install-help-close').addEventListener('click', () => {
    help.hidden = true
  })

  const offer = () => {
    btn.hidden = false
  }
  if (window.__installPrompt || ios || macSafari) offer()
  document.addEventListener('bsz-installable', offer)
  window.addEventListener('appinstalled', () => {
    window.__installPrompt = null
    btn.hidden = true
    showHelp('<strong>Installed.</strong> Open <strong>Starship</strong> from your apps or home screen; it opens in its own window and keeps itself up to date.')
  })

  btn.addEventListener('click', async () => {
    const prompt = window.__installPrompt
    if (prompt) {
      // The browser's own install dialog. The offer can only be used once.
      window.__installPrompt = null
      btn.hidden = true
      try {
        prompt.prompt()
        const choice = await prompt.userChoice
        if (choice?.outcome !== 'accepted') btn.hidden = false
      } catch {
        btn.hidden = false
      }
      return
    }
    if (ios) {
      showHelp(
        'Tap the <strong>Share</strong> button <svg class="install-glyph" viewBox="0 0 16 16" width="14" height="14" aria-label="(square with an arrow)"><path d="M8 1.5v8.5M5 4.5l3-3 3 3M4.5 7h-1.5v7.5h10V7h-1.5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg> in Safari, then <strong>Add to Home Screen</strong>. Starship then opens full screen from its own icon, like an app.',
      )
      return
    }
    if (macSafari) {
      showHelp(
        'In Safari\'s menu bar choose <strong>File ▸ Add to Dock</strong>. Starship then opens in its own window from the Dock.',
      )
      return
    }
    showHelp(
      "Use your browser's menu: look for <strong>Install Starship</strong> or <strong>Add to Home screen</strong>.",
    )
  })
}

/**
 * Post-flight mode: from 30 min after SpaceX's planned landing until SpaceX
 * lists the next flight. Live tracking, the stream and every background
 * refresh stop; the page shows the flight summary and the flown path,
 * built from one load of the orbit and SpaceX's final fix (all CDN-cached).
 * ?live keeps the live page (for checking).
 */
const POST_FLIGHT_AFTER_S = 30 * 60

function isPostFlight(nowMs = Date.now(), current = null) {
  if (/[?&]live\b/.test(window.location.search)) return false
  const landing = flight.landingMissionTime
  if (!Number.isFinite(landing) || flight.paused) return false
  // SpaceX's own mission clock runs from the real liftoff: when the tracker
  // has the ship, it decides (a liftoff late in the window can't end the
  // flight early).
  if (current && !current.estimated && Number.isFinite(current.mission_time) && current.mission_time > 0) {
    return current.mission_time > landing + POST_FLIGHT_AFTER_S
  }
  // Otherwise the liftoff this page saw, else SpaceX's planned time.
  let liftoff = Date.parse(flight.plannedLiftoff ?? '')
  try {
    const actual = getMeta().actualLiftoffMs
    if (Number.isFinite(actual)) liftoff = actual
  } catch {
    /* track not loaded yet */
  }
  if (!Number.isFinite(liftoff)) return false
  return nowMs > liftoff + (landing + POST_FLIGHT_AFTER_S) * 1000
}

/**
 * Space Notices' flown track ([lon, lat, alt] per SpaceX fix) up to the
 * moment the ship reached the pad; later samples on the tower are dropped.
 */
function realTrack(coordinates, pad) {
  if (!Array.isArray(coordinates)) return []
  const out = []
  let flown = false
  for (const c of coordinates) {
    if (!Array.isArray(c)) continue
    const [lon, lat, alt] = c
    if (![lon, lat, alt].every(Number.isFinite) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue
    if (alt < -500 || alt > 600_000) continue
    out.push({ latitude: lat, longitude: lon, altitude: alt })
    if (alt > 1000) flown = true
    if (
      flown &&
      pad &&
      alt < 300 &&
      haversineKm(lat, lon, pad.lat, pad.lon) < 1.5
    ) {
      break
    }
  }
  return flown ? out : []
}

async function mainPostFlight(root) {
  renderShell(root)
  setupInstall()
  const app = document.querySelector('.app')
  app.classList.add('post-flight')
  // Live-only parts of the page.
  for (const sel of [
    '.topbar-metrics',
    '.masthead-side .estimate-note',
    '.masthead-side .liftoff-target',
    '.masthead-side .next-event',
    '.watch-toggle',
    '.monitor-toggle',
    '.fullscreen-hint',
    '.livestream',
    '.timeline',
    '.telemetry',
    '.passes-section',
  ]) {
    document.querySelectorAll(sel).forEach((el) => el.remove())
  }
  const title = document.querySelector('.masthead-title')
  if (title?.firstChild?.nodeType === Node.TEXT_NODE) title.firstChild.textContent = 'Starship Flight Summary '
  const sub = document.querySelector('.masthead-sub')
  if (sub) sub.textContent = 'This flight is over. Live tracking will return for the next flight.'
  document.title = `${flightLabel ? `${flightLabel} summary` : 'Flight summary'} — Beyond Stage Zero`

  try {
    await loadTrack({ hazards: false })
  } catch {
    /* the summary still renders without the map */
  }
  // One-time loads: the published orbit and SpaceX's final position.
  const [, feed, notices, recorded, outcomes] = await Promise.all([
    refreshOrbit().catch(() => false),
    fetchShipTracker(new AbortController().signal).catch(() => null),
    fetch('/api/ship-trail')
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null),
    // The whole flight as recorded from the livestream (when SpaceX's own
    // record isn't available).
    fetch('/api/webcast?final=1')
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null),
    // Confirmed outcomes (e.g. a catch confirmed after the flight).
    fetch('/data/outcomes.json', { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null),
  ])

  // The real liftoff moment from SpaceX's own clock on the final fix (its
  // GPS time minus mission time; GPS runs 18 s ahead of UTC). SpaceX's
  // website may show the window opening instead.
  const finalFix = feed?.ship?.current ?? null
  if (
    finalFix &&
    Number.isFinite(finalFix.gps_time) &&
    Number.isFinite(finalFix.mission_time) &&
    finalFix.mission_time > 0
  ) {
    const liftoff = (finalFix.gps_time - finalFix.mission_time + GPS_TO_UNIX_OFFSET - GPS_LEAP_SECONDS) * 1000
    const planned = getMeta().plannedLiftoffMs
    if (!Number.isFinite(planned) || Math.abs(liftoff - planned) < 6 * 3600_000) setActualLiftoffMs(liftoff)
  }
  const meta = getMeta()
  const t0 = meta.actualLiftoffMs ?? meta.plannedLiftoffMs
  const w = orbitWindow()
  const path = []
  if (Number.isFinite(t0)) {
    if (meta.launchPad) {
      path.push({
        gps_time: t0 / 1000 - GPS_TO_UNIX_OFFSET,
        latitude: meta.launchPad.lat,
        longitude: meta.launchPad.lon,
        altitude: 0,
      })
    }
    for (let met = w.from; met <= w.landing; met += 30) {
      const fix = orbitFixAt(t0 + met * 1000)
      if (fix && Number.isFinite(fix.latitude) && Number.isFinite(fix.longitude)) path.push(fix)
    }
  }
  // The real flown track: SpaceX's fixes as kept by Space Notices, from
  // orbit to the catch. Joined to the modelled ascent where it begins.
  const modelOrbit = path.filter((p) => p.mission_time >= w.from && p.mission_time <= w.to)
  const real = realTrack(notices?.coordinates, meta.launchPad)
  const webcastTrail = (Array.isArray(recorded?.trail) ? recorded.trail : []).filter(
    (p) => p && Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && Number.isFinite(p.gps_time),
  )
  let outcome = null
  let summaryStats = null
  let drawn = path
  if (real.length > 1 && path.length > 1) {
    // When the real track starts: it ends at the catch, and its orbital
    // part was flown at ~7.35 km/s over the ground. Match near that time
    // only (the ground track passes the same places again a day later).
    let orbitalKm = 0
    for (let i = 1; i < real.length; i++) {
      if (real[i].altitude < 120_000) break
      const a = fixEcef(real[i - 1])
      const b = fixEcef(real[i])
      orbitalKm += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / 1000
    }
    const expectStartMet = w.to - orbitalKm / 7.35
    const startPos = fixEcef(real[0])
    let k = -1
    let bestKm = Infinity
    for (let i = 0; i < path.length; i++) {
      const met = path[i].mission_time
      if (Number.isFinite(met) && Math.abs(met - expectStartMet) > 45 * 60) continue
      const pos = fixEcef(path[i])
      if (!pos) continue
      const km = Math.hypot(pos[0] - startPos[0], pos[1] - startPos[1], pos[2] - startPos[2]) / 1000
      if (km < bestKm) {
        bestKm = km
        k = i
      }
    }
    // Where the real track starts on the modelled path (else from the pad).
    const before = bestKm < 300 ? path.slice(0, k + 1) : path.slice(0, 1)
    const startGps = before[before.length - 1].gps_time
    const endGps = Number.isFinite(t0) ? (t0 + w.landing * 1000) / 1000 - GPS_TO_UNIX_OFFSET : startGps + real.length * 20
    const realKm = []
    let total = 0
    for (let i = 0; i < real.length; i++) {
      if (i) {
        const a = fixEcef(real[i - 1])
        const b = fixEcef(real[i])
        total += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / 1000
      }
      realKm.push(total)
    }
    // Times only order the points for drawing; spread them by distance.
    const timed = real.map((p, i) => ({
      ...p,
      gps_time: startGps + ((endGps - startGps) * (i + 1)) / (real.length + 1),
    }))
    drawn = [...before, ...timed]
    if (finalFix) drawn.push(finalFix)
    let maxAlt = 0
    for (const p of [...before, ...real]) if (p.altitude > maxAlt) maxAlt = p.altitude
    summaryStats = {
      distanceKm: pathStats(before).distanceKm + total,
      // SpaceX's feed carries no speed; orbital speed from the published orbit.
      topSpeed: pathStats(modelOrbit).topSpeed,
      maxAlt,
    }
  } else if (webcastTrail.length > 10) {
    // The livestream's record of the flight, liftoff to the catch, with
    // times: draw it as flown and measure from it.
    const pad = meta.launchPad
    const first = webcastTrail[0]
    const startsAtPad = pad && haversineKm(first.latitude, first.longitude, pad.lat, pad.lon) < 5
    drawn = startsAtPad || !pad || !Number.isFinite(t0)
      ? [...webcastTrail]
      : [{ gps_time: t0 / 1000 - GPS_TO_UNIX_OFFSET, latitude: pad.lat, longitude: pad.lon, altitude: 0 }, ...webcastTrail]
    if (finalFix) drawn.push(finalFix)
    let maxAlt = 0
    for (const p of webcastTrail) if (Number.isFinite(p.altitude) && p.altitude > maxAlt && p.altitude < 2_000_000) maxAlt = p.altitude
    const stats = pathStats(drawn)
    summaryStats = { distanceKm: stats.distanceKm, topSpeed: stats.topSpeed ?? pathStats(modelOrbit).topSpeed, maxAlt }
    const last = webcastTrail[webcastTrail.length - 1]
    if (!finalFix && pad && haversineKm(last.latitude, last.longitude, pad.lat, pad.lon) < 3 && last.altitude < 500) {
      outcome = `${flight.ship ? `Ship ${flight.ship}` : 'The ship'} came back to Starbase, according to the telemetry on SpaceX's livestream.`
    }
  } else if (finalFix) {
    drawn = [...path, finalFix]
  }

  const confirmed = outcomes?.[String(flight.flight)]
  if (typeof confirmed === 'string' && confirmed.trim()) outcome = confirmed.trim()

  const state = {
    ship: finalFix ? { current: finalFix } : null,
    positionSource: finalFix ? 'spacex' : null,
    mapTrail: drawn,
    outcome,
    summaryStats,
    starlink: Number.isFinite(t0) ? starlinkFixAt(t0 + w.from * 1000 + 3600_000) : null,
  }
  renderSummary(state, Date.now())

  if (drawn.length > 1) {
    const mapApi = ensureMap(null, false)
    // No final SpaceX fix (its tracker can go blank after the catch): end
    // the path at its last point, so the map still draws it.
    const endShip = state.ship ?? { current: { ...drawn[drawn.length - 1], estimated: 'plan' } }
    mapApi.update({ ship: endShip, liveTrail: drawn, plannedPath: null, booster: null, starlink: null })
    // Frame the whole flown path.
    document.querySelector('.map-camera-controls [data-camera="wide"]')?.click()
  } else {
    document.querySelector('.map-section')?.remove()
  }
}

/**
 * "When will it pass over?": a place (your location, or a tap on the map)
 * and the ship's passes over it until its planned landing.
 */
const PASS_PLACE_KEY = 'bsz-pass-place'

function setupPasses(getMapApi) {
  const box = document.querySelector('.passes')
  if (!box) return { refresh() {} }
  const list = box.querySelector('.passes-list')
  const placeEl = box.querySelector('.passes-place')
  const foot = box.querySelector('.passes-foot')
  const pickBtn = box.querySelector('[data-passes="pick"]')
  const locateBtn = box.querySelector('[data-passes="locate"]')
  let place = null
  try {
    const saved = JSON.parse(localStorage.getItem(PASS_PLACE_KEY) || 'null')
    if (Number.isFinite(saved?.lat) && Number.isFinite(saved?.lon)) place = saved
  } catch {
    place = null
  }
  let computed = { key: '', at: 0, result: null }

  const fmtTime = (ms) => {
    const d = new Date(ms)
    const today = new Date()
    const sameDay = d.toDateString() === today.toDateString()
    const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    return sameDay ? time : `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`
  }
  const fmtWait = (ms) => {
    const m = Math.max(0, Math.round(ms / 60000))
    if (m < 1) return 'now'
    if (m < 60) return `in ${m} min`
    return `in ${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`
  }

  const setPlace = (next, label) => {
    place = next ? { lat: next.lat, lon: next.lon, label: label || null } : null
    try {
      if (place) localStorage.setItem(PASS_PLACE_KEY, JSON.stringify(place))
      else localStorage.removeItem(PASS_PLACE_KEY)
    } catch {
      /* ignore */
    }
    getMapApi()?.setObserver?.(place)
    computed = { key: '', at: 0, result: null }
    refresh()
  }

  const stopPicking = () => {
    pickBtn.setAttribute('aria-pressed', 'false')
    pickBtn.textContent = 'Pick on map'
    getMapApi()?.pickLocation?.(null)
  }
  pickBtn.addEventListener('click', () => {
    if (pickBtn.getAttribute('aria-pressed') === 'true') {
      stopPicking()
      return
    }
    pickBtn.setAttribute('aria-pressed', 'true')
    pickBtn.textContent = 'Tap the map… (cancel)'
    document.querySelector('.map-section')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    getMapApi()?.pickLocation?.((p) => {
      stopPicking()
      setPlace(p, 'Picked on the map')
      box.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    })
  })
  locateBtn.addEventListener('click', () => {
    if (!navigator.geolocation) {
      placeEl.hidden = false
      placeEl.textContent = "This browser can't share its location. Use Pick on map instead."
      return
    }
    locateBtn.disabled = true
    locateBtn.textContent = 'Finding you…'
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        locateBtn.disabled = false
        locateBtn.textContent = 'Use my location'
        // Rounded to about 1 km: plenty for pass times, and kept on this device only.
        const round = (v) => Math.round(v * 100) / 100
        setPlace({ lat: round(pos.coords.latitude), lon: round(pos.coords.longitude) }, 'Your location')
      },
      () => {
        locateBtn.disabled = false
        locateBtn.textContent = 'Use my location'
        placeEl.hidden = false
        placeEl.textContent = "Couldn't get your location (permission denied or unavailable). Use Pick on map instead."
      },
      { enableHighAccuracy: false, timeout: 15000, maximumAge: 600000 },
    )
  })

  function refresh() {
    getMapApi()?.setObserver?.(place)
    if (!place) {
      placeEl.hidden = true
      list.innerHTML = ''
      foot.hidden = true
      return
    }
    placeEl.hidden = false
    const ll = formatLatLon(place.lat, place.lon)
    placeEl.innerHTML = `<strong>${escapeHtml(place.label || 'Chosen place')}</strong> · ${escapeHtml(ll)} <button type="button" class="passes-clear">Clear</button>`
    placeEl.querySelector('.passes-clear').addEventListener('click', () => setPlace(null))

    let t0 = null
    try {
      const m = getMeta()
      t0 = m.actualLiftoffMs ?? m.plannedLiftoffMs
    } catch {
      t0 = null
    }
    const now = Date.now()
    const end = Number.isFinite(t0) ? t0 + orbitWindow().landing * 1000 : now
    // Recompute every 2 minutes (the list itself re-labels every tick).
    const key = `${place.lat},${place.lon},${t0}`
    if (key !== computed.key || now - computed.at > 120_000) {
      computed = { key, at: now, result: end > now ? predictPasses(place, now, end) : { covered: false, passes: [] } }
    }
    const { covered, passes } = computed.result
    const upcoming = passes.filter((p) => p.endMs >= now).slice(0, 6)
    foot.hidden = !upcoming.length
    if (end <= now) {
      list.innerHTML = '<li class="passes-empty">The flight is over: no more passes.</li>'
    } else if (!covered) {
      list.innerHTML = '<li class="passes-empty">Pass times appear once the ship is in orbit and its orbit is known.</li>'
    } else if (!upcoming.length) {
      list.innerHTML = '<li class="passes-empty">The ship doesn\'t pass high enough over this place before it comes home.</li>'
    } else {
      list.innerHTML = upcoming
        .map((p) => {
          const live = p.startMs <= now
          const height = Math.round(p.maxElevation)
          const overhead = height >= 75 ? 'almost overhead' : height >= 40 ? 'high' : 'low'
          const mins = Math.max(1, Math.round((p.endMs - p.startMs) / 60000))
          return `<li${live ? ' class="passes-now"' : ''}>
            <span class="passes-when"><strong>${live ? 'Passing now' : escapeHtml(fmtTime(p.startMs))}</strong> ${live ? '' : escapeHtml(fmtWait(p.startMs - now))}</span>
            <span class="passes-what">${overhead}, up to ${height}° · rises ${p.riseDir}, highest ${p.peakDir}, sets ${p.setDir} · ${mins} min</span>
            <span class="passes-vis" data-visible="${p.visible}">${p.visible ? 'Should be visible' : 'Not visible (daylight or ship in shadow)'}</span>
          </li>`
        })
        .join('')
    }
  }

  getMapApi()?.setObserver?.(place)
  return { refresh }
}

async function main() {
  const root = document.getElementById('app')
  if (isPostFlight()) {
    // Confirm with SpaceX's mission clock before leaving the live page.
    const feed = await fetchShipTracker(new AbortController().signal).catch(() => null)
    if (isPostFlight(Date.now(), feed?.ship?.current)) {
      await mainPostFlight(root)
      return
    }
  }
  renderShell(root)
  setupInstall()

  try {
    await loadTrack()
  } catch (err) {
    document.querySelector('.map-skeleton').innerHTML =
      `<p>${err instanceof Error ? err.message : 'Failed to load path'}</p>`
    return
  }

  const meta = getMeta()
  let mapApi = ensureMap(null, !meta.hasFlightPath)
  const passesUi = setupPasses(() => mapApi)
  let passesAt = 0
  restoreView()
  let latest = { ship: null, loading: true, error: null, lastMovedAt: null }

  const tick = (state) => {
    const nowMs = Date.now()
    renderMissionClock(state, nowMs)
    renderLiftoffTarget(state, nowMs)
    renderLiveReadouts(state)
    renderStatus(state, nowMs)
    renderTelemetry(state)
    renderCompare(state)
    renderSummary(state, nowMs)
  }

  tick(latest)
  const refreshPlannedLiftoff = async () => {
    const info = await fetchFlightInfo()
    if (!info) return
    // SpaceX moved on to another flight (36h after liftoff, or a new upcoming
    // flight before launch): reload so every label and feed follows it.
    if (Number.isFinite(flight.flight) && info.flight !== flight.flight) {
      window.location.reload()
      return
    }
    // A new version of the site was deployed: reload to pick it up.
    if (flight.build && info.build && info.build !== flight.build) scheduleReload()
    countdownPaused = info.paused === true
    flight.liftoffConfirmed = info.liftoffConfirmed
    if (Number.isFinite(info.landingMissionTime)) {
      setLandingMissionTime(info.landingMissionTime)
    }
    const ms = Date.parse(info.plannedLiftoff)
    if (Number.isFinite(ms)) setPlannedLiftoffMs(ms)
  }
  void refreshPlannedLiftoff()
  // Every 20 s around liftoff (holds, scrubs, T-0 moves); every 2 min
  // otherwise. Never in hidden tabs (each check is a request); catch up
  // when shown.
  let lastFlightCheck = Date.now()
  const liftoffPoll = setInterval(() => {
    if (document.hidden) return
    const planned = getMeta().plannedLiftoffMs
    const nearLiftoff =
      countdownPaused || (Number.isFinite(planned) && Math.abs(Date.now() - planned) < 3600_000)
    if (!nearLiftoff && Date.now() - lastFlightCheck < 120_000) return
    lastFlightCheck = Date.now()
    void refreshPlannedLiftoff()
  }, 20_000)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refreshPlannedLiftoff()
  })

  const stop = startTracker((state) => {
    latest = state
    tick(state)

    if (!state.ship?.current) {
      mapApi = ensureMap(mapApi, !meta.hasFlightPath)
      mapApi.update({
        ship: null,
        liveTrail: state.mapTrail || state.liveTrail,
        plannedPath: state.plannedPath,
        booster: state.booster,
        starlink: state.starlink,
      })
      return
    }

    mapApi = ensureMap(mapApi, false)
    mapApi.update({
      ship: state.ship,
      liveTrail: state.mapTrail || state.liveTrail,
      plannedPath: state.plannedPath,
      booster: state.booster,
      starlink: state.starlink,
    })
  })

  setInterval(() => {
    if (isPostFlight(Date.now(), latest?.ship?.current)) scheduleReload()
    // Pass list: re-label every 15 s (recomputed every 2 min inside).
    if (Date.now() - passesAt > 15_000) {
      passesAt = Date.now()
      passesUi.refresh()
    }
    if (!latest) return
    tick(latest)
  }, 250)

  window.addEventListener('beforeunload', () => {
    clearInterval(liftoffPoll)
    stop()
  })
}

main()
