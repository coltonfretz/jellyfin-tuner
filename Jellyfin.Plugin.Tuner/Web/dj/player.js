// Fretzpod player: one <audio> element playing one endless Media Source
// stream, with each song appended right after the previous one.
//
// WHY one continuous stream (phase 0 pocket tests, DESIGN.md "Playback"): on
// Android Chrome, once the screen is off a page may keep playing but cannot
// *start* audio, not in a second player and not by swapping the source of the
// playing one. The moment a song lets go, the page counts as idle and gets
// frozen. Here the player never lets go: to the browser it's one long track.
// Bonus: no gap between songs.
//
// The stream is a series of "segments", one per song played, each appended
// after the last. A segment points at a queue index, so Repeat One is just the
// same index appended again, and Repeat All wraps to index 0.
//
// DJ Mode (dj.js; DESIGN.md "DJ Mode"): two songs can't overlap here, so the
// server mixes the end of one into the start of the next, and that blend goes
// into the stream between them (pump, placeBlend). Everything about it is
// optional: with no blend in time, the songs just follow each other.
import * as api from './api.js';
import { Mp4Muxer } from './mp4mux.js';
import { log, newId, screenOffNote, Emitter } from './util.js';

// First one this browser's Media Source takes wins. ADTS AAC as Jellyfin sends
// it (Chrome); the same AAC rewrapped as MP4 in the page (`mux`, mp4mux.js:
// Firefox takes only this, measured 2026-10-27, and it's Apple's native
// format); MP3 last, since it costs quality.
const TYPES = [
  { mime: 'audio/aac', container: 'aac', codec: 'aac' },
  { mime: 'audio/mp4; codecs="mp4a.40.2"', container: 'aac', codec: 'aac', mux: true },
  { mime: 'audio/mpeg', container: 'mp3', codec: 'mp3' },
];
// iPhone Safari (iOS 17.1+) has Media Source only as ManagedMediaSource.
const MS = window.MediaSource || window.ManagedMediaSource;
// Dev server only: ?stream=mp4 tries the MP4 path in a browser that takes raw AAC.
const want = location.hostname === 'localhost' ? new URLSearchParams(location.search).get('stream') : null;
const usable = (t) => (want !== 'mp4' || t.mux) && MS.isTypeSupported(t.mime);
// `let`: a format that claims support but fails hands over to the next one
// (see the error handler). Importers see the change (live binding).
export let streamType = MS ? TYPES.find(usable) || null : null;
// Set once a song has played 30 s in the current format (tick). After that an
// audio error is a bad moment (a damaged file, a hiccup), not a format the phone
// can't play, so the song restarts in the same format instead of the whole
// session dropping to the next one, or to Basic mode (independent review,
// 2026-12-05: one error used to switch formats for good).
let formatProven = false;
const recentErrors = [];

// The queue to play, from a list and the picked index. Shuffle keeps the picked
// song first and shuffles the rest. Shared with the speaker player.
export function arrange(items, index, shuffle) {
  const q = items.slice();
  if (!shuffle || q.length < 2) return { queue: q, index };
  const first = q.splice(index, 1)[0];
  for (let i = q.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [q[i], q[j]] = [q[j], q[i]];
  }
  q.unshift(first);
  return { queue: q, index: 0 };
}

// iPhone/iPad: Safari leaves volume to the hardware buttons; setting
// audio.volume does nothing and it always reads 1 (Apple's docs). Checked once
// so Now Playing can use the wheel for something that works there.
const VOLUME_WORKS = (() => { const a = document.createElement('audio'); a.volume = 0.5; return a.volume === 0.5; })();

const KEEP_AHEAD = 90;   // seconds appended past the playhead
const KEEP_BEHIND = 60;  // seconds kept behind it; older audio is trimmed
const BLEND_WAIT = 20000;   // ms a blend may take before the songs just follow each other
const BLEND_ROOM = 5;       // seconds before a blend from when Up Next changes go after it
const RETRIES = 2;          // for a song the server answered with an error
const OFFLINE_WAIT_MAX = 30000;   // ms between tries while the server can't be reached
// Fetched audio waiting its turn (s.chunks) is held to this many bytes; past it
// the download waits. Before, the rest of a song all sat in memory: ~19 MB for
// a 10-minute song at 256 kbps, ~115 MB for an hour-long mix.
const CHUNK_CAP = 16 * 1024 * 1024;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// Gapless (0.35.7). Every song Jellyfin transcodes to AAC starts with the
// encoder's priming silence and ends padded to a whole frame: measured on the
// phone's copies, 2048 samples (46 ms at 44.1 kHz) in front and 7-30 ms behind.
// Raw AAC carries no note of either, so in one continuous stream every song
// change had ~55 ms of silence: a hiccup on albums whose songs run together
// (good kid, m.A.A.d city's Sherane into Bitch, Don't Kill My Vibe). Each song
// now goes in with the priming cut off at its start (appendWindowStart) and the
// padding cut off at its known length (appendWindowEnd, from RunTimeTicks).
const PRIMING_SAMPLES = 2048;
const ADTS_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

