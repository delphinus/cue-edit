// cue-edit front end. All positions are in sample frames unless noted;
// split points (cues) are kept in cue frames (1/75 s), exactly as saved.

const CUE_FPS = 75;
const $ = (id) => document.getElementById(id);

const DEFAULT_SETTINGS = { small: 1, large: 15, preview: 2, scale: "db" };
const settings = { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem("cue-edit:settings") || "{}") };

const S = {
  sr: 44100,
  frames: 0, // length of the timeline: the whole file, or an estimate while decoding
  decoded: 0, // frames the server can play so far
  peaks: new Uint16Array(0),
  tracks: [],
  cues: [], // cue frames
  loaded: [], // cues before any edit, from the .bak (for the Δ column)
  saved: [], // cues as last saved (for the dirty flag)
  selectedCue: -1,
  pos: 0,
  sel: { a: 0, b: 0 },
  view: { start: 0, spp: 1 }, // spp: frames per device pixel of the waveform
  undo: [],
  redo: [],
  drag: null,
  ready: false,
};

const dpr = () => window.devicePixelRatio || 1;
const cueToFrame = (c) => Math.round((c * S.sr) / CUE_FPS);
const frameToCue = (f) => Math.floor((f * CUE_FPS) / S.sr + 1e-9);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const secs = (s) => Math.round(s * S.sr);
// Selection edges sit on cue frames (1/75 s), the only positions an INDEX can
// hold, so that a split point put on the selection lines up with it exactly.
const snap = (f) => clamp(cueToFrame(Math.round((f * CUE_FPS) / S.sr)), 0, S.frames);
// The cursor sits on the start of the cue frame it is in (the left edge of its
// bar when zoomed in), the INDEX that the position shows; the end of the file
// stays reachable.
const cueStart = (f) => {
  const g = clamp(f, 0, S.frames);
  return g >= S.frames ? S.frames : cueToFrame(frameToCue(g));
};
function selectRange(x, y) {
  if (x === y) return { a: x, b: x };
  const a = snap(Math.min(x, y));
  // A drag shorter than one cue frame still selects one.
  const b = Math.max(snap(Math.max(x, y)), Math.min(S.frames, cueToFrame(frameToCue(a) + 1)));
  return { a, b };
}

