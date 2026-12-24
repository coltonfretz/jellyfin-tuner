// DJ Mode on the Music page: an endless set of songs that go together, each blended into
// the next. Fretzpod's DJ helper (github.com/coltonfretz/fretzpod, dj/dj.py) picks the
// songs and makes the blends; the plugin passes requests on to it (DjController).
//
// WHY its own player, when the rest of the page uses Jellyfin's: Jellyfin's plays one file
// after another, with no way to put a blend between two. player.js and mp4mux.js are
// Fretzpod's, copied unchanged (fix them there, then copy); api.js and util.js here stand in
// for Fretzpod's own. Loaded by music.js the first time it's needed.
//
// Like Radio, and like Fretzpod, nothing here tells Jellyfin what was played.
import { Player } from './player.js';
import * as api from './api.js';
import { log } from './util.js';

const SET = 12;        // songs asked for at a time
const AVOID = 400;     // songs back before one may come around again
const VOLUME = 'tuner.music.djVolume';

const joins = new Map();     // "a b" -> how a goes into b

async function call(path, body, signal) {
  const res = await fetch(ApiClient.getUrl(`Tuner/dj/${path}`), {
    method: body ? 'POST' : 'GET', signal, body: body ? JSON.stringify(body) : undefined,
    headers: { Authorization: api.authHeader(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
  });
  if (!res.ok) throw Object.assign(new Error(`${res.status} from the DJ helper`), { status: res.status });
  return res;
}

// Which songs a person can see takes the helper seconds to find out the first time, so it's
// asked when the Music page opens.
export const warm = () => { call('status').catch(() => {}); };

async function ask(seed, avoid) {
  const d = await (await call('set', { seed, avoid: avoid.slice(-AVOID), n: SET })).json();
  const r = await ApiClient.getJSON(ApiClient.getUrl(`Users/${ApiClient.getCurrentUserId()}/Items`, { Ids: d.songs.map((s) => s.id).join(',') }));
  const byId = new Map(r.Items.map((x) => [x.Id, x]));
  if (joins.size > 500) joins.clear();
  for (const s of d.songs) if (s.join) joins.set(`${s.id} ${s.join.next}`, s.join);
  return d.songs.map((s) => byId.get(s.id)).filter(Boolean);
}

export async function getSet(seed) {
  const items = await ask(seed, []);
  const played = items.map((x) => x.Id);
  const refill = async () => {
    let more = (await ask(played[played.length - 1], played.slice(0, -1))).slice(1);
    if (!more.length) more = await ask(undefined, played);   // nothing left that goes with it
    played.push(...more.map((x) => x.Id));
    return more;
  };
  return { items, refill };
}

const el = new Audio();
el.volume = Math.min(1, Math.max(0, parseFloat(localStorage.getItem(VOLUME) || '1') || 0));
export const player = new Player(el, {
  bitrate: () => 320000,
  repeat: () => 'off',
  join: (a, b) => (a && b && joins.get(`${a} ${b}`)) || null,
  blend: async (a, b, signal) => new Uint8Array(await (await call(`blend/${a}-${b}.aac`, null, signal)).arrayBuffer()),
});
player.on((what) => { if (what === 'tick' && !ApiClient.accessToken()) player.stop(); });   // signed out

export function setVolume(v) { player.volume = v; try { localStorage.setItem(VOLUME, String(v)); } catch { /* private mode */ } }

// One thing plays at a time: whatever else starts in this page (Jellyfin's player, Radio, a
// video) ends the set. Muted previews don't count.
document.addEventListener('play', (e) => {
  if (player.playing && e.target !== el && !e.target.muted) { log('something else started'); player.stop(); }
}, true);

export function play(items, refill, offset) {
  player.play(items, 0, { refill, offset });
  // Jellyfin's player lets go of the media keys as it stops, which can land after this.
  setTimeout(() => { if (player.playing) player.takeBackMediaSession(); }, 1500);
}

// What's playing, shaped like the session music.js draws Now Playing from; null when off.
export function session() {
  const item = player.current;
  if (!item) return null;
  return {
    NowPlayingItem: { ...item, MediaType: 'Audio' },
    PlayState: { PositionTicks: Math.round(player.position() * 1e7), IsPaused: player.paused },
    NowPlayingQueue: player.queue.slice(player.index).map((x) => ({ Id: x.Id })),
  };
}

export function command(name, ticks) {
  if (name === 'PlayPause') player.toggle();
  else if (name === 'NextTrack') player.next();
  else if (name === 'PreviousTrack') player.prev();
  else if (name === 'Seek') player.seek(ticks / 1e7);
}
export function jump(id) { const i = player.queue.findIndex((x, k) => k > player.index && x.Id === id); if (i >= 0) player.jump(i); }