export class Player extends Emitter {
  // opts.bitrate(): bits/s to ask Jellyfin for; opts.repeat(): 'off'|'one'|'all'
  // opts.join(a, b): how DJ Mode takes song a into b, or null; opts.blend(a, b,
  // signal): that blend's audio
  constructor(audio, opts) {
    super();
    this.el = audio;
    this.opts = opts;
    this.queue = [];
    this.index = -1;          // queue index being heard (or about to be)
    this.refill = null;       // async () => more songs (Shuffle Songs)
    this.timer = null;
    this.ticks = 0;
    this.gen = 0;             // bumped on every restart; stale work checks it
    this.s = this.fresh();
    this.basic = !streamType;
    this.trimGaps = true;   // gapless (trimEdges); a switch for testing
    if (this.basic) log('basic mode: no Media Source support for AAC or MP3 here');
    audio.addEventListener('ended', () => this.finished());
    audio.addEventListener('timeupdate', () => this.notice());
    audio.addEventListener('play', () => this.emit('state'));
    audio.addEventListener('pause', () => this.emit('state'));
    audio.addEventListener('error', () => {
      if (!audio.error || !this.playing) return;
      if (this.basic) { log(`player error ${audio.error.code}`); return; }
      const now = Date.now();
      recentErrors.push(now);
      while (recentErrors.length && now - recentErrors[0] > 120000) recentErrors.shift();
      // Proven format: restart where it was, same format, unless errors keep
      // coming (3 in 2 minutes), which looks like the format after all.
      if (formatProven && recentErrors.length < 3) {
        log(`player error ${audio.error.code}, restarting the song in the same format`);
        this.start(this.index, this.position());
        return;
      }
      // The stream claimed support but can't play. WebKit does this with raw
      // AAC (says yes, then "stream buffer error"; measured 2026-10-27) and
      // plays the MP4 wrapping fine. So try the next format, and only then
      // basic mode, for the rest of the session; restart the current song.
      const next = TYPES.slice(TYPES.indexOf(streamType) + 1).find(usable);
      log(`player error ${audio.error.code}, switching to ${next ? next.mime : 'basic mode'}`);
      if (next) streamType = next; else this.basic = true;
      this.start(this.index, this.position());
    });
    this.setupMediaSession();
    this.setupNative();
  }

  fresh() {
    return {
      ms: null, sb: null, url: null,
      // {qi, ps, offset, start, done, failed}, and around a blend: the song
      // before has `end`, the one after `cut` and `shown` (placeBlend)
      segs: [],
      blend: null,       // {join, data, placed}: a blend about to go in
      more: undefined,   // the last segment needs fetching from this second on
      cur: -1,           // segment being heard
      chunks: [],        // fetched audio waiting to be appended: {seg, data}
      queued: 0,         // bytes in chunks (CHUNK_CAP)
      fetching: false, abort: null, growing: false, ended: false,
      first: { qi: 0, offset: 0 },
    };
  }

  get current() { return this.queue[this.index] || null; }
  get paused() { return this.el.paused; }
  get playing() { return this.index >= 0; }

  // Position within the current song, in seconds.
  position() {
    const seg = this.s.segs[this.s.cur];
    if (!seg || seg.start === undefined) return this.s.first.offset;
    return Math.max(0, this.el.currentTime - seg.start + seg.offset);
  }
  duration() { return this.current ? this.current.RunTimeTicks / 1e7 : 0; }

  get volume() { return this.el.volume; }
  set volume(v) { this.el.volume = Math.min(1, Math.max(0, v)); }
  get canVolume() { return VOLUME_WORKS; }

  // ---------- controls ----------

  // offset: seconds into the first song (music coming back from a speaker).
  play(items, index = 0, { shuffle = false, refill = null, offset = 0 } = {}) {
    const a = arrange(items, index, shuffle);
    this.queue = a.queue;
    this.refill = refill;
    this.start(a.index, offset);
  }

  toggle() {
    if (!this.playing) return;
    if (this.el.paused) this.el.play().catch((e) => log(`resume failed: ${e.name}`));
    else this.el.pause();
  }

  // The hold menu's Play Next (ui.js): songs go in right after the one
  // playing. Nothing playing: they just play.
  //
  // WHY the stream needs rewinding: the next song is fetched as soon as the
  // current one is all in, so its audio usually sits in the stream already.
  // Those later segments get dropped (and their audio cut off the end of the
  // stream), and pump() then fetches the new next song in their place. The
  // song playing is never touched, so there's no gap or restart.
  playNext(items) {
    if (!this.playing) { this.play(items, 0); return; }
    const at = this.keptQi() + 1;
    this.dropAhead();
    this.queue.splice(at, 0, ...items);
    this.reopen();
  }