function fmtTime(f) {
  const t = Math.max(0, f) / S.sr;
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = (t % 60).toFixed(3).padStart(6, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

function fmtCue(c) {
  const p = (n) => String(n).padStart(2, "0");
  const total = Math.floor(c / CUE_FPS);
  return `${p(Math.floor(total / 60))}:${p(total % 60)}:${p(c % CUE_FPS)}`;
}

// ---------------------------------------------------------------- playback

class Player {
  constructor() {
    this.ctx = null;
    this.gen = 0;
    this.playing = false;
    this.sources = [];
  }

  ensureContext() {
    if (!this.ctx) {
      this.ctx = new AudioContext({ sampleRate: S.sr, latencyHint: "interactive" });
      // Chrome detaches a context that outputs pure silence from the real
      // device, and re-attaching (especially to Bluetooth) delays the next
      // sound by a second or two. An inaudible offset keeps the device open.
      const keepAlive = this.ctx.createConstantSource();
      keepAlive.offset.value = 1e-5; // -100 dBFS
      keepAlive.connect(this.ctx.destination);
      keepAlive.start();
    }
    if (this.ctx.state === "suspended") this.ctx.resume();
    return this.ctx;
  }

  async chunk(start, count, gen) {
    const res = await fetch(`/api/pcm?start=${start}&count=${count}`);
    const buf = await res.arrayBuffer();
    if (gen !== this.gen) return null;
    const pcm = new Int16Array(buf, 0, buf.byteLength >> 1);
    const n = pcm.length >> 1;
    if (n === 0) return null;
    const audio = this.ctx.createBuffer(2, n, S.sr);
    const l = audio.getChannelData(0);
    const r = audio.getChannelData(1);
    for (let i = 0; i < n; i++) {
      l[i] = pcm[2 * i] / 32768;
      r[i] = pcm[2 * i + 1] / 32768;
    }
    return audio;
  }

  // Plays [from, to). `onEnd` runs when playback reaches `to` by itself.
  async play(from, to, { preview = false, onEnd = null } = {}) {
    this.stop();
    const ctx = this.ensureContext();
    const gen = ++this.gen;
    this.playing = true;
    this.preview = preview;
    this.from = from;
    this.to = Math.min(to, S.frames);
    this.startTime = null;
    let next = from;
    let nextTime = 0;
    let size = Math.min(secs(0.25), this.to - from);
    const pump = async () => {
      // While the audio is still being decoded, play what there is and pick
      // up the rest as it arrives (decoding runs far ahead of playback).
      const limit = () => Math.min(this.to, S.decoded);
      while (gen === this.gen && next < limit() && (this.startTime === null || nextTime - ctx.currentTime < 1.5)) {
        const audio = await this.chunk(next, Math.min(size, limit() - next), gen);
        if (!audio) return;
        if (this.startTime === null) {
          this.startTime = ctx.currentTime + 0.03;
          nextTime = this.startTime;
        } else if (nextTime < ctx.currentTime) {
          // Playback caught up with decoding and paused; shift the timeline
          // by the pause so that the playhead stays on the sound.
          const gap = ctx.currentTime + 0.03 - nextTime;
          this.startTime += gap;
          nextTime += gap;
        }
        const src = ctx.createBufferSource();
        src.buffer = audio;
        src.connect(ctx.destination);
        src.start(nextTime);
        this.sources.push(src);
        src.onended = () => (this.sources = this.sources.filter((s) => s !== src));
        nextTime += audio.length / S.sr;
        next += audio.length;
        size = secs(1);
      }
    };
    this.timer = setInterval(() => {
      if (gen !== this.gen) return;
      if (this.startTime !== null && ctx.currentTime >= nextTime && next >= this.to) {
        this.stop();
        onEnd?.();
        return;
      }
      if (!this.pumping) {
        this.pumping = true;
        pump().finally(() => (this.pumping = false));
      }
    }, 50);
    this.pumping = true;
    await pump().finally(() => (this.pumping = false));
  }

  position() {
    if (!this.playing) return null;
    if (this.startTime === null) return this.from;
    // contextTime is the time of the sample leaving the device when
    // performanceTime was taken; extrapolate it to now, since it only moves in
    // render-quantum steps.
    const ts = this.ctx.getOutputTimestamp?.();
    let now;
    if (ts?.contextTime > 0) now = ts.contextTime + Math.max(0, (performance.now() - ts.performanceTime) / 1000);
    else now = this.ctx.currentTime - (this.ctx.outputLatency || 0) - (this.ctx.baseLatency || 0);
    const t = now - this.startTime;
    return clamp(this.from + Math.round(t * S.sr), this.from, this.to);
  }

  stop() {
    const pos = this.position();
    this.gen++;
    this.playing = false;
    clearInterval(this.timer);
    for (const s of this.sources) {
      try {
        s.stop();
      } catch {}
    }
    this.sources = [];
    return pos;
  }
}

const player = new Player();

function togglePlay() {
  if (player.playing) {
    const wasPreview = player.preview;
    const at = player.stop();
    if (!wasPreview && at !== null) S.pos = cueStart(at);
  } else {
    player.play(S.pos, S.frames, { onEnd: () => (S.pos = S.frames) });
  }
  draw();
}

// With `center`, the point listened around is brought to the middle of the
// view first, so the sound before and after it is on screen alike.
function preview(which, { center = false } = {}) {
  // While playing, the view follows the playhead and leaves the cursor where
  // playback started. Once that is off screen, preview from the playhead
  // (the centre of the view) instead of jumping back to it. A cursor put
  // somewhere else by a click is kept: it marks a place to come back to.
  const stale = S.pos === player.from;
  if (playing() && stale && S.sel.b <= S.sel.a && (S.pos < S.view.start || S.pos > viewEnd())) {
    S.pos = cueStart(player.position());
    S.sel = { a: S.pos, b: S.pos };
  }
  const { a, b } = selOrCursor();
  const len = secs(settings.preview);
  const ranges = [
    [a - len, a],
    [a, a + len],
    [b - len, b],
    [b, b + len],
  ];
  const [from, to] = ranges[which];
  // Normal playback may have scrolled the selection out of view.
  if (center) centerOn(which < 2 ? a : b);
  else ensureVisible(which < 2 ? a : b);
  player.play(Math.max(0, from), to, { preview: true, onEnd: draw });
  draw();
}

// Jumps the cursor; with `restart`, normal playback continues from there.
function setPos(f, { follow = true, restart = true } = {}) {
  S.pos = cueStart(f);
  if (restart && player.playing && !player.preview) player.play(S.pos, S.frames, { onEnd: () => (S.pos = S.frames) });
  if (follow) ensureVisible(S.pos);
  draw();
}

// ---------------------------------------------------------------- editing

const selOrCursor = () => (S.sel.b > S.sel.a ? S.sel : { a: S.pos, b: S.pos });

function pushUndo() {
  S.undo.push({ cues: [...S.cues], selectedCue: S.selectedCue });
  if (S.undo.length > 500) S.undo.shift();
  S.redo = [];
}

function restore(from, to) {
  const snap = from.pop();
  if (!snap) return;
  to.push({ cues: [...S.cues], selectedCue: S.selectedCue });
  S.cues = snap.cues;
  S.selectedCue = snap.selectedCue;
  renderTracks();
  draw();
}

// Clamps a cue so that split points stay in order.
function clampCue(i, c) {
  const lo = i > 0 ? S.cues[i - 1] + 1 : 0;
  const hi = i < S.cues.length - 1 ? S.cues[i + 1] - 1 : frameToCue(S.frames);
  return clamp(c, lo, hi);
}

function moveCue(i, frame, { undo = true } = {}) {
  if (i < 0) return;
  const c = clampCue(i, frameToCue(frame));
  if (c === S.cues[i]) return;
  if (undo) pushUndo();
  S.cues[i] = c;
  renderTracks();
  draw();
}

function selectCue(i, { jump = true } = {}) {
  S.selectedCue = i;
  // Jumping clears the selection, so that 1 and 2 preview around the split point.
  if (jump && i >= 0) {
    const f = cueToFrame(S.cues[i]);
    S.sel = { a: f, b: f };
    setPos(f);
  }
  renderTracks();
  draw();
}

// Where keys move from: the playhead while playing, as on a music player,
// rather than where playback started.
const playing = () => player.playing && !player.preview;
const here = () => (playing() ? player.position() : S.pos);

// [ goes back to the start of the current track, or to the previous one when
// already on its split point. While playing, it goes to the previous one within
// the first PREV_GRACE seconds of the track, as a music player does.
const PREV_GRACE = 3;
function neighbourCue(dir) {
  const at = here();
  if (dir < 0) {
    const started = playing()
      ? (i) => at - cueToFrame(S.cues[i]) >= secs(PREV_GRACE)
      : (i) => S.cues[i] < frameToCue(at);
    for (let i = S.cues.length - 1; i >= 0; i--) if (started(i)) return i;
    return 0;
  }
  for (let i = 0; i < S.cues.length; i++) if (S.cues[i] > frameToCue(at)) return i;
  return S.cues.length - 1;
}

// Holding 3 / 4 speeds up: the step doubles every half second after the first,
// up to 32 cue frames per key repeat, so long moves need no other keys.
const NUDGE_DELAY = 0.5;
const NUDGE_MAX = 32;
let nudgeHeld = 0;
function nudgeStep(e) {
  if (!e.repeat) nudgeHeld = performance.now();
  const t = (performance.now() - nudgeHeld) / 1000;
  return t < NUDGE_DELAY ? 1 : Math.min(NUDGE_MAX, 2 ** Math.floor(t / NUDGE_DELAY));
}

function nudgeSelection(frames) {
  if (S.sel.b > S.sel.a) {
    const len = S.sel.b - S.sel.a;
    const a = snap(clamp(S.sel.a + frames, 0, S.frames - len));
    S.sel = { a, b: snap(a + len) };
    S.pos = a;
    ensureVisible(a);
    draw();
  } else {
    setPos(S.pos + frames);
  }
}

const isDirty = () => S.cues.some((c, i) => c !== S.saved[i]);

async function save() {
  if (!isDirty()) {
    toast("Nothing to save");
    return;
  }
  const changed = S.cues.filter((c, i) => c !== S.saved[i]).length;
  let res;
  try {
    res = await fetch("/api/save", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ indexes: S.cues, cuePath: S.cuePath }),
    });
  } catch {
    serverLost();
    return;
  }
  const body = await res.json();
  if (!res.ok) {
    toast(`Save failed: ${body.error}`, { error: true });
    return;
  }
  S.saved = [...S.cues];
  toast(`Saved ${S.cueName} (${changed} split point${changed === 1 ? "" : "s"} changed)`);
  renderTracks();
  draw();
}

// Asks the server to show its file dialog, and starts over with the sheet
// chosen there. The page cannot show one itself: it would get the contents of
// the file but not its path, which the server needs to find the audio and to
// save in place.
let opening = false;
// Opens `path`, or the sheet chosen in the file dialog when there is none.
async function openFile(path) {
  closeRecentMenu();
  if (opening || lost) return;
  const unsaved = S.cues.filter((c, i) => c !== S.saved[i]).length;
  if (unsaved && !confirm(`Discard ${unsaved} unsaved split point${unsaved === 1 ? "" : "s"}?`)) return;
  opening = true;
  $("open").disabled = true;
  let res;
  try {
    res = await fetch("/api/open", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(path ? { path } : {}),
    });
  } catch {
    serverLost();
    return;
  } finally {
    opening = false;
    $("open").disabled = false;
  }
  const body = await res.json();
  if (!res.ok) {
    toast(`Cannot open: ${body.error}`, { error: true });
    return;
  }
  if (body.cancelled) return;
  // Start afresh in this page rather than reloading it: Safari kept showing
  // the previous sheet for two seconds while it tore the old page down.
  resetSheet();
  load();
}

// Forgets everything about the open sheet and shows the decoding notice.
function resetSheet() {
  player.stop();
  Object.assign(S, {
    frames: 0,
    decoded: 0,
    peaks: new Uint16Array(0),
    tracks: [],
    cues: [],
    loaded: [],
    saved: [],
    selectedCue: -1,
    pos: 0,
    sel: { a: 0, b: 0 },
    view: { start: 0, spp: 1 },
    undo: [],
    redo: [],
    drag: null,
    ready: false,
    cuePath: undefined,
    cueName: undefined,
    album: undefined,
  });
  overviewImage = null;
  titlesCache = { key: "", canvas: null };
  $("loading").textContent = "Loading…";
  $("loading").hidden = false;
  $("progress").hidden = true;
  $("title").textContent = "";
  $("files").textContent = "";
  $("files").parentElement.title = "";
  currentRow = -1;
  renderTracks();
  drawWave();
  draw();
}

// ---------------------------------------------------------------- recent sheets

async function fetchRecent() {
  try {
    return await (await fetch("/api/recent")).json();
  } catch {
    return [];
  }
}

// Fills `list` with a button for each recent sheet: its name, and the folder
// it is in, since mixes often share names.
function renderRecent(list, recent) {
  list.replaceChildren(
    ...recent.map(({ path, name, folder }) => {
      const item = document.createElement("button");
      item.className = "recent-item";
      item.setAttribute("role", "menuitem");
      item.title = path;
      const nameEl = document.createElement("span");
      nameEl.textContent = name;
      const folderEl = document.createElement("span");
      folderEl.className = "dim";
      folderEl.textContent = folder;
      item.append(nameEl, folderEl);
      item.addEventListener("click", () => openFile(path));
      return item;
    }),
  );
  if (!recent.length) {
    const none = document.createElement("div");
    none.className = "dim recent-none";
    none.textContent = "No recent cue sheets";
    list.append(none);
  }
}

async function toggleRecentMenu() {
  const menu = $("recent-menu");
  if (!menu.hidden) return closeRecentMenu();
  renderRecent(menu, await fetchRecent());
  menu.hidden = false;
  menu.querySelector("button")?.focus();
}

function closeRecentMenu() {
  $("recent-menu").hidden = true;
}

document.addEventListener("pointerdown", (e) => {
  if (!e.target.closest(".open-group")) closeRecentMenu();
});

let toastTimer;
function toast(text, { error = false, sticky = false } = {}) {
  const el = $("toast");
  el.textContent = text;
  el.classList.toggle("error", error);
  el.classList.add("show");
  clearTimeout(toastTimer);
  if (!sticky) toastTimer = setTimeout(() => el.classList.remove("show"), error ? 8000 : 2500);
}

// The server is gone (it exited, or was stopped): nothing can be saved from
// this page any more, so say so until the page is reloaded.
let lost = false;
function serverLost() {
  if (lost) return;
  lost = true;
  const unsaved = S.cues.filter((c, i) => c !== S.saved[i]).length;
  const note = unsaved ? ` ${unsaved} unsaved split point${unsaved === 1 ? "" : "s"} cannot be saved.` : "";
  toast(`The cue-edit server has stopped.${note} Start cue-edit again and reload.`, { error: true, sticky: true });
  document.title = `⚠ ${S.cueName ?? "cue-edit"}`;
}

// ---------------------------------------------------------------- view

const canvases = {
  overview: $("overview"),
  strip: $("strip"),
  wave: $("wave"),
  overlay: $("overlay"),
};

function resize() {
  for (const c of Object.values(canvases)) {
    const r = c.getBoundingClientRect();
    c.width = Math.max(1, Math.round(r.width * dpr()));
    c.height = Math.max(1, Math.round(r.height * dpr()));
  }
  overviewImage = null;
  clampView();
  drawWave();
  draw();
}

const waveWidth = () => canvases.wave.width;
const viewEnd = () => S.view.start + waveWidth() * S.view.spp;
const xOf = (f) => (f - S.view.start) / S.view.spp;
const frameAtX = (x) => clamp(Math.round(S.view.start + x * S.view.spp), 0, S.frames);
const maxSpp = () => Math.max(1, S.frames / waveWidth());
// Zooming in stops once a cue frame is 32 px wide; there is no finer detail.
const minSpp = () => S.sr / CUE_FPS / (32 * dpr());

// The view may run half a screen past either end of the file, so that the
// playhead can stay centred there too. Snapping the start to whole pixels
// keeps each column on the same frames while the waveform scrolls.
function clampView() {
  S.view.spp = clamp(S.view.spp, minSpp(), maxSpp());
  const half = (waveWidth() * S.view.spp) / 2;
  const start = clamp(S.view.start, -half, Math.max(-half, S.frames - half));
  S.view.start = Math.round(start / S.view.spp) * S.view.spp;
}

function setView(start, spp) {
  const prev = S.view;
  S.view = { start, spp };
  clampView();
  if (S.view.start !== prev.start || S.view.spp !== prev.spp) drawWave();
  draw();
}

function zoomAround(frame, factor) {
  const x = xOf(frame);
  const spp = clamp(S.view.spp * factor, minSpp(), maxSpp());
  setView(frame - x * spp, spp);
}

function zoomKey(factor) {
  const anchor = S.pos >= S.view.start && S.pos <= viewEnd() ? S.pos : (S.view.start + viewEnd()) / 2;
  zoomAround(anchor, factor);
}

function centerOn(f) {
  setView(f - (waveWidth() * S.view.spp) / 2, S.view.spp);
}

function ensureVisible(f) {
  const margin = (viewEnd() - S.view.start) * 0.05;
  if (f < S.view.start + margin || f > viewEnd() - margin) centerOn(f);
}

// ---------------------------------------------------------------- drawing

const COLORS = {
  wave: "#5b9bd5",
  sel: "rgba(240, 180, 41, 0.22)",
  cursor: "#ffffff",
  playhead: "#5ce07a",
  cue: "rgba(255, 120, 120, 0.75)",
  cueEdited: "#f0b429",
  cueSelected: "#ff5c5c",
  text: "#d8dbe2",
  dim: "#7d8390",
};

// Peaks hold the largest absolute sample of each cue frame (1/75 s): detail
// finer than a cue sheet can express is not worth showing.
function cueRange(k0, k1) {
  const p = S.peaks;
  let peak = -1;
  for (let k = Math.max(0, k0); k < k1 && k < p.length; k++) if (p[k] > peak) peak = p[k];
  return peak;
}

function frameRange(f0, f1) {
  const k0 = frameToCue(f0);
  return cueRange(k0, Math.max(k0 + 1, frameToCue(f1)));
}

// Bar height (0–1) for a peak. On the dB scale (as in mp3DirectCut) the axis
// runs from -DB_RANGE dB at the bottom to 0 dB at the top, so fades and
// reverb tails stay visible; the linear scale is proportional to amplitude.
const DB_RANGE = 48;
const DB_LINES = [-6, -12, -18, -24, -36];
function level(peak) {
  if (settings.scale !== "db") return peak / 32768;
  const db = 20 * Math.log10(Math.max(peak, 1) / 32768);
  return clamp((db + DB_RANGE) / DB_RANGE, 0, 1);
}

// Draws a bar for `peak` over columns [x0, x1): rising from the bottom on the
// dB scale, mirrored around the middle on the linear one.
function drawBar(g, h, x0, x1, peak) {
  const v = level(peak) * (h - 2);
  if (settings.scale === "db") g.fillRect(x0, h - v, x1 - x0, Math.max(1, v));
  else g.fillRect(x0, (h - v) / 2, x1 - x0, Math.max(1, v));
}