  // The queue index of the last song the stream keeps when the queue ahead
  // changes: the one playing, or the next one if it's a second from
  // starting (it counts as playing, so changes go after it).
  keptQi() {
    const s = this.s;
    return s.segs[this.keptSegs() - 1]?.qi ?? this.index;
  }

  keptSegs() {
    const s = this.s;
    let k = Math.max(s.cur, 0) + 1;          // first segment after the one heard
    const nx = s.segs[k];
    // Dropping a blended song also puts back the end of the one before it
    // (dropAhead), which takes a moment to fetch: hence more room.
    if (nx?.start !== undefined && this.el.currentTime >= (nx.cut !== undefined ? nx.cut - BLEND_ROOM : nx.start - 1.5)) k++;
    return k;
  }

  // Drops the songs already in the stream after keptQi(), so pump() fetches
  // whatever comes next in the queue as it stands now. The caller changes
  // the queue, then calls reopen().
  dropAhead() {
    const s = this.s;
    if (s.basic) return;                     // finished() picks the next song when this one ends
    const drop = s.segs.splice(this.keptSegs());
    const last = s.segs[s.segs.length - 1];
    if (s.blend && !s.blend.placed) s.blend = null;
    if (last) last.asked = false;            // a new next song may have a blend of its own
    if (!drop.length) return;
    s.more = undefined;
    s.blend = null;
    for (const d of drop) d.dropped = true;
    s.chunks = s.chunks.filter((c) => !c.seg.dropped);
    if (s.fetching) { s.abort?.abort(); s.fetching = false; }
    // Audio already appended for them comes off the end; pump() does it once
    // the buffer is free, then lines the next append up where it started.
    if (drop[0].cut !== undefined) {
      // It was blended in, so the end of the song before it is gone from the
      // stream. That song now plays to its own end: fetch the rest of it.
      s.trimFrom = drop[0].cut;
      last.done = false;
      last.end = undefined;
      s.more = last.offset + (drop[0].cut - last.start);
    } else if (drop[0].start !== undefined) s.trimFrom = drop[0].start;
  }

  // DJ Mode on the song playing (ui.js): it plays on, and these come after it
  // in place of whatever was up next.
  follow(items, refill) {
    const at = this.keptQi() + 1;
    this.dropAhead();
    this.queue.splice(at, this.queue.length, ...items);
    this.refill = refill;
    this.reopen();
    this.emit('song');                       // "1 of 12" on Now Playing
  }

  // ---------- Up Next (ui.js UpNext) ----------
  //
  // The songs still to come: queue indexes after keptQi(). The one about to
  // start can't be changed any more, so Up Next leaves it out.

  get upNextFrom() { return this.playing ? this.keptQi() + 1 : this.queue.length; }

  // Takes a song out of what's to come. False if it's already starting.
  remove(qi) {
    if (!this.playing || qi < this.upNextFrom || qi >= this.queue.length) return false;
    this.dropAhead();
    this.queue.splice(qi, 1);
    this.reopen();
    return true;
  }

  // Moves a song from later in Up Next to right after the one playing.
  moveNext(qi) {
    const at = this.upNextFrom;
    if (!this.playing || qi <= at || qi >= this.queue.length) return qi === at;
    this.dropAhead();
    const [item] = this.queue.splice(qi, 1);
    this.queue.splice(at, 0, item);
    this.reopen();
    return true;
  }

  // Plays a song from Up Next now; the ones before it are skipped, like
  // pressing ⏭ until it comes up.
  jump(qi) {
    if (!this.playing || qi < 0 || qi >= this.queue.length) return;
    this.start(qi);
  }

  // Play Later: on the end of the queue.
  playLater(items) {
    if (!this.playing) { this.play(items, 0); return; }
    this.queue.push(...items);
    this.reopen();
  }

  // After the queue grew: a stream that had already ended (the last song is
  // playing) takes more again, and pump() goes for the next song.
  reopen() {
    this.s.ended = false;
    this.pump();
  }

  async next() {
    if (!this.playing) return;
    let q = this.index + 1;
    if (q >= this.queue.length && this.refill) await this.grow();
    if (q >= this.queue.length) {
      if (this.opts.repeat() !== 'all') return;
      q = 0;
    }
    this.start(q);
  }

  // Like the iPod: more than 3 s in restarts the song, otherwise goes back one.
  prev() {
    if (!this.playing) return;
    if (this.position() > 3 || this.index === 0) { this.seek(0); return; }
    this.start(this.index - 1);
  }

  seek(sec) {
    if (!this.playing) return;
    sec = Math.max(0, Math.min(sec, this.duration() - 1));
    const seg = this.s.segs[this.s.cur];
    // (Past `end` the stream holds the blend, not this song.)
    if (seg?.start !== undefined && sec >= seg.offset && !(seg.start + (sec - seg.offset) >= seg.end - 0.5)) {
      const t = seg.start + (sec - seg.offset);
      const b = this.s.sb ? this.s.sb.buffered : this.el.seekable;
      for (let i = 0; i < b.length; i++) {
        if (t >= b.start(i) && t < b.end(i) - 0.5) { this.el.currentTime = t; this.emit('tick'); return; }
      }
    }
    // Not buffered (trimmed, or not fetched yet): restart the song partway in.
    this.start(this.index, sec);
  }

  stop() {
    this.teardown();
    this.queue = [];
    this.index = -1;
    if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
    this.emit('song');
    this.emit('state');
  }

  // ---------- the stream ----------

  start(qi, offset = 0) {
    if (this.basic) { this.startBasic(qi, offset); return; }
    this.teardown();
    const s = this.s = this.fresh();
    const gen = this.gen;
    s.first = { qi, offset };
    this.index = qi;
    s.ms = new MS();
    s.url = URL.createObjectURL(s.ms);
    s.ms.addEventListener('sourceopen', () => {
      if (gen !== this.gen) return;
      s.sb = s.ms.addSourceBuffer(streamType.mime);
      // "sequence" lays each append right after the previous one, which is
      // exactly what a playlist needs: ADTS and MP3 carry no timestamps, and
      // each muxed song's MP4 timestamps restart at 0.
      s.sb.mode = 'sequence';
      s.sb.addEventListener('updateend', () => this.pump());
      s.sb.addEventListener('error', () => log('stream buffer error'));
      this.pump();
    }, { once: true });
    // ManagedMediaSource (iPhone) refuses to run unless AirPlay is off or an
    // alternative source is given.
    if (MS === window.ManagedMediaSource) this.el.disableRemotePlayback = true;
    this.begin(s.url);
  }

  // Basic mode: a plain <audio> pointed at one song at a time, for browsers
  // that can't do the continuous stream (no Media Source for AAC/MP3, or it
  // fails to play). Seen with Firefox on Android: it signed in but never
  // played (before the MP4 path existed). Works anywhere, but on Android the music may stop between
  // songs with the screen off (the reason the stream exists; DESIGN.md).
  // Reuses the segment bookkeeping with a single segment starting at 0, so
  // tick() and position() work unchanged.
  startBasic(qi, offset) {
    this.teardown();
    const s = this.s = this.fresh();
    s.basic = true;
    s.first = { qi, offset };
    this.index = qi;
    const seg = { qi, ps: newId(), offset, start: 0, done: true, failed: false };
    s.segs.push(seg);
    this.begin(api.basicStreamUrl(this.queue[qi], seg.ps, { bitrate: this.opts.bitrate(), startSec: offset }));
  }

  // Both modes: point the <audio> at src, play, and start the 1 s tick.
  begin(src) {
    this.el.src = src;
    this.el.play().catch((e) => log(`couldn't start playback: ${e.name}`));
    this.showMetadata();
    this.emit('song');
    clearInterval(this.timer);
    this.ticks = 0;
    this.timer = setInterval(() => this.tick(), 1000);
  }

  teardown() {
    const s = this.s;
    clearInterval(this.timer);
    this.gen++;
    if (s.abort) s.abort.abort();
    this.el.pause();
    this.el.removeAttribute('src');
    this.el.load();
    if (s.url) URL.revokeObjectURL(s.url);
    this.s = this.fresh();
  }

  async finished() {
    if (this.s.basic) {
      const last = this.s.segs[0];
      let q = this.nextQi(last);
      if (q === null && this.refill) { await this.grow(); q = this.nextQi(last); }
      if (q === null) { log('end of queue'); this.stop(); return; }
      this.start(q);
      return;
    }
    // In stream mode this only fires after endOfStream(): the queue ran out
    // with no repeat.
    if (!this.s.ended) return;
    log('end of queue');
    this.stop();
  }

  // Which queue index the next segment should play, or null at the end.
  // A song that failed moves on (Repeat One would just fail it again), and
  // Repeat All wraps past it too: before 0.32.1 a failed last song stopped
  // the music even with Repeat All on. A whole lap of failures in a row
  // stops it, so a queue where nothing plays doesn't spin forever.
  nextQi(last) {
    const all = this.opts.repeat() === 'all' && !this.refill;
    if (last.failed) {
      if (this.failedRun() >= this.queue.length) { log('nothing in the queue would play'); return null; }
      if (last.qi + 1 < this.queue.length) return last.qi + 1;
      return all ? 0 : null;
    }
    if (this.opts.repeat() === 'one') return last.qi;
    if (last.qi + 1 < this.queue.length) return last.qi + 1;
    return all ? 0 : null;
  }

  // How many segments in a row at the end of the stream failed.
  failedRun() {
    const segs = this.s.segs;
    let n = 0;
    while (n < segs.length && segs[segs.length - 1 - n].failed) n++;
    return n;
  }

  async grow() {
    if (!this.refill || this.s.growing) return;
    this.s.growing = true;
    const gen = this.gen;
    try {
      const more = await this.refill();
      if (gen === this.gen && more.length) this.queue.push(...more);
      if (!more.length) this.refill = null;
    } catch (e) { log(`refill: ${e.message}`); }
    if (gen === this.gen) this.s.growing = false;
  }