function drawWave() {
  const c = canvases.wave;
  const g = c.getContext("2d");
  g.clearRect(0, 0, c.width, c.height);
  if (!S.ready) return;
  const d = dpr();
  g.fillStyle = COLORS.wave;
  const pxPerCue = S.sr / CUE_FPS / S.view.spp;
  if (pxPerCue >= 2) {
    // Zoomed in: one bar per cue frame, the way mp3DirectCut shows frames.
    const gap = pxPerCue >= 6 ? 1 : 0;
    const k1 = frameToCue(Math.min(S.frames, viewEnd()));
    for (let k = Math.max(0, frameToCue(S.view.start)); k <= k1; k++) {
      const peak = cueRange(k, k + 1);
      if (peak < 0) continue;
      const x0 = Math.round(xOf(cueToFrame(k)));
      const x1 = Math.round(xOf(cueToFrame(k + 1)));
      drawBar(g, c.height, x0, Math.max(x0 + 1, x1 - gap), peak);
    }
  } else {
    for (let x = 0; x < c.width; x++) {
      const f0 = S.view.start + x * S.view.spp;
      if (f0 >= S.frames) break;
      const peak = frameRange(f0, f0 + S.view.spp);
      if (peak >= 0) drawBar(g, c.height, x, x + 1, peak);
    }
  }
  g.font = `${10 * d}px -apple-system, sans-serif`;
  g.textAlign = "right";
  g.textBaseline = "middle";
  if (settings.scale === "db") {
    for (const db of DB_LINES) {
      const y = Math.round(c.height - ((db + DB_RANGE) / DB_RANGE) * (c.height - 2));
      g.fillStyle = "rgba(255,255,255,0.10)";
      g.fillRect(0, y, c.width, 1);
      g.fillStyle = COLORS.dim;
      g.fillText(`${db} dB`, c.width - 4 * d, y - 7 * d);
    }
  } else {
    g.fillStyle = "rgba(255,255,255,0.08)";
    g.fillRect(0, c.height / 2, c.width, 1);
  }
  g.textAlign = "left";
}

let overviewImage = null;
function drawOverview() {
  const c = canvases.overview;
  const g = c.getContext("2d");
  if (!S.ready) {
    g.clearRect(0, 0, c.width, c.height);
    return;
  }
  if (!overviewImage) {
    overviewImage = document.createElement("canvas");
    overviewImage.width = c.width;
    overviewImage.height = c.height;
    const o = overviewImage.getContext("2d");
    const spp = S.frames / c.width;
    o.fillStyle = "#2b4a68";
    for (let x = 0; x < c.width; x++) {
      const peak = frameRange(x * spp, (x + 1) * spp);
      if (peak >= 0) drawBar(o, c.height, x, x + 1, peak);
    }
  }
  g.clearRect(0, 0, c.width, c.height);
  g.drawImage(overviewImage, 0, 0);
  g.drawImage(overviewTitles(c), 0, 0);
  const k = c.width / S.frames;
  g.fillStyle = "rgba(255,255,255,0.12)";
  g.strokeStyle = "rgba(255,255,255,0.5)";
  const vx = S.view.start * k;
  const vw = Math.max(2, (viewEnd() - S.view.start) * k);
  g.fillRect(vx, 0, vw, c.height);
  g.strokeRect(vx + 0.5, 0.5, vw - 1, c.height - 1);
  S.cues.forEach((cue, i) => {
    g.fillStyle = cueColor(i);
    g.fillRect(Math.round(cueToFrame(cue) * k), 0, 1, c.height);
  });
  // What cannot be played yet (still being decoded) is shaded.
  if (S.decoded < S.frames) {
    g.fillStyle = "rgba(0, 0, 0, 0.45)";
    const x = Math.round(S.decoded * k);
    g.fillRect(x, 0, c.width - x, c.height);
  }
  const ph = head;
  g.fillStyle = ph !== null ? COLORS.playhead : COLORS.cursor;
  g.fillRect(Math.round((ph ?? S.pos) * k), 0, 1, c.height);
}

// Track titles written into their spans of the overview, wrapped to the span
// width as mp3DirectCut does. Cached until a split point moves or it resizes.
let titlesCache = { key: "", canvas: null };
function overviewTitles(c) {
  const key = `${c.width}x${c.height}:${S.frames}:${S.cues.join(",")}`;
  if (titlesCache.key === key) return titlesCache.canvas;
  const canvas = document.createElement("canvas");
  canvas.width = c.width;
  canvas.height = c.height;
  const g = canvas.getContext("2d");
  const d = dpr();
  const size = 11 * d;
  const lineH = Math.round(size * 1.2);
  const maxLines = Math.max(1, Math.floor((c.height - 4 * d) / lineH));
  g.font = `${size}px -apple-system, sans-serif`;
  g.fillStyle = COLORS.text;
  g.textBaseline = "top";
  const k = c.width / S.frames;
  S.cues.forEach((cue, i) => {
    const x0 = cueToFrame(cue) * k + 3 * d;
    const x1 = (i + 1 < S.cues.length ? cueToFrame(S.cues[i + 1]) : S.frames) * k - 2 * d;
    const t = S.tracks[i];
    const lines = wrapText(g, t.title || t.performer || trackNumber(t), x1 - x0, maxLines);
    lines.forEach((line, n) => g.fillText(line, x0, 2 * d + n * lineH));
  });
  titlesCache = { key, canvas };
  return canvas;
}

// Breaks `text` into at most `maxLines` lines of `width`; the last line is
// shortened with an ellipsis if text remains.
function wrapText(g, text, width, maxLines) {
  if (width < g.measureText("W").width) return [];
  const lines = [];
  let rest = text.trim();
  while (rest && lines.length < maxLines) {
    if (lines.length === maxLines - 1 || g.measureText(rest).width <= width) {
      const line = fitText(g, rest, width);
      if (line) lines.push(line);
      break;
    }
    // Longest prefix that fits, preferably ending at a space.
    let n = 1;
    while (n < rest.length && g.measureText(rest.slice(0, n + 1)).width <= width) n++;
    const space = rest.lastIndexOf(" ", n);
    const cut = space > 0 ? space : n;
    lines.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  return lines;
}

function cueColor(i) {
  if (i === S.selectedCue) return COLORS.cueSelected;
  if (S.cues[i] !== S.loaded[i]) return COLORS.cueEdited;
  return COLORS.cue;
}

const TICKS = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200];
const RULER_H = 18;

function drawStrip() {
  const c = canvases.strip;
  const g = c.getContext("2d");
  const d = dpr();
  g.clearRect(0, 0, c.width, c.height);
  if (!S.ready) return;
  const pxPerSec = S.sr / S.view.spp / d; // CSS px per second
  const step = TICKS.find((t) => t * pxPerSec >= 90) ?? TICKS.at(-1);
  g.font = `${11 * d}px -apple-system, sans-serif`;
  g.fillStyle = COLORS.dim;
  g.textBaseline = "top";
  const t0 = Math.max(0, Math.floor(S.view.start / S.sr / step) * step);
  for (let t = t0; t * S.sr <= viewEnd(); t += step) {
    const x = Math.round(xOf(t * S.sr));
    g.fillRect(x, 0, 1, 5 * d);
    const label = step < 1 ? fmtTime(secs(t)) : fmtTime(secs(t)).replace(/\.000$/, "");
    g.fillText(label, x + 3 * d, 2 * d);
  }
  const y0 = RULER_H * d;
  const w = 9 * d;
  const xs = S.cues.map((cue) => Math.round(xOf(cueToFrame(cue))));
  xs.forEach((x, i) => {
    if (x < -w || x > c.width + w) return;
    g.fillStyle = cueColor(i);
    g.beginPath();
    g.moveTo(x - w / 2, y0);
    g.lineTo(x + w / 2, y0);
    g.lineTo(x + w / 2, c.height - 8 * d);
    g.lineTo(x, c.height);
    g.lineTo(x - w / 2, c.height - 8 * d);
    g.closePath();
    g.fill();
  });
}