  bufferedEnd() {
    const b = this.s.sb.buffered;
    return b.length ? b.end(b.length - 1) : 0;
  }

  // Feeds the stream: trims old audio, appends fetched audio while staying
  // under KEEP_AHEAD, and fetches the next song once the last one is all in.
  // Runs after every append (updateend) and on the 1 s timer.
  pump() {
    const s = this.s;
    // 'ended' still takes appends (the queue grew after the last song went
    // in; reopen()): the browser opens the stream again by itself.
    if (!s.sb || s.sb.updating || s.ms.readyState === 'closed') return;
    // Play Next dropped songs that were already in the stream (playNext):
    // cut them off, then point the next append at the cut.
    if (s.trimFrom !== undefined) {
      const from = s.trimFrom;
      s.trimFrom = undefined;
      s.offsetAt = from;
      try { s.sb.remove(from, Infinity); return; } catch (e) { log(`trim: ${e.name}`); }
    }
    if (s.offsetAt !== undefined) {
      // In sequence mode this sets where the next song starts, for raw AAC
      // and the MP4 wrapping alike. abort() first: the parser is still inside
      // the dropped song's audio, and Chrome refuses a new offset mid-song
      // (InvalidStateError, measured 2026-11-09); abort() drops the half-read
      // bytes, which belong to the dropped song anyway.
      try { s.sb.abort(); s.sb.timestampOffset = s.offsetAt; } catch (e) { log(`offset: ${e.name}`); }
      s.offsetAt = undefined;
    }
    const t = this.el.currentTime;
    const b = s.sb.buffered;
    // Only while open: a remove on an ended stream reopens it, and with
    // s.ended already set nothing would end it again (no 'ended' event).
    if (s.ms.readyState === 'open' && b.length && b.start(0) < t - KEEP_BEHIND - 5) { s.sb.remove(0, t - KEEP_BEHIND); return; }
    if (s.chunks.length) {
      if (this.bufferedEnd() - t > KEEP_AHEAD) return;
      const c = s.chunks.shift();
      s.queued -= c.data.length;
      // Where the song starts in the stream, read before its first bytes go in.
      // ADTS/MP3: timestampOffset is where the next append lands. MP4 brings
      // its own timestamps, so there the offset only moves once the song's
      // first fragment is in (it read 0 for song 2 in Firefox and WebKit); the
      // end of what's buffered is the same spot, as appends are back to back.
      const first = c.seg.start === undefined;
      if (first) c.seg.start = streamType.mux ? this.bufferedEnd() : s.sb.timestampOffset;
      // c.from: the first bytes of a fetch, and the second of the song they start at.
      if (c.from !== undefined && !streamType.mux && streamType.codec === 'aac' && this.trimGaps) this.trimEdges(c);
      try {
        s.sb.appendBuffer(c.data);
      } catch (e) {
        s.chunks.unshift(c);
        s.queued += c.data.length;
        if (first) c.seg.start = undefined;
        if (e.name !== 'QuotaExceededError') log(`append: ${e.name}`);
      }
      return;
    }
    if (s.blend) { this.placeBlend(); return; }
    if (s.fetching || s.growing) return;
    const last = s.segs[s.segs.length - 1];
    if (!last) { this.fetchSeg(s.first.qi, s.first.offset); return; }
    if (s.more !== undefined) { const from = s.more; s.more = undefined; this.fetchSeg(last.qi, from, 1); return; }
    if (!last.done) return;
    const q = this.nextQi(last);
    if (q !== null) {
      const join = last.asked ? null : this.joinTo(last, q);
      if (join) this.fetchBlend(last, join); else this.fetchSeg(q, 0);
      return;
    }
    if (this.refill) { this.grow().then(() => this.pump()); return; }
    if (!s.ended) {
      s.ended = true;
      try { s.ms.endOfStream(); } catch { /* already closed */ }
    }
  }

  // ---------- blends (DJ Mode) ----------

  // How the last song in the stream blends into queue index q, or null. Only
  // with raw AAC: the blend has to land on the exact sample, and the append
  // window that does it (trimEdges) isn't there for the other formats.
  joinTo(last, q) {
    if (!this.opts.join || last.failed || last.start === undefined || !this.trimGaps
      || streamType.mux || streamType.codec !== 'aac') return null;
    const join = this.opts.join(this.queue[last.qi]?.Id, this.queue[q]?.Id);
    // Not if this song started past it, or the music is nearly there.
    return join && join.to > last.offset + 1 && this.cutAt(last, join) > this.el.currentTime + 3 ? join : null;
  }

  // Where in the stream a song leaves for a blend.
  cutAt(seg, join) { return seg.start + (join.to - seg.offset); }

  async fetchBlend(last, join) {
    const s = this.s;
    const gen = this.gen;
    last.asked = true;
    s.fetching = true;
    const ctrl = new AbortController();
    s.abort = ctrl;
    const timer = setTimeout(() => ctrl.abort(), BLEND_WAIT);
    let data = null;
    try {
      data = await this.opts.blend(this.queue[last.qi].Id, join.next, ctrl.signal);
    } catch (e) {
      if (gen === this.gen && s.abort === ctrl) log(`no blend: ${e.name === 'AbortError' ? 'took too long' : e.message}`);
    }
    clearTimeout(timer);
    // Called off (dropAhead) or a new stream: someone else is in charge now.
    if (gen !== this.gen || s.abort !== ctrl || !s.fetching) return;
    s.fetching = false;
    if (data?.length) s.blend = { join, data, placed: false };
    this.pump();
  }

  // Puts a blend in, in two steps with the buffer free for each: cut the last
  // song off where the blend takes over, then append the blend there. The song
  // after it is then fetched from where the blend leaves it (s.more).
  // Until the cut nothing is lost: the last song is in the stream whole, so a
  // blend that's late or no longer wanted is dropped and the song plays out.
  placeBlend() {
    const s = this.s;
    const { join, data, placed } = s.blend;
    const last = s.segs[s.segs.length - 1];
    if (!placed) {
      const cut = this.cutAt(last, join);
      const q = this.nextQi(last);
      if (q === null || this.queue[q].Id !== join.next || this.el.currentTime > cut - 2 || this.bufferedEnd() < cut) {
        s.blend = null;
        this.pump();
        return;
      }
      try { s.sb.remove(cut, Infinity); } catch (e) {
        log(`blend: ${e.name}`);
        s.blend = null;
        return;                              // the next tick goes on without it
      }
      s.blend.placed = true;
      last.end = cut;
      // `shown`: Now Playing changes halfway through the blend.
      s.segs.push({ qi: q, ps: newId(), offset: join.from, start: cut + join.dur, cut, shown: cut + join.dur / 2, done: false, failed: false });
      return;
    }
    try {
      s.sb.abort();
      s.sb.timestampOffset = last.cut - join.lead;
      s.sb.appendWindowStart = last.cut;
      s.sb.appendWindowEnd = last.cut + join.dur;
      s.sb.appendBuffer(data);
    } catch (e) {
      if (e.name === 'QuotaExceededError') return;   // full: again on the next tick
      log(`blend: ${e.name}`);
      // The song before is cut already: carry on with the next one from there.
      last.shown = last.start = last.cut;
    }
    s.blend = null;
    s.more = last.offset;
    log(`blending into ${last.qi + 1}`);
  }

  // Gapless: sets up the append window for a song's first raw-AAC bytes (see
  // PRIMING_SAMPLES). abort() first (also clears the old window): the parser
  // must sit between songs for a new offset. Then the song's frames are placed
  // PRIMING earlier, and everything before the song's own start, or past its
  // length, is dropped; browsers cut audio frames at the sample there.
  trimEdges(c) {
    const s = this.s;
    const d = c.data;
    const rate = d.length > 3 && d[0] === 0xff ? ADTS_RATES[(d[2] >> 2) & 0xf] : 0;
    if (!rate) return;
    // Where the last song's kept audio ends (its trimmed padding doesn't count).
    // A song that carries on (after a blend, or picked up again) has its spot.
    const at = c.first ? (s.sb.buffered.length ? this.bufferedEnd() : c.seg.start) : c.seg.start + (c.from - c.seg.offset);
    if (c.first) c.seg.start = at;
    const item = this.queue[c.seg.qi];
    const len = (item?.RunTimeTicks || 0) / 1e7 - c.from;
    // Jellyfin starts a song partway in to the sample. The phone's own copy
    // starts at the next whole frame (Library.java offsetFor), up to 23 ms late.
    const late = !c.first && item && api.isStored(item.Id) && c.from > 0
      ? Math.ceil(+c.from.toFixed(3) * rate / 1024 - 1e-6) * 1024 / rate - c.from : 0;
    try {
      s.sb.abort();
      s.sb.timestampOffset = at + late - PRIMING_SAMPLES / rate;
      s.sb.appendWindowStart = at;
      if (len > 1) s.sb.appendWindowEnd = at + len;
    } catch (e) {
      log(`gapless: ${e.name}`);
      try { s.sb.abort(); s.sb.timestampOffset = at; } catch { /* left as it was */ }
    }
  }