const trackNumber = (t) => String(t.number).padStart(2, "0");
const trackName = (t) => [t.performer, t.title].filter(Boolean).join(" - ");

// Shortens `text` with an ellipsis to fit `width`; "" when not even two
// characters fit.
function fitText(g, text, width) {
  if (g.measureText(text).width <= width) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (g.measureText(`${text.slice(0, mid)}…`).width <= width) lo = mid;
    else hi = mid - 1;
  }
  return lo >= 2 ? `${text.slice(0, lo)}…` : "";
}

function drawOverlay() {
  const c = canvases.overlay;
  const g = c.getContext("2d");
  g.clearRect(0, 0, c.width, c.height);
  if (!S.ready) return;
  const d = dpr();
  if (S.sel.b > S.sel.a) {
    const x0 = xOf(S.sel.a);
    const x1 = xOf(S.sel.b);
    g.fillStyle = COLORS.sel;
    g.fillRect(x0, 0, Math.max(1, x1 - x0), c.height);
  }
  S.cues.forEach((cue, i) => {
    const x = Math.round(xOf(cueToFrame(cue)));
    if (x < 0 || x > c.width) return;
    g.fillStyle = cueColor(i);
    g.fillRect(x, 0, i === S.selectedCue ? 2 * d : d, c.height);
  });
  drawTrackLabels(g, c, d);
  g.fillStyle = COLORS.cursor;
  g.fillRect(Math.round(xOf(S.pos)), 0, d, c.height);
  const ph = head;
  if (ph !== null) {
    g.fillStyle = COLORS.playhead;
    g.fillRect(Math.round(xOf(ph)), 0, d, c.height);
  }
}

// Big labels over the waveform, as mp3DirectCut shows them: the track at the
// cursor (or the playhead) and the time elapsed since its split point, with
// the album and "Artist - Title" above it. They sit at the bottom left, where
// the bars are always full: the peaks at the top are what matters.
function drawTrackLabels(g, c, d) {
  const at = head ?? S.pos;
  let i = 0;
  while (i + 1 < S.cues.length && cueToFrame(S.cues[i + 1]) <= at) i++;
  const t = S.tracks[i];
  const elapsed = Math.max(0, at - cueToFrame(S.cues[i])) / S.sr;
  const min = Math.floor(elapsed / 60);
  const sec = (elapsed % 60).toFixed(2).padStart(5, "0");
  const cssH = c.height / d;
  const big = clamp(cssH * 0.2, 24, 96) * d;
  const small = clamp(cssH * 0.06, 13, 28) * d;
  const pad = 10 * d;
  g.save();
  g.shadowColor = "rgba(0, 0, 0, 0.8)";
  g.shadowBlur = 4 * d;
  g.textBaseline = "bottom";
  let y = c.height - pad * 0.6;
  g.font = `600 ${big}px -apple-system, sans-serif`;
  g.fillStyle = "#ffe066";
  g.fillText(`${trackNumber(t)} > ${min}'${sec}`, pad, y);
  y -= big * 1.05;
  g.font = `${small}px -apple-system, sans-serif`;
  g.fillStyle = "rgba(216, 219, 226, 0.85)";
  const width = c.width - 2 * pad;
  g.fillText(fitText(g, trackName(t), width), pad, y);
  if (S.album) g.fillText(fitText(g, S.album, width), pad, y - small * 1.25);
  g.restore();
}

function updateReadout() {
  $("pos").textContent = `${fmtTime(S.pos)} (${fmtCue(frameToCue(S.pos))})`;
  $("sel").textContent =
    S.sel.b > S.sel.a ? `${fmtTime(S.sel.a)} – ${fmtTime(S.sel.b)} (${((S.sel.b - S.sel.a) / S.sr).toFixed(3)} s)` : "-";
  $("zoom").textContent = `${((viewEnd() - S.view.start) / S.sr).toFixed(2)} s`;
  const dirty = isDirty();
  $("save").disabled = !dirty;
  document.title = `${lost ? "⚠ " : dirty ? "● " : ""}${S.cueName ?? "cue-edit"}`;
}

let currentRow = -1;
function updateCurrentRow() {
  const here = frameToCue(head ?? S.pos);
  let cur = -1;
  for (let i = 0; i < S.cues.length && S.cues[i] <= here; i++) cur = i;
  updateInfo(cur);
  if (cur === currentRow) return;
  const rows = $("track-rows").children;
  rows[currentRow]?.classList.remove("current");
  rows[cur]?.classList.add("current");
  currentRow = cur;
  revealRows(cur);
}

// How many of the tracks after the current one stay in sight, so that what
// comes next can be read before it starts.
const LOOKAHEAD = 3;

// Scrolls the track list so that row `i` and the LOOKAHEAD rows after it can
// be seen, under the sticky heading. When they do not all fit, row `i` wins.
function revealRows(i) {
  const box = $("tracks");
  const rows = $("track-rows").children;
  const row = rows[i];
  if (!row) return;
  const last = rows[Math.min(i + LOOKAHEAD, rows.length - 1)];
  const headH = box.querySelector("thead").offsetHeight;
  let top = box.scrollTop;
  const bottom = last.offsetTop + last.offsetHeight;
  if (bottom > top + box.clientHeight) top = bottom - box.clientHeight;
  if (row.offsetTop - headH < top) top = row.offsetTop - headH;
  if (top !== box.scrollTop) box.scrollTop = top;
}

// The panel beside the track list: the track at the cursor (or the
// playhead), how far into it, and the sheet as a whole. Written only when the
// text changes, as this runs on every frame during playback.
const infoText = {};
function setInfo(id, text) {
  if (infoText[id] === text) return;
  infoText[id] = text;
  $(id).textContent = text;
}

function updateInfo(cur) {
  const n = S.tracks.length;
  const t = S.tracks[cur];
  if (!S.ready || !t) {
    setInfo("now-track", n ? `${n} tracks` : "");
    setInfo("now-name", "");
    setInfo("now-time", "");
  } else {
    const at = head ?? S.pos;
    const start = cueToFrame(S.cues[cur]);
    const end = cur + 1 < n ? cueToFrame(S.cues[cur + 1]) : S.frames;
    setInfo("now-track", `Track ${trackNumber(t)} / ${n}`);
    setInfo("now-name", trackName(t));
    setInfo("now-time", `${fmtTime(at - start)} / ${fmtTime(end - start)}`);
  }
  const moved = S.cues.filter((c, i) => c !== S.loaded[i]).length;
  const parts = [];
  if (n) parts.push(`${n} tracks`);
  if (S.frames) parts.push(fmtTime(S.frames));
  if (moved) parts.push(`${moved} split point${moved > 1 ? "s" : ""} moved`);
  setInfo("summary", parts.join(" · "));
}

// Playhead for the frame being drawn. Read once per frame: the output clock
// advances between calls, and the scroll and the line must agree.
let head = null;
let drawQueued = false;
function draw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => {
    drawQueued = false;
    head = player.position();
    const ph = head;
    if (ph !== null && !player.preview && !S.drag) {
      // Keep the playhead centred and scroll the waveform under it.
      setView(ph - (waveWidth() * S.view.spp) / 2, S.view.spp);
    }
    drawOverlay();
    drawStrip();
    drawOverview();
    updateReadout();
    updateCurrentRow();
    if (player.playing) draw();
  });
}

function renderTracks() {
  const body = $("track-rows");
  body.replaceChildren(
    ...S.tracks.map((t, i) => {
      const tr = document.createElement("tr");
      const delta = (S.cues[i] - S.loaded[i]) / CUE_FPS;
      if (S.cues[i] !== S.loaded[i]) tr.classList.add("edited");
      if (i === S.selectedCue) tr.classList.add("selected");
      const name = [t.performer, t.title].filter(Boolean).join(" – ");
      for (const text of [t.number, fmtCue(S.cues[i]), delta ? `${delta > 0 ? "+" : ""}${delta.toFixed(2)}` : "", name]) {
        const td = document.createElement("td");
        td.textContent = text;
        tr.append(td);
      }
      tr.addEventListener("click", () => selectCue(i));
      return tr;
    }),
  );
  // The rows are new: mark the current one again without scrolling to it, so
  // that an edit does not pull the list away from the split point at hand.
  body.children[currentRow]?.classList.add("current");
  revealRows(S.selectedCue);
}

// ---------------------------------------------------------------- mouse

// Synthetic pointer events (tests) cannot be captured.
function capture(el, id) {
  try {
    el.setPointerCapture(id);
  } catch {}
}

const devX = (e, el) => (e.clientX - el.getBoundingClientRect().left) * dpr();

function nearestCue(frame) {
  let best = -1;
  let dist = Infinity;
  S.cues.forEach((c, i) => {
    const d = Math.abs(cueToFrame(c) - frame);
    if (d < dist) {
      dist = d;
      best = i;
    }
  });
  return best;
}

function startCueDrag(i, e, el) {
  S.drag = { kind: "cue", i, orig: S.cues[i], el, pointerId: e.pointerId };
  S.selectedCue = i;
  capture(el, e.pointerId);
  renderTracks();
  draw();
}

function endCueDrag(commit) {
  const d = S.drag;
  if (!d || d.kind !== "cue") return;
  S.drag = null;
  const moved = S.cues[d.i];
  S.cues[d.i] = d.orig;
  if (commit && moved !== d.orig) {
    pushUndo();
    S.cues[d.i] = moved;
  }
  if (d.el.hasPointerCapture(d.pointerId)) d.el.releasePointerCapture(d.pointerId);
  renderTracks();
  draw();
}

const overlay = canvases.overlay;
overlay.addEventListener("contextmenu", (e) => e.preventDefault());
canvases.strip.addEventListener("contextmenu", (e) => e.preventDefault());

overlay.addEventListener("pointerdown", (e) => {
  if (!S.ready) return;
  const f = frameAtX(devX(e, overlay));
  if (e.button === 2 || (e.button === 0 && e.altKey)) {
    startCueDrag(nearestCue(f), e, overlay);
    return;
  }
  if (e.button !== 0) return;
  capture(overlay, e.pointerId);
  if (e.shiftKey && S.sel.b > S.sel.a) {
    const anchor = Math.abs(f - S.sel.a) < Math.abs(f - S.sel.b) ? S.sel.b : S.sel.a;
    S.drag = { kind: "select", anchor, x: e.clientX, moved: true };
    S.sel = selectRange(anchor, f);
  } else {
    // The selection is left alone until the pointer moves or is released, so
    // that a click inside it keeps it (see clickAt).
    S.drag = { kind: "select", anchor: f, x: e.clientX, moved: false };
  }
  draw();
});

overlay.addEventListener("pointermove", (e) => {
  const d = S.drag;
  if (!d) {
    overlay.style.cursor = e.altKey ? "ew-resize" : "text";
    return;
  }
  const f = frameAtX(devX(e, overlay));
  if (d.kind === "cue") {
    S.cues[d.i] = clampCue(d.i, frameToCue(f));
  } else if (d.kind === "select") {
    if (Math.abs(e.clientX - d.x) > 2) d.moved = true;
    if (!d.moved) return;
    S.sel = selectRange(d.anchor, f);
    S.pos = S.sel.a;
  }
  renderTracksSoon();
  draw();
});

overlay.addEventListener("pointerup", () => {
  const d = S.drag;
  if (!d) return;
  if (d.kind === "cue") return endCueDrag(true);
  S.drag = null;
  // Editing in the waveform leaves playback running where it is.
  if (!d.moved) return clickAt(d.anchor, { restart: false });
  // A new selection usually brackets a transition: pick the split point
  // nearest to it so that ↑ while dragging acts on it right away.
  S.selectedCue = nearestCue(S.sel.a);
  renderTracks();
  setPos(S.sel.a, { follow: false, restart: false });
});

// A click moves the cursor; outside the selection it also clears it.
function clickAt(f, { restart = true } = {}) {
  f = cueStart(f);
  if (f < S.sel.a || f > S.sel.b) S.sel = { a: f, b: f };
  setPos(f, { follow: false, restart });
}

let renderQueued = false;
function renderTracksSoon() {
  if (renderQueued || S.drag?.kind !== "cue") return;
  renderQueued = true;
  setTimeout(() => {
    renderQueued = false;
    renderTracks();
  }, 100);
}

const strip = canvases.strip;
strip.addEventListener("pointerdown", (e) => {
  if (!S.ready) return;
  const x = devX(e, strip);
  let hit = -1;
  let dist = 8 * dpr();
  S.cues.forEach((c, i) => {
    const d = Math.abs(xOf(cueToFrame(c)) - x);
    if (d <= dist) {
      dist = d;
      hit = i;
    }
  });
  if (hit >= 0) startCueDrag(hit, e, strip);
  else if (e.button === 0) clickAt(frameAtX(x), { restart: false });
});
strip.addEventListener("pointermove", (e) => {
  if (S.drag?.kind !== "cue") return;
  const d = S.drag;
  S.cues[d.i] = clampCue(d.i, frameToCue(frameAtX(devX(e, strip))));
  renderTracksSoon();
  draw();
});
strip.addEventListener("pointerup", () => endCueDrag(true));

const overview = canvases.overview;
const overviewFrame = (e) => clamp((devX(e, overview) / overview.width) * S.frames, 0, S.frames);

// Clicking the overview moves the cursor there (playback continues from it).
// While dragging, only the view and the cursor follow; playback restarts once
// on release instead of on every move.
overview.addEventListener("pointerdown", (e) => {
  if (!S.ready || e.button !== 0) return;
  capture(overview, e.pointerId);
  S.drag = { kind: "overview" };
  // Navigation only: the selection stays where it is.
  setPos(overviewFrame(e), { follow: false });
  centerOn(S.pos);
});
overview.addEventListener("pointermove", (e) => {
  if (S.drag?.kind !== "overview") return;
  S.drag.moved = true;
  S.pos = cueStart(overviewFrame(e));
  centerOn(S.pos);
});
overview.addEventListener("pointerup", () => {
  const moved = S.drag?.kind === "overview" && S.drag.moved;
  S.drag = null;
  if (moved) setPos(S.pos, { follow: false });
});