  // fetch() can send the Authorization header, so the token never goes in a URL.
  // attempt > 0: a retry of the last segment; offset is then where to start
  // (later than the song's own offset when a cut-off song is picked up again).
  async fetchSeg(qi, offset, attempt = 0) {
    const s = this.s;
    const gen = this.gen;
    const item = this.queue[qi];
    let seg = attempt ? s.segs[s.segs.length - 1] : null;
    if (!seg) {
      seg = { qi, ps: newId(), offset, start: undefined, done: false, failed: false };
      s.segs.push(seg);
    }
    s.fetching = true;
    const ctrl = new AbortController();
    s.abort = ctrl;
    let bytes = 0;
    let started = false;
    try {
      if (attempt) seg.ps = newId();   // a fresh transcode, not the one that broke off
      const url = api.songStreamUrl(item, seg.ps, {
        container: streamType.container, codec: streamType.codec, mux: !!streamType.mux,
        bitrate: this.opts.bitrate(), startSec: offset,
      });
      const res = await fetch(url, { headers: { Authorization: api.authHeader() }, signal: ctrl.signal });
      if (!res.ok) throw Object.assign(new Error(`${res.status} from Jellyfin`), { status: res.status });
      const reader = res.body.getReader();
      const mux = streamType.mux ? new Mp4Muxer() : null;   // one per song
      for (;;) {
        const { done, value } = await reader.read();
        // A song Play Next pushed out of the stream (playNext) stops here.
        if (gen !== this.gen || seg.dropped) return;
        if (done) break;
        bytes += value.length;
        const data = mux ? mux.push(value) : value;
        if (!data.length) continue;   // muxer waiting for the rest of a frame
        s.chunks.push(started ? { seg, data } : { seg, data, from: offset, first: seg.start === undefined });
        started = true;
        s.queued += data.length;
        this.pump();
        while (s.queued > CHUNK_CAP) {
          await wait(1000);
          if (gen !== this.gen || seg.dropped) return;
        }
      }
      seg.done = true;
      seg.tries = 0;
    } catch (e) {
      if (gen !== this.gen || seg.dropped || e.name === 'AbortError') return;
      if (e.status === 401) { s.fetching = false; api.sessionEnded(); return; }
      // No answer at all (Wi-Fi gone, server unreachable): keep trying, slower
      // and slower, for as long as it takes. The music runs out of buffer and
      // waits, then carries on; before 0.35.5 each song got 3 tries in 4 s and
      // was skipped, so a minute without Wi-Fi skipped through the queue.
      // An error answer (500, 404) is the song's own: RETRIES, then skip it.
      const offline = !e.status;
      seg.tries = (seg.tries || 0) + 1;
      if (offline || seg.tries <= RETRIES) {
        const pause = offline ? Math.min(OFFLINE_WAIT_MAX, 2000 * 2 ** Math.min(seg.tries - 1, 4)) : 2000;
        if (seg.tries <= 3 || seg.tries % 20 === 0) {
          log(`fetching song ${qi + 1} failed (${e.message}), try ${seg.tries}, again in ${pause / 1000} s`);
        }
        this.retrySeg(seg, qi, gen, pause);
        return;
      }
      log(`gave up on song ${qi + 1}: ${e.message}`);
      seg.done = true;
      seg.failed = seg.start === undefined && !s.chunks.some((c) => c.seg === seg);
    }
    if (gen === this.gen && !seg.dropped) { s.fetching = false; this.pump(); }
  }

  // Fetches seg again after pause ms. A song that never got into the stream
  // starts over; one cut off midway is picked up where its audio stopped:
  // once all it received is appended, the buffer's end says how far it got,
  // and Jellyfin starts the new transcode there (startSec). abort() first drops
  // the half-read frame; in sequence mode the next append still lands right
  // after the last, so the song continues with at most a click.
  async retrySeg(seg, qi, gen, pause) {
    const s = this.s;
    await wait(pause);
    while (s.chunks.some((c) => c.seg === seg) || (s.sb && s.sb.updating)) {
      if (gen !== this.gen || seg.dropped) return;
      await wait(500);
    }
    if (gen !== this.gen || seg.dropped) return;
    let from = seg.offset;
    if (seg.start !== undefined) {
      from = seg.offset + Math.max(0, this.bufferedEnd() - seg.start);
      try { s.sb.abort(); } catch { /* closed or busy: the append path copes */ }
      log(`picking song ${qi + 1} up again at ${Math.round(from)} s`);
    }
    s.fetching = false;
    this.fetchSeg(qi, from, seg.tries || 1);
  }

  // Notices the stream moving into the next song. Runs on the 1 s tick and on
  // the audio element's own timeupdate (a few times a second while playing).
  // WHY both: on a phone the timer alone fell behind with the screen on
  // (2026-10-28: the title changed 36 s into the next song, while the
  // audio itself was on time). The log line says when it was noticed late.
  notice() {
    const s = this.s;
    const t = this.el.currentTime;
    let j = s.cur;
    for (let i = s.cur + 1; i < s.segs.length; i++) {
      if (s.segs[i].start !== undefined && t >= (s.segs[i].shown ?? s.segs[i].start)) j = i;
    }
    if (j === s.cur) return;
    s.cur = j;
    const seg = s.segs[j];
    this.index = seg.qi;
    const late = t - (seg.shown ?? seg.start);
    log(`playing ${seg.qi + 1}/${this.queue.length}${late > 2 ? `, noticed ${Math.round(late)} s late` : ''}${screenOffNote()}`);
    this.showMetadata();
    this.emit('song');
  }