function onWheel(e) {
  if (!S.ready) return;
  e.preventDefault();
  const unit = e.deltaMode === 1 ? 16 : 1;
  if (e.ctrlKey) {
    const target = e.currentTarget === overview ? overlay : e.currentTarget;
    zoomAround(frameAtX(devX(e, target)), Math.exp(e.deltaY * unit * 0.01));
    return;
  }
  const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  setView(S.view.start + delta * unit * dpr() * S.view.spp, S.view.spp);
}
for (const el of [overlay, strip, overview]) el.addEventListener("wheel", onWheel, { passive: false });

// ---------------------------------------------------------------- keyboard

// With a Japanese IME on, `key` is "Process"; fall back to the physical key.
const CODE_KEYS = { Comma: ",", Period: ".", BracketLeft: "[", BracketRight: "]", Slash: "?", Equal: "=", Minus: "-" };

// Normalizes to a `code`-style name, preferring `key` so that the layout the
// user types on decides; `code` is used only when `key` says nothing useful
// (an IME swallowing it, or ⇧ turning a digit into a symbol).
function codeOf(e) {
  if (/^[a-z]$/i.test(e.key)) return `Key${e.key.toUpperCase()}`;
  if (/^[0-9]$/.test(e.key)) return `Digit${e.key}`;
  if (e.key === " ") return "Space";
  if (/^(Arrow\w+|F\d+|Page\w+|Escape)$/.test(e.key)) return e.key;
  return e.code;
}

// Left-hand aliases, so that one hand can stay on the trackpad: with Space
// and 1–4, everything needed to refine split points sits under the left hand.
// A S select the previous / next split point, D moves one there (as M), and
// Q W E R, Z X C stand for ← → ↑ ↓, O I, 0, and G for ?. Modifiers carry
// over (⇧Q is ⇧←).
const LEFT_HAND = {
  KeyQ: "ArrowLeft",
  KeyW: "ArrowRight",
  KeyE: "ArrowUp",
  KeyR: "ArrowDown",
  KeyD: "KeyM",
  KeyZ: "KeyO",
  KeyX: "KeyI",
  KeyC: "Digit0",
};

window.addEventListener("keydown", (e) => {
  if (e.target instanceof HTMLInputElement || $("help").open) return;
  // The recent menu takes the keys while it is open: ↑ ↓ pick, Esc closes.
  if (!$("recent-menu").hidden) {
    const items = [...$("recent-menu").querySelectorAll("button")];
    const at = items.indexOf(document.activeElement);
    if (e.key === "Escape") closeRecentMenu();
    else if (e.key === "ArrowDown") items[(at + 1) % items.length]?.focus();
    else if (e.key === "ArrowUp") items[(at - 1 + items.length) % items.length]?.focus();
    else if (e.key !== "Enter") return;
    // Enter on a focused item clicks it; everything else is handled above.
    if (e.key !== "Enter") e.preventDefault();
    return;
  }
  // ⌘O works on the empty page too.
  if (e.metaKey && codeOf(e) === "KeyO") {
    e.preventDefault();
    openFile();
    return;
  }
  if (!S.ready) return;
  const key = e.key === "Process" || e.isComposing ? CODE_KEYS[e.code] ?? e.code : e.key;
  const raw = codeOf(e);
  const code = e.metaKey ? raw : (LEFT_HAND[raw] ?? raw);
  const step = (s) => secs(s);
  let handled = true;

  if (e.metaKey) {
    if (code === "KeyS") save();
    else if (code === "KeyZ") e.shiftKey ? restore(S.redo, S.undo) : restore(S.undo, S.redo);
    else handled = false;
    if (handled) e.preventDefault();
    return;
  }

  // While a split point is being dragged, ↑ / ↓ drop it on the selection edges.
  if (S.drag?.kind === "cue") {
    const { a, b } = selOrCursor();
    if (code === "ArrowUp") S.cues[S.drag.i] = clampCue(S.drag.i, frameToCue(a));
    else if (code === "ArrowDown") S.cues[S.drag.i] = clampCue(S.drag.i, frameToCue(b));
    if (code === "ArrowUp" || code === "ArrowDown") endCueDrag(true);
    else if (code === "Escape") endCueDrag(false);
    e.preventDefault();
    return;
  }

  switch (code) {
    case "Space":
      togglePlay();
      break;
    case "ArrowLeft":
    case "ArrowRight": {
      const dir = code === "ArrowLeft" ? -1 : 1;
      if (e.ctrlKey) selectCue(neighbourCue(dir));
      else if (e.altKey) setPos(here() + dir * step(settings.large));
      else if (e.shiftKey) setPos(cueToFrame(frameToCue(here()) + dir));
      else setPos(here() + dir * step(settings.small));
      break;
    }
    case "PageUp":
    case "PageDown":
      setPos(here() + (code === "PageUp" ? -1 : 1) * step(settings.large));
      break;
    // Selection edges, or the ends of the file when nothing is selected.
    case "ArrowUp":
      setPos(S.sel.b > S.sel.a ? S.sel.a : 0);
      break;
    case "ArrowDown":
      setPos(S.sel.b > S.sel.a ? S.sel.b : S.frames);
      break;
    case "F5":
    case "F6":
    case "F7":
    case "F8":
      preview(Number(code[1]) - 5);
      break;
    // 1 2 listen before / from the selection start, 3 4 move the selection:
    // everything needed to refine a split point sits under four fingers.
    case "Digit1":
    case "Digit2":
      preview(Number(code[5]) - 1, { center: true });
      break;
    case "Digit3":
    case "Digit4":
      nudgeSelection((code === "Digit3" ? -1 : 1) * (e.shiftKey ? 10 : 1) * nudgeStep(e) * (S.sr / CUE_FPS));
      break;
    case "Digit0":
      setView(0, maxSpp());
      break;
    case "KeyI":
      zoomKey(0.5);
      break;
    case "KeyO":
      zoomKey(2);
      break;
    case "KeyL":
      settings.scale = settings.scale === "db" ? "linear" : "db";
      localStorage.setItem("cue-edit:settings", JSON.stringify(settings));
      overviewImage = null;
      drawWave();
      draw();
      toast(settings.scale === "db" ? "Waveform: dB scale" : "Waveform: linear scale");
      break;
    // The split point nearest to where it goes, not the selected one: one
    // left selected from earlier would otherwise jump here by surprise.
    case "KeyM": {
      const { a, b } = selOrCursor();
      const f = e.shiftKey ? b : a;
      const i = nearestCue(f);
      S.selectedCue = i;
      moveCue(i, f);
      renderTracks();
      draw();
      break;
    }
    case "Escape":
      S.sel = { a: S.pos, b: S.pos };
      draw();
      break;
    // The left-hand [ ].
    case "KeyA":
    case "KeyS":
      selectCue(neighbourCue(code === "KeyA" ? -1 : 1));
      break;
    // The left-hand ?.
    case "KeyG":
      openHelp();
      break;
    default:
      handled = false;
  }

  if (!handled) {
    handled = true;
    switch (key) {
      case ",":
      case "<":
      case ".":
      case ">":
        nudgeSelection((key === "," || key === "<" ? -1 : 1) * (e.shiftKey ? 10 : 1) * nudgeStep(e) * (S.sr / CUE_FPS));
        break;
      case "[":
        selectCue(neighbourCue(-1));
        break;
      case "]":
        selectCue(neighbourCue(1));
        break;
      case "=":
      case "+":
        zoomKey(0.5);
        break;
      case "-":
        zoomKey(2);
        break;
      case "?":
        openHelp();
        break;
      default:
        handled = false;
    }
  }
  if (handled) e.preventDefault();
});

// ---------------------------------------------------------------- help & settings

function openHelp() {
  const form = $("settings");
  for (const k of Object.keys(DEFAULT_SETTINGS)) if (form.elements[k]) form.elements[k].value = settings[k];
  $("help").showModal();
  // showModal focuses the first settings field, which would then take the
  // next ? as typing; keep the focus on the dialog itself instead.
  $("help").focus();
}
$("help-button").addEventListener("click", openHelp);
// ? (or G) closes the help as it opened it, even from a settings field (they
// only take numbers, so neither key there is ever meant as input).
$("help").addEventListener("keydown", (e) => {
  const key = e.key === "Process" || e.isComposing ? CODE_KEYS[e.code] : e.key;
  if (!(key === "?" || codeOf(e) === "KeyG") || e.metaKey || e.ctrlKey || e.altKey) return;
  // Stop it here, or the window handler would see a closed help and reopen it.
  e.preventDefault();
  e.stopPropagation();
  $("help").close();
});
$("settings").addEventListener("input", (e) => {
  const v = Number(e.target.value);
  if (v > 0) {
    settings[e.target.name] = v;
    localStorage.setItem("cue-edit:settings", JSON.stringify(settings));
  }
});
$("save").addEventListener("click", save);
$("open").addEventListener("click", () => openFile());
$("recent").addEventListener("click", toggleRecentMenu);

window.addEventListener("beforeunload", (e) => {
  if (isDirty()) e.preventDefault();
});
window.addEventListener("pagehide", () => navigator.sendBeacon("/api/bye"));
// Keep the server alive while the page is open; it exits when the pings stop.
// A hidden page may not ping at all (Safari stops the timers of background
// tabs), so it tells the server when it goes to the background, which then
// waits much longer, and pings as soon as it is back.
function ping() {
  const url = `/api/ping?hidden=${document.hidden ? 1 : 0}`;
  if (document.hidden) {
    navigator.sendBeacon(url);
    return;
  }
  fetch(url, { method: "POST" })
    .then((res) => {
      if (!res.ok) throw new Error(res.statusText);
    })
    .catch(serverLost);
}
setInterval(ping, 30 * 1000);
document.addEventListener("visibilitychange", ping);

// Open the audio device on the first gesture (autoplay rules require one), so
// that the first Space does not wait for it. Release it while the tab is hidden.
for (const type of ["pointerdown", "keydown"]) {
  window.addEventListener(type, () => player.ensureContext(), { once: true, capture: true });
}
document.addEventListener("visibilitychange", () => {
  if (!player.ctx) return;
  if (document.hidden && !player.playing) player.ctx.suspend();
  else if (!document.hidden) player.ctx.resume();
});
// The header may wrap onto two lines, so watch the waveform box itself.
new ResizeObserver(() => resize()).observe($("wave-box"));

// ---------------------------------------------------------------- start

// Bumped by each load, so that one started for an earlier sheet stops.
let loadGen = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The page is usable as soon as the sheet is known: the waveform fills in and
// playback reaches further while the server decodes (or straight away when
// it has the peaks from an earlier run).
async function load() {
  const gen = ++loadGen;
  const info = await (await fetch("/api/info")).json();
  if (gen !== loadGen) return;
  // A server started before an update sends peaks this page cannot read.
  if (info.peaks !== "cue-frame-u16" || info.peakCount === undefined) {
    $("loading").textContent = "The cue-edit server is older than this page. Restart cue-edit and reload.";
    return;
  }
  if (!info.cuePath) return showEmpty(gen);
  if (info.error) {
    $("loading").textContent = `Decoding failed: ${info.error}`;
    return;
  }
  S.sr = info.sampleRate;
  // The audio context runs at the rate of the sheet it was made for; another
  // rate would play too fast or too slow.
  if (player.ctx && player.ctx.sampleRate !== S.sr) {
    player.ctx.close();
    player.ctx = null;
  }
  S.tracks = info.tracks;
  S.cues = info.tracks.map((t) => t.index);
  // A server older than this page sends no baseline; fall back to the cues as
  // opened, as before.
  S.loaded = info.baseline?.length === S.cues.length ? info.baseline : [...S.cues];
  S.saved = [...S.cues];
  $("delta-head").title = info.baselineSource
    ? `Change from ${info.baselineSource} (the sheet before the first save)`
    : "Change from the sheet as opened";
  S.cuePath = info.cuePath;
  S.cueName = info.cueName;
  S.album = info.title;
  $("title").textContent = [info.performer, info.title].filter(Boolean).join(" – ") || info.cueName;
  $("files").parentElement.title = `${info.cuePath}\n${info.audioName}`;
  S.names = `${info.cueName} · ${info.audioName}`;
  if (!(await update(info, gen))) return;
  $("loading").hidden = true;
  S.ready = true;
  resize();
  setView(0, maxSpp());
  renderTracks();
  let last = info;
  while (!last.done) {
    await sleep(250);
    if (gen !== loadGen) return;
    last = await (await fetch("/api/info")).json();
    if (gen !== loadGen || !(await update(last, gen))) return;
  }
  if (last.error) toast(`Decoding failed: ${last.error}`, { error: true, sticky: true });
}

// Takes in the decoding progress from /api/info: the length, the frames that
// can be played, and any new peaks. False when another load has taken over.
async function update(info, gen) {
  if (info.peakCount > S.peaks.length) {
    const more = new Uint16Array(await (await fetch(`/api/peaks?from=${S.peaks.length}`)).arrayBuffer());
    if (gen !== loadGen) return false;
    const peaks = new Uint16Array(S.peaks.length + more.length);
    peaks.set(S.peaks);
    peaks.set(more, S.peaks.length);
    S.peaks = peaks;
    overviewImage = null;
  }
  const frames = info.length || Math.max(Math.round(info.duration * info.sampleRate), info.frames);
  if (frames !== S.frames) overviewImage = null;
  S.frames = frames;
  S.decoded = info.frames;
  $("files").textContent = `${S.names} · ${fmtTime(S.frames)}`;
  $("progress").hidden = info.done;
  $("progress").textContent = `Decoding ${Math.min(99, Math.floor((S.decoded / S.frames) * 100))}%`;
  if (S.ready) {
    clampView();
    drawWave();
    draw();
  }
  return true;
}

async function showEmpty(gen) {
  const button = document.createElement("button");
  button.textContent = "Open a cue sheet…";
  button.title = "⌘O";
  button.addEventListener("click", () => openFile());
  const box = document.createElement("div");
  box.className = "empty";
  box.append(button);
  const recent = await fetchRecent();
  if (gen !== loadGen) return;
  if (recent.length) {
    const heading = document.createElement("div");
    heading.className = "dim";
    heading.textContent = "Recent";
    const list = document.createElement("div");
    list.className = "recent-list";
    renderRecent(list, recent);
    box.append(heading, list);
  }
  $("loading").replaceChildren(box);
  $("files").textContent = "No cue sheet open";
}

resize();
load();