  // Once a second: notices song changes (also done on timeupdate), keeps the
  // lock screen current, and keeps the stream fed.
  tick() {
    this.notice();
    if (!formatProven && this.s && !this.s.basic && !this.el.paused && this.position() > 30) formatProven = true;
    this.ticks++;
    if (this.ticks % 300 === 0 && screenOffNote()) log(`still playing${screenOffNote()}`);
    // Every 10 s, not every second: the browser runs the lock screen's bar on
    // by itself, and each call made Chrome redo its media notification.
    // Seeks, songs and play/pause set it straight away (positionNow).
    if (this.ticks % 10 === 1) this.positionNow();
    if (this.ticks % 10 === 0) this.tellNative();
    this.pump();
    this.emit('tick');
  }

  positionNow() {
    if ('mediaSession' in navigator && !this.mediaLent && this.playing && this.duration() > 0) {
      try {
        navigator.mediaSession.setPositionState({
          duration: this.duration(), position: Math.min(this.position(), this.duration()), playbackRate: 1,
        });
      } catch { /* rejected mid-change */ }
    }
  }

  // ---------- lock screen ----------
  //
  // No play reporting to Jellyfin, on purpose (privacy: gather nothing about
  // listeners that isn't needed). Jellyfin's /Sessions/Playing
  // reports would put every song each person plays in its activity log and
  // play counts. Without them Jellyfin only streams the audio it's asked for.

  showMetadata() {
    const item = this.current;
    if (this.mediaLent || !item || !('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: item.Name,
      artist: api.artistOf(item),
      album: item.Album || '',
      artwork: [{ src: api.artUrl(item, 512), sizes: '512x512', type: 'image/jpeg' }],
    });
  }

  // TV borrows the browser's media controls (the notification and lock
  // screen panel) while it's open, so its buttons work the picture instead
  // of the paused music (tv.js claimMedia). Lent, the player leaves the panel
  // alone; given back, it puts its own buttons and song back.
  lendMediaSession() { this.mediaLent = true; }
  takeBackMediaSession() {
    this.mediaLent = false;
    this.setupMediaSession();
    if (this.current) this.showMetadata();
    else if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
  }

  setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const handlers = {
      play: () => this.el.play(),
      pause: () => this.el.pause(),
      nexttrack: () => this.next(),
      previoustrack: () => this.prev(),
      seekto: (d) => this.seek(d.seekTime),
      stop: () => this.stop(),
    };
    for (const [action, fn] of Object.entries(handlers)) {
      try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* unsupported */ }
    }
  }

  // ---------- the Android app ----------
  //
  // The Android app's WebView gives the page's mediaSession to no one: no
  // lock screen, no notification, and Bluetooth/headset buttons do nothing.
  // So the app runs its own media session, fed from here, and calls back
  // window.fretzpodMedia(action, arg) when a button is pressed.

  setupNative() {
    if (!window.FretzpodAndroid?.media) return;
    const handlers = {
      play: () => this.el.play(),
      pause: () => this.el.pause(),
      nexttrack: () => this.next(),
      previoustrack: () => this.prev(),
      seekto: (sec) => this.seek(sec),
      stop: () => this.stop(),
    };
    window.fretzpodMedia = (action, arg) => { handlers[action]?.(arg); };
    this.on((what) => { if (what === 'song' || what === 'state') this.tellNative(); });
    // A seek or a restart partway in moves the lock screen's progress bar.
    for (const e of ['seeked', 'playing']) this.el.addEventListener(e, () => { this.tellNative(); this.positionNow(); });
  }

  // Whether song qi would stream over the network: the same test
  // api.songStreamUrl makes (stored songs are raw AAC, and Basic mode always
  // streams from Jellyfin). Past the end of the queue: no.
  needsNet(qi) {
    const item = this.queue[qi];
    if (!item) return false;
    return this.basic || !streamType || !!streamType.mux || streamType.codec !== 'aac' || !api.isStored(item.Id);
  }

  tellNative() {
    const native = window.FretzpodAndroid;
    if (!native?.media) return;
    const item = this.current;
    try {
      native.media(JSON.stringify(!item ? { state: 'none' } : {
        state: this.paused ? 'paused' : 'playing',
        title: item.Name,
        artist: api.artistOf(item),
        album: item.Album || '',
        art: api.artUrl(item, 512),
        duration: this.duration() || 0,
        position: this.position() || 0,
        // Whether the Wi-Fi lock is needed (MediaService hold): not while this
        // song and the next both come from the phone's own library.
        // A blend always comes from the server.
        net: this.needsNet(this.index) || this.needsNet(this.index + 1)
          || !!this.opts.join?.(item.Id, this.queue[this.index + 1]?.Id),
      }));
    } catch { /* app too old for this */ }
  }
}
