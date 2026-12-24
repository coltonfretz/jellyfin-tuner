/*
 * Tuner: radio dial and TV surf mode pages for jellyfin-web.
 *
 * Injected into index.html by the plugin's middleware. It adds a "Radio" link to the
 * sidebar and renders its own page into Jellyfin's page container, the same way
 * Jellyfin's own views swap in and out. All playback uses one <audio> element owned
 * by this script, so radio keeps going while the user browses elsewhere.
 *
 * Talks only to the plugin's /Tuner/* endpoints. Those relay station streams (most
 * stations are plain http, which an https page can't play) and read in-stream song
 * titles, which a browser can't do itself.
 */
(function () {
    'use strict';
    if (window.__tunerLoaded) return;
    window.__tunerLoaded = true;
    guardUserList();

    // Jellyfin's Watch party menu shows each member's picture by looking them up in the
    // server's user list (GET /Users), and it assumes that reply is a list. On 2026-11-20 one
    // viewer's page died with "c.find is not a function" in that menu, over and over while in
    // a party (Firefox and the desktop app, same machine); the server sends a proper list, so
    // the cause is still open. Here: a reply that isn't a list reads as an empty one (the menu
    // just has no member pictures), and that reply, or Jellyfin's crash page if it shows
    // anyway, goes to the server log once via /Tuner/diag.
    function guardUserList() {
        const isUserList = (url) => {
            try { return /\/Users\/?$/i.test(new URL(url, location.href).pathname); } catch (e) { return false; }
        };
        const notAList = (text) => {
            try { return !Array.isArray(JSON.parse(text)); } catch (e) { return true; }
        };
        // What the guard has seen, for the crash report below.
        const seen = { requests: 0, last: '' };
        const note = (via, status, text) => {
            seen.requests++;
            let kind;
            try { const v = JSON.parse(text); kind = Array.isArray(v) ? 'list of ' + v.length : typeof v; } catch (e) { kind = 'not JSON'; }
            seen.last = `${via} HTTP ${status}, ${kind}, ${text == null ? -1 : String(text).length} chars`;
        };
        const sent = {};
        function send(kind, status, type, text, details) {
            if (sent[kind]) return;
            sent[kind] = true;
            try {
                if (!window.ApiClient || !ApiClient.getUrl) return;
                ApiClient.ajax({
                    type: 'POST',
                    url: ApiClient.getUrl('Tuner/diag/userlist'),
                    contentType: 'application/json',
                    data: JSON.stringify({
                        kind: kind,
                        status: status,
                        contentType: String(type || ''),
                        length: text == null ? -1 : String(text).length,
                        sample: String(text == null ? '(null)' : text).slice(0, 300),
                        details: details || '',
                        agent: navigator.userAgent,
                    }),
                }).catch(() => { /* only a diagnostic */ });
            } catch (e) { /* only a diagnostic */ }
        }
        const report = (status, type, text) => send('bad-reply', status, type, text);

        // If Jellyfin's "Unexpected Application Error" page shows anyway, say so with what
        // the guard saw, so the server log has more than the viewer's screenshot.
        const watchCrash = () => {
            const t = document.body ? document.body.innerText || '' : '';
            if (t.indexOf('Unexpected Application Error') < 0) return;
            send('crash', 0, '', t.slice(0, 300).replace(/\s+/g, ' '),
                `tuner ${tunerSrc.replace(/^.*\//, '')} | Array.find: ${typeof [].find} | /Users seen: ${seen.requests} (last: ${seen.last || 'none'}) | page: ${location.hash.slice(0, 80)}`);
        };
        const tunerSrc = (document.currentScript && document.currentScript.src) || '';
        setInterval(() => { if (!sent.crash) watchCrash(); }, 2000);
        repairSavedUserList();

        // Jellyfin 12.4 saves its data cache in the browser (IndexedDB "keyval-store", key
        // "jellyfin-query-cache") and on the next visit draws from it before asking the
        // server. The 2026-11-20 crash came from there: the guard above never saw a /Users
        // request, yet the saved user list wasn't a list, and Ctrl+Shift+R doesn't clear
        // IndexedDB. So: drop just that one bad entry, log what it was, and reload once so
        // Jellyfin starts without it. Everything else in the cache is left alone.
        // 2026-11-23: the same happened to the saved session list ("Sessions"), which the
        // admin Dashboard's Devices panel draws ("e.map is not a function"; a fresh browser was
        // fine). So every saved query Jellyfin expects a list from is checked, not just Users.
        // Removes bad saved lists; calls done(count, shape) when finished (0 if none).
        function cleanSavedUserList(done) {
            let req;
            try { req = indexedDB.open('keyval-store'); } catch (e) { done(0); return; }
            // Never create the database ourselves: abort if it doesn't exist yet.
            req.onupgradeneeded = () => { try { req.transaction.abort(); } catch (e) { /* ignore */ } };
            req.onerror = () => done(0);
            req.onsuccess = () => {
                const db = req.result;
                let count = 0, shape = '';
                try {
                    if (!db.objectStoreNames.contains('keyval')) { db.close(); done(0); return; }
                    const tx = db.transaction('keyval', 'readwrite');
                    const store = tx.objectStore('keyval');
                    const get = store.get('jellyfin-query-cache');
                    get.onsuccess = () => {
                        const saved = get.result;
                        const queries = saved && saved.clientState && saved.clientState.queries;
                        if (!Array.isArray(queries)) return;
                        const LISTS = ['Users', 'Sessions', 'Tasks', 'ConfigurationPages'];
                        const bad = queries.filter((q) => q && Array.isArray(q.queryKey) && LISTS.indexOf(q.queryKey[0]) >= 0
                            && (q.queryKey[0] !== 'Users' || q.queryKey.length === 1)
                            && q.state && q.state.data != null && !Array.isArray(q.state.data));
                        if (!bad.length) return;
                        const d = bad[0].state.data;
                        try { shape = JSON.stringify(d); } catch (e) { shape = String(d); }
                        shape = `${bad[0].queryKey[0]}: ${typeof d} ${d && d.constructor && d.constructor.name}: ${shape}`;
                        count = bad.length;
                        saved.clientState.queries = queries.filter((q) => bad.indexOf(q) < 0);
                        store.put(saved, 'jellyfin-query-cache');
                    };
                    tx.oncomplete = () => { db.close(); done(count, shape); };
                    tx.onerror = tx.onabort = () => { db.close(); done(0); };
                } catch (e) { try { db.close(); } catch (x) { /* ignore */ } done(0); }
            };
        }
        function repairSavedUserList() {
            if (!window.indexedDB) return;
            let reloaded = false;
            try { reloaded = sessionStorage.getItem('tnr.userListRepaired') === '1'; } catch (e) { /* private mode */ }
            cleanSavedUserList((count, shape) => {
                if (!count) return;
                const whenReady = (fn, tries) => (window.ApiClient && ApiClient.getUrl) || tries <= 0 ? fn() : setTimeout(() => whenReady(fn, tries - 1), 250);
                whenReady(() => {
                    send('saved-cache', 0, '', shape, `removed ${count} saved user list(s) | tuner ${tunerSrc.replace(/^.*\//, '')}${reloaded ? ' | after the reload' : ''}`);
                    if (reloaded) return;
                    try { sessionStorage.setItem('tnr.userListRepaired', '1'); } catch (e) { /* private mode */ }
                    // Jellyfin may have written its in-memory copy back meanwhile: clean again, then reload.
                    setTimeout(() => cleanSavedUserList(() => location.reload()), 1200);
                }, 40);
            });
        }

        // axios (what Jellyfin's newer screens use) reads responseText and parses it itself.
        try {
            const desc = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText');
            const respDesc = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'response');
            const open = XMLHttpRequest.prototype.open;
            if (desc && desc.get && respDesc && respDesc.get) {
                XMLHttpRequest.prototype.open = function (method, url) {
                    if (String(method).toUpperCase() === 'GET' && isUserList(String(url))) {
                        const xhr = this;
                        let noted = false;
                        const fixed = (raw) => {
                            if (xhr.readyState === 4 && !noted) { noted = true; note('xhr', xhr.status, raw); }
                            if (xhr.readyState !== 4 || xhr.status < 200 || xhr.status >= 300 || !notAList(raw)) return raw;
                            report(xhr.status, xhr.getResponseHeader('Content-Type'), raw);
                            return '[]';
                        };
                        Object.defineProperty(xhr, 'responseText', { configurable: true, get() { return fixed(desc.get.call(xhr)); } });
                        Object.defineProperty(xhr, 'response', {
                            configurable: true,
                            get() {
                                const r = respDesc.get.call(xhr);
                                if (typeof r === 'string') return fixed(r);
                                if (xhr.responseType === 'json' && r != null && !Array.isArray(r) && xhr.readyState === 4 && xhr.status >= 200 && xhr.status < 300) {
                                    report(xhr.status, xhr.getResponseHeader('Content-Type'), JSON.stringify(r));
                                    return [];
                                }
                                return r;
                            },
                        });
                    }
                    return open.apply(this, arguments);
                };
            }
        } catch (e) { /* leave XHR alone */ }

        // fetch, in case a Jellyfin update moves that request over to it.
        try {
            const origFetch = window.fetch;
            if (typeof origFetch === 'function') {
                window.fetch = function (input, init) {
                    const url = typeof input === 'string' ? input : (input && (input.href || input.url)) || '';
                    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
                    const p = origFetch.apply(this, arguments);
                    if (method !== 'GET' || !isUserList(url)) return p;
                    return p.then(async (res) => {
                        if (!res.ok) return res;
                        const text = await res.clone().text().catch(() => null);
                        note('fetch', res.status, text);
                        if (text == null || !notAList(text)) return res;
                        report(res.status, res.headers.get('Content-Type'), text);
                        return new Response('[]', { status: res.status, statusText: res.statusText, headers: res.headers });
                    });
                };
            }
        } catch (e) { /* leave fetch alone */ }
    }

    const ROUTE = '#/tuner/radio';
    const MUSIC_ROUTE = '#/tuner/music';
    // music.js (the Music page) has its own script tag, only when "Music page" is on in the
    // settings. All the tags are in the page before any script runs, so this is known now,
    // before the side menu and top bar are drawn. Radio then lives inside Music, as its last tab.
    const MUSIC_ON = !!document.querySelector('script[src*="Tuner/music.js"]');
    const music = () => (MUSIC_ON ? window.TunerMusic : null);
    // Books (2026-11-23): a store-like page for finding books and adding them to the library.
    // books.js has its own script tag, added only when Books is set up; it draws the page and
    // answers through window.TunerBooks, while page switching and the links stay here.
    const BOOKS_ON = !!document.querySelector('script[src*="Tuner/books.js"]');
    const books = () => (BOOKS_ON ? window.TunerBooks : null);
    const BOOKS_ROUTE = '#/tuner/books';
    // "One TV section" (setting): Surf, Jellyfin's Live TV ("Guide") and one TV library
    // ("Classics") become tabs of a single TV link. Read from our own script tag, like Music.
    const ME = document.currentScript;
    const TV_ON = !!(ME && ME.dataset.tvSection);
    const TV_CLASSICS = (ME && ME.dataset.tvClassics) || '';
    // "One Movies section" (setting): the Movies link gets tabs Movies | Classics, the second
    // being the movie library named here.
    const MOVIES_ON = !!(ME && ME.dataset.moviesSection);
    const MOVIES_CLASSICS = (ME && ME.dataset.moviesClassics) || '';
    // "Request site address" (setting): a Request link to Seerr. The server only passes
    // http(s) addresses through.
    const REQUEST_URL = (ME && ME.dataset.requestUrl) || '';
    const REQUEST_ROUTE = '#/tuner/request';
    // "Get apps" (setting): a row at the end of Jellyfin's settings menu (avatar -> Profile,
    // Display ...) opening a page of apps, the ones for this device first. The list itself
    // is fetched from /Tuner/apps when the page opens.
    const GET_APPS_ON = !!(ME && ME.dataset.getApps);
    // "Load item art on hover" (setting): see warmItemPages().
    const WARM_ON = !!(ME && ME.dataset.warmPages);
    const APPS_ROUTE = '#/tuner/apps';
    // Request opens INSIDE Fretzflix when it can (Fretzflix review 2026-11-05: the popup felt
    // like leaving the app). It can only when the request site shares a "site" with the
    // address Jellyfin is open on, e.g. requests.media.example.org inside
    // media.example.org: browsers don't send a site its sign-in cookie inside another
    // site's page, so Seerr would ask to sign in forever. Elsewhere (e.g. a LAN-only
    // jellyfin.lan) it still opens in a new tab.
    // "Same site" here: the request host is the page's host, or under it, or under the
    // page's parent when that parent still has 3+ labels (tv.media.example.org ->
    // media.example.org; never just example.org or a bare LAN name). And both https.
    // The browser must also be new enough to RUN the request site. Seerr 3.5 is a Next.js
    // 16 build aimed at Chrome 111+: its scripts use `??=` (a syntax error before Chrome 85,
    // which kills the whole script), structuredClone (98) and Array.at (92). Jellyfin's
    // desktop app runs Chromium 83-87, so there Seerr showed its server-drawn page with no
    // working script, and "Sign in" just reloaded the form (2026-11-05, never reached
    // Seerr). The test checks those features plus Array.toSorted (Chrome 110, Firefox 115,
    // Safari 16) as a stand-in for "about Seerr's minimum". Failing it isn't an error:
    // Request opens in the system browser instead, where Seerr works.
    const CAN_RUN_REQUEST_SITE = (() => {
        try { new Function('let a; a ??= 1; return a;')(); } catch (e) { return false; }
        return typeof window.structuredClone === 'function' && typeof [].at === 'function' &&
            typeof [].toSorted === 'function';
    })();
    const REQUEST_EMBED = (() => {
        if (!REQUEST_URL || !CAN_RUN_REQUEST_SITE) return false;
        try {
            const u = new URL(REQUEST_URL);
            if (u.protocol !== 'https:' || location.protocol !== 'https:') return false;
            const here = location.hostname, parent = here.split('.').slice(1).join('.');
            const bases = [here].concat(parent.split('.').length >= 3 ? [parent] : []);
            return bases.some((b) => u.hostname === b || u.hostname.endsWith('.' + b));
        } catch (e) { return false; }
    })();
    const PAGE_ID = 'tnr-radio-page';
    const NOWPLAYING_MS = 20000;
    const FAV_COLOR = '#B8860B';

    const S = {
        loaded: false,
        ticket: '',
        genres: [],          // [{name, color, stations:[{number,name,hasLogo}]}]
        jamGenres: [],       // [{name, color}]
        mode: 'live',        // 'live' | 'jamendo'
        gi: 0, si: 0,        // selected genre / station in the current mode
        playing: null,       // {kind:'live', station, genre} | {kind:'jam', track, genre}
        nowTitle: '',
        jamQueue: [], jamFetching: false,
        search: '',
        active: null,        // which of our pages is showing: 'radio' | 'tv' | null
        revealActive: false, // scroll the playing station into view on the next list render
        pageVisible: false, prevPage: null, locSig: '', locTimer: null,
        nowTimer: null, retried: false,
        reqNext: null,       // request-site address to open next (from an empty search)
    };

    // ---------- small helpers ----------

    const $ = (sel, root) => (root || document).querySelector(sel);
    // Is the signed-in user a server admin? Only admins can change plugin settings, so only
    // they see "check the settings" hints; friends get a plain message instead (Fretzflix
    // review 2026-11-06: friends were told to fix Dashboard settings they can't open).
    // Cached per user id, so switching users asks again.
    const ADMIN = { id: null, is: false };
    async function isAdmin() {
        const id = window.ApiClient && ApiClient.getCurrentUserId && ApiClient.getCurrentUserId();
        if (!id) return false;
        if (ADMIN.id !== id) {
            let is = false;
            try { const u = await ApiClient.getCurrentUser(); is = !!(u && u.Policy && u.Policy.IsAdministrator); } catch (e) { /* not admin */ }
            ADMIN.id = id; ADMIN.is = is;
        }
        return ADMIN.is;
    }
    // A friendly "not working" line, plus the settings hint for admins only.
    async function troubleHtml(friendText, adminHint) {
        return `<div class="tnr-empty">${esc(friendText)}${(await isAdmin()) ? ' ' + esc(adminHint) : ''}</div>`;
    }
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    // An image address as CSS inside a style attribute. esc() alone isn't enough there:
    // the browser decodes &#39; back to ' before reading the CSS, so a quote or bracket in
    // the address (Jamendo's come from a third party) could end url('...') early. Those
    // characters are percent-encoded instead, which URLs allow.
    const bgImage = (u) => `background-image:url('${esc(String(u).replace(/['"()\\\s]/g, (c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')))}')`;
    const userKey = (k) => `tuner.${k}.${(window.ApiClient && ApiClient.getCurrentUserId && ApiClient.getCurrentUserId()) || 'anon'}`;
    function store(k, v) { try { localStorage.setItem(userKey(k), JSON.stringify(v)); } catch (e) { /* private mode */ } }
    function load(k, d) { try { const v = localStorage.getItem(userKey(k)); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }

    function api(path, opts) {
        return ApiClient.ajax(Object.assign({ type: 'GET', url: ApiClient.getUrl(path), dataType: 'json' }, opts || {}));
    }
    // Absolute URL for an <audio>/<img> src: no auth header possible, so a ticket rides along.
    const mediaUrl = (path) => ApiClient.getUrl(path) + '?t=' + encodeURIComponent(S.ticket);
    const logoUrl = (st) => (st && st.hasLogo ? mediaUrl(`Tuner/radio/${st.number}/logo`) : '');
    const initials = (n) => String(n).replace(/[^A-Za-z0-9 ]/g, '').split(' ').filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();

    let toastTimer;
    function toast(msg) {
        let t = $('.tnr-toast');
        if (!t) { t = document.createElement('div'); t.className = 'tnr-toast'; document.body.appendChild(t); }
        t.textContent = msg; t.classList.add('show');
        clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
    }

    // A short burst of filtered noise between stations, so tuning feels like a dial.
    let actx = null;
    function staticBlip() {
        if (!load('static', true)) return;
        try {
            actx = actx || new (window.AudioContext || window.webkitAudioContext)();
            const n = Math.floor(actx.sampleRate * 0.14), buf = actx.createBuffer(1, n, actx.sampleRate), d = buf.getChannelData(0);
            for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / n) * 0.12;
            const src = actx.createBufferSource(); src.buffer = buf;
            const f = actx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = 2200;
            src.connect(f).connect(actx.destination); src.start();
        } catch (e) { /* audio context blocked: tuning still works, just silently */ }
    }

    // ---------- data ----------

    function favorites() { return load('favs', []); }
    function isFav(number) { return favorites().includes(number); }

    // The dial shows a "Favorites" genre first once anything is starred.
    function liveGenres() {
        const favs = favorites();
        if (!favs.length) return S.genres;
        const all = new Map();
        S.genres.forEach((g) => g.stations.forEach((s) => all.set(s.number, Object.assign({ genre: g.name, color: g.color }, s))));
        const stations = favs.map((n) => all.get(n)).filter(Boolean);
        return stations.length ? [{ name: 'Favorites', color: FAV_COLOR, stations }].concat(S.genres) : S.genres;
    }
    function genresForMode() { return S.mode === 'live' ? liveGenres() : S.jamGenres; }
    function colorOfStation(st, g) { return st.color || (g && g.color) || '#455A64'; }

    async function loadCatalog() {
        const data = await api('Tuner/radio');
        S.ticket = data.ticket;
        S.genres = data.genres || [];
        S.jamGenres = data.jamendo || [];
        S.loaded = true;
        const last = load('last', null);
        if (last && last.mode === 'live') {
            const gs = liveGenres(); const gi = gs.findIndex((g) => g.name === last.genre);
            if (gi >= 0) { S.gi = gi; S.si = Math.max(0, gs[gi].stations.findIndex((s) => s.number === last.number)); }
        }
    }

    // ---------- playback ----------

    function audio() {
        let a = $('#tnr-audio');
        if (!a) {
            a = document.createElement('audio');
            a.id = 'tnr-audio'; a.preload = 'none';
            a.addEventListener('ended', () => { if (S.playing && S.playing.kind === 'jam') nextJam(); });
            a.addEventListener('error', onAudioError);
            a.addEventListener('playing', () => { S.retried = false; renderAll(); });
            a.addEventListener('pause', renderAll);
            document.body.appendChild(a);
        }
        return a;
    }

    async function onAudioError() {
        const p = S.playing;
        if (!p) return;
        if (p.kind === 'live' && !S.retried) {
            // Most likely a stale ticket (Jellyfin restarted). Refresh it once and retry.
            S.retried = true;
            try { await loadCatalog(); playLive(p.station, p.genre, true); return; } catch (e) { /* fall through */ }
        }
        if (p.kind === 'jam') { nextJam(); return; }
        toast(`${p.station.name} isn't answering right now`);
        renderAll();
    }

    // Radio and Jellyfin's own player share the speakers, so starting the radio STOPS
    // whatever Jellyfin is playing in this browser. It used to pause it, which left
    // Jellyfin's bottom bar showing the old song under a playing station (Fretzflix review
    // 2026-11-05: "the mini-player kept showing the last song"). Stopping clears the bar;
    // a video keeps its resume point as usual. Works with or without the Music page.
    async function stopJellyfin() {
        try {
            const list = await ApiClient.getJSON(ApiClient.getUrl('Sessions', { deviceId: ApiClient.deviceId() }));
            const mine = (list || []).find((x) => x.UserId === ApiClient.getCurrentUserId() && x.NowPlayingItem);
            if (mine) await ApiClient.ajax({ type: 'POST', url: ApiClient.getUrl(`Sessions/${mine.Id}/Playing/Stop`) });
        } catch (e) { /* nothing playing, or no session yet: nothing to stop */ }
    }

    function playLive(st, g, quiet) {
        if (!quiet) staticBlip();
        stopJellyfin();
        S.playing = { kind: 'live', station: st, genre: g };
        S.nowTitle = '';
        const a = audio();
        a.src = mediaUrl(`Tuner/radio/${st.number}/stream`);
        a.play().catch(() => { /* autoplay refusal: the play button still works */ });
        store('last', { mode: 'live', genre: g.name, number: st.number });
        pollNowPlaying(true);
        renderAll();
    }

    async function startJam(g) {
        staticBlip();
        stopJellyfin();
        S.jamQueue = [];
        S.playing = { kind: 'jam', track: null, genre: g };
        renderAll();
        await refillJam(g);
        nextJam(true);
    }

    async function refillJam(g) {
        if (S.jamFetching) return;
        S.jamFetching = true;
        try {
            const batch = await api(`Tuner/jamendo/${encodeURIComponent(g.name)}/tracks?count=20`);
            const seen = new Set(S.jamQueue.map((t) => t.id));
            (batch || []).forEach((t) => { if (!seen.has(t.id)) S.jamQueue.push(t); });
        } catch (e) { toast('Jamendo is not responding'); }
        S.jamFetching = false;
    }

    function nextJam(quiet) {
        const p = S.playing;
        if (!p || p.kind !== 'jam') return;
        const t = S.jamQueue.shift();
        if (!t) { toast(`No ${p.genre.name} tracks right now`); return; }
        if (!quiet) staticBlip();
        p.track = t;
        S.nowTitle = `${t.artist} - ${t.name}`;
        const a = audio(); a.src = t.audio; a.play().catch(() => {});
        if (S.jamQueue.length < 4) refillJam(p.genre).then(renderAll);
        updateMediaSession(); renderAll();
    }

    // Is what's playing the thing the radio card is showing? The card follows the selected
    // tab (Live or Jamendo) and genre, while the audio can be something else: a live station
    // keeps playing when you switch to the Jamendo tab. Without this the Jamendo tab said
    // "Press play to start" with the station's song as "Now playing" and a Pause button
    // (Fretzflix review 2026-11-05).
    function cardIsPlaying() {
        const p = S.playing;
        if (!p) return false;
        if (S.mode === 'jamendo') {
            const g = genresForMode()[S.gi];
            return p.kind === 'jam' && !!g && p.genre.name === g.name;
        }
        return p.kind === 'live';
    }

    // The card's own Play button: on a tab showing something other than what's playing, it
    // switches to this tab's station instead of pausing the other one. Everything else
    // (mini player, media keys, Space, the Music page) keeps plain play/pause.
    function cardPlay() {
        if (S.playing && !cardIsPlaying()) { tuneTo(S.gi, S.si); return; }
        togglePlay();
    }

    function togglePlay() {
        const a = audio();
        if (!S.playing) { tuneTo(S.gi, S.si); return; }
        if (a.paused) {
            // Live radio resumed after a pause should be live again, not minutes behind.
            if (S.playing.kind === 'live') playLive(S.playing.station, S.playing.genre, true);
            else a.play().catch(() => {});
        } else a.pause();
        renderAll();
    }

    function stop() { const a = audio(); a.pause(); a.removeAttribute('src'); a.load(); S.playing = null; S.nowTitle = ''; renderAll(); }

    async function pollNowPlaying(immediate) {
        clearTimeout(S.nowTimer);
        const p = S.playing;
        if (!p || p.kind !== 'live') return;
        if (!immediate) {
            try {
                const r = await api(`Tuner/radio/${p.station.number}/nowplaying`);
                if (S.playing === p && r.title !== S.nowTitle) { S.nowTitle = r.title || ''; renderAll(); }
            } catch (e) { /* keep last title */ }
        }
        S.nowTimer = setTimeout(() => pollNowPlaying(false), immediate ? 1500 : NOWPLAYING_MS);
    }

    // Lock screen / Android notification / media keys.
    function updateMediaSession() {
        if (!('mediaSession' in navigator)) return;
        const p = S.playing;
        if (!p) { navigator.mediaSession.metadata = null; return; }
        const art = p.kind === 'live' ? logoUrl(p.station) : (p.track && p.track.image);
        navigator.mediaSession.metadata = new MediaMetadata({
            title: S.nowTitle || (p.kind === 'live' ? p.station.name : (p.track ? p.track.name : p.genre.name)),
            artist: p.kind === 'live' ? p.station.name : (p.track ? p.track.artist : 'Jamendo'),
            album: p.kind === 'live' ? p.genre.name : `Jamendo · ${p.genre.name}`,
            artwork: art ? [{ src: art, sizes: '400x400' }] : [],
        });
        try {
            navigator.mediaSession.setActionHandler('nexttrack', () => (S.playing && S.playing.kind === 'jam' ? nextJam() : step(1)));
            navigator.mediaSession.setActionHandler('previoustrack', () => step(-1));
            navigator.mediaSession.setActionHandler('play', togglePlay);
            navigator.mediaSession.setActionHandler('pause', togglePlay);
        } catch (e) { /* older browsers lack some actions */ }
    }

    // ---------- tuning ----------

    function tuneTo(gi, si) {
        const gs = genresForMode();
        if (!gs.length) return;
        S.revealActive = true;
        S.gi = (gi + gs.length) % gs.length;
        const g = gs[S.gi];
        if (S.mode === 'live') {
            S.si = Math.max(0, Math.min(si, g.stations.length - 1));
            playLive(g.stations[S.si], g);
        } else {
            S.si = 0;
            startJam(g);
        }
    }

    // Up/down: next station, rolling into the next genre at either end, like a dial.
    function step(d) {
        if (S.mode === 'jamendo') { if (d > 0 && S.playing && S.playing.kind === 'jam') nextJam(); return; }
        const gs = genresForMode(); if (!gs.length) return;
        let gi = S.gi, si = S.si + d;
        if (si < 0) { gi = (gi - 1 + gs.length) % gs.length; si = gs[gi].stations.length - 1; }
        else if (si >= gs[gi].stations.length) { gi = (gi + 1) % gs.length; si = 0; }
        tuneTo(gi, si);
    }
    function stepGenre(d) { tuneTo(S.gi + d, 0); }

    // The dice: any station from any genre (Jamendo: any genre), never the one already on.
    // It tumbles for a moment first, so it feels like a roll rather than a skip.
    function randomStation() {
        const dice = $('.tnr-dice');
        if (dice && dice.classList.contains('rolling')) return;
        const gs = genresForMode(); if (!gs.length) return;
        const picks = [];
        gs.forEach((g, gi) => (S.mode === 'live' ? g.stations : [null]).forEach((_, si) => {
            if (!(gi === S.gi && si === S.si && S.playing)) picks.push([gi, si]);
        }));
        if (!picks.length) return;
        const [gi, si] = picks[Math.floor(Math.random() * picks.length)];
        if (dice) dice.classList.add('rolling');
        setTimeout(() => { if (dice) dice.classList.remove('rolling'); tuneTo(gi, si); }, 600);
    }

    function setMode(m) {
        if (S.mode === m) return;
        S.mode = m; S.gi = 0; S.si = 0;
        renderPage();
    }

    function toggleFav() {
        const p = S.playing; if (!p || p.kind !== 'live') return;
        const favs = favorites(), n = p.station.number;
        const next = favs.includes(n) ? favs.filter((x) => x !== n) : favs.concat([n]);
        store('favs', next);
        // Keep the selection on the same station even though "Favorites" shifts the list.
        const gs = liveGenres(); const gi = gs.findIndex((g) => g.name === p.genre.name);
        if (gi >= 0) { S.gi = gi; S.si = Math.max(0, gs[gi].stations.findIndex((s) => s.number === n)); }
        toast(next.includes(n) ? 'Added to favorites' : 'Removed from favorites');
        renderPage();
    }

    async function keepTrack() {
        const p = S.playing; if (!p || p.kind !== 'jam' || !p.track) return;
        try {
            const r = await api(`Tuner/jamendo/keep/${p.track.id}`, { type: 'POST' });
            toast((r && r.message) || 'Saved');
        } catch (e) {
            let msg = "Couldn't save that track";
            try { msg = JSON.parse(e.responseText || '{}').message || msg; } catch (x) { /* keep default */ }
            toast(msg);
        }
    }

    // ---------- rendering ----------

    function tileHtml(st, g, extraClass) {
        const color = colorOfStation(st, g), url = logoUrl(st);
        return url
            ? `<div class="tnr-tile ${extraClass || ''}" style="background-color:${esc(color)};${bgImage(url)}"></div>`
            : `<div class="tnr-tile ${extraClass || ''}" style="background-color:${esc(color)}">${esc(initials(st.name))}</div>`;
    }

    function renderPage() {
        const page = $('#' + PAGE_ID);
        if (!page || !S.loaded) return;
        const root = $('.tnr-wrap', page);
        const hasJam = S.jamGenres.length > 0;
        root.innerHTML = `${music() ? music().tabsHtml('radio') : ''}
            <div class="tnr-head">
                <h1>Radio</h1>
                <input class="tnr-search" type="search" placeholder="Search stations" value="${esc(S.search)}" aria-label="Search stations">
                <button class="tnr-btn tnr-dice" title="Random station (R)" aria-label="Random station"><span class="material-icons" aria-hidden="true">casino</span></button>
                <button class="tnr-btn tnr-static" title="Tuning sound">${load('static', true) ? 'Static on' : 'Static off'}</button>
            </div>
            ${hasJam ? `<div class="tnr-modes">
                <button class="tnr-mode ${S.mode === 'live' ? 'on' : ''}" data-mode="live">Live radio</button>
                <button class="tnr-mode ${S.mode === 'jamendo' ? 'on' : ''}" data-mode="jamendo">Jamendo</button>
            </div>` : ''}
            <div class="tnr-scale"><div class="tnr-needle"></div></div>
            <div class="tnr-genres"></div>
            <div class="tnr-main">
                <div class="tnr-list"></div>
                <div class="tnr-card"></div>
            </div>`;
        $('.tnr-search', root).addEventListener('input', (e) => { S.search = e.target.value; renderList(); });
        $('.tnr-search', root).addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { const first = $('.tnr-row', root); if (first) first.click(); }
            if (e.key === 'Escape') { e.target.value = ''; S.search = ''; renderList(); e.target.blur(); }
        });
        $('.tnr-static', root).addEventListener('click', (e) => { const v = !load('static', true); store('static', v); e.currentTarget.textContent = v ? 'Static on' : 'Static off'; });
        $('.tnr-dice', root).addEventListener('click', randomStation);
        root.querySelectorAll('.tnr-mode').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
        $('.tnr-scale', root).addEventListener('click', (e) => {
            // Clicking the scale tunes to the genre under the pointer.
            const r = e.currentTarget.getBoundingClientRect(), gs = genresForMode();
            tuneTo(Math.floor(((e.clientX - r.left) / r.width) * gs.length), 0);
        });
        [$('.tnr-scale', root), $('.tnr-genres', root)].forEach((el) => {
            let x0 = null;
            el.addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; }, { passive: true });
            el.addEventListener('touchend', (e) => {
                if (x0 == null) return;
                const dx = e.changedTouches[0].clientX - x0; x0 = null;
                if (Math.abs(dx) > 40) stepGenre(dx < 0 ? 1 : -1);
            });
        });
        if (music()) music().bind(root);
        renderScale(); renderAll();
    }

    function renderScale() {
        const scale = $('.tnr-scale'); if (!scale) return;
        const gs = genresForMode();
        scale.querySelectorAll('.tnr-tick, .tnr-ticklabel').forEach((n) => n.remove());
        const html = [];
        // Thin out the numbers when the dial is narrow (phones) so they don't run together.
        const every = Math.max(1, Math.ceil((gs.length * 40) / Math.max(1, scale.clientWidth)));
        gs.forEach((g, i) => {
            const x = ((i + 0.5) / gs.length) * 100;
            html.push(`<div class="tnr-tick" style="left:${x}%"></div>`);
            // Live genres label with their channel block (1000, 1100...). Jamendo has no
            // numbers, so it gets short names that stay unique (Metalcore vs Metal).
            const label = S.mode === 'live'
                ? (g.name === 'Favorites' ? 'Fav' : (g.stations[0] ? Math.floor(g.stations[0].number / 100) * 100 : ''))
                : shortName(g.name);
            if (i % every === 0) html.push(`<div class="tnr-ticklabel" style="left:${x}%">${esc(label)}</div>`);
            for (let k = 1; k < 5; k++) html.push(`<div class="tnr-tick minor" style="left:${x + (k / 5) * (100 / gs.length)}%"></div>`);
        });
        scale.insertAdjacentHTML('afterbegin', html.join(''));
    }

    const SHORT = { 'Metalcore': 'Core', 'Hard Rock': 'Hard', 'Alternative': 'Alt', 'Punk & Emo': 'Punk', 'Hip-Hop': 'Hip-Hop',
        'Electronic': 'Electro', 'Chill & Lo-Fi': 'Chill', 'Pop & Hits': 'Pop', 'Country & Blues': 'Country',
        'Jazz & Soul': 'Jazz', 'Classical & Soundtrack': 'Classical', 'Reggae & Latin': 'Reggae' };
    const shortName = (n) => SHORT[n] || n.split(' ')[0];

    function renderAll() {
        renderNeedle(); renderGenres(); renderList(); renderCard(); renderMini(); updateMediaSession();
    }

    function renderNeedle() {
        const n = $('.tnr-needle'); if (!n) return;
        const gs = genresForMode(); if (!gs.length) return;
        const count = S.mode === 'live' ? Math.max(1, gs[S.gi].stations.length) : 1;
        const pos = ((S.gi + (S.mode === 'live' ? (S.si + 0.5) / count : 0.5)) / gs.length) * 100;
        n.style.left = `calc(${pos}% - 1px)`;
    }

    function renderGenres() {
        const row = $('.tnr-genres'); if (!row) return;
        const gs = genresForMode(); if (!gs.length) { row.innerHTML = ''; return; }
        // Show the selected genre with two neighbors each side, wrapping like a dial.
        const span = Math.min(2, Math.floor((gs.length - 1) / 2));
        const html = [];
        for (let o = -span; o <= span; o++) {
            const j = (S.gi + o + gs.length) % gs.length, g = gs[j];
            html.push(`<button class="tnr-genre ${o === 0 ? 'on' : ''}" data-gi="${j}" style="background:${esc(g.color)}">${esc(g.name)}</button>`);
        }
        row.innerHTML = html.join('');
        row.querySelectorAll('.tnr-genre').forEach((b) => b.addEventListener('click', () => tuneTo(+b.dataset.gi, 0)));
    }

    function renderList() {
        const list = $('.tnr-list'); if (!list) return;
        const gs = genresForMode(); if (!gs.length) { list.innerHTML = '<div class="tnr-empty">No stations yet.</div>'; return; }
        const p = S.playing, a = audio();
        const live = (n) => p && p.kind === 'live' && p.station.number === n && !a.paused;

        if (S.mode === 'live' && S.search.trim()) {
            // Search across every live station regardless of the selected genre.
            const q = S.search.trim().toLowerCase(), hits = [];
            S.genres.forEach((g, gi) => g.stations.forEach((st, si) => { if (st.name.toLowerCase().includes(q) || g.name.toLowerCase().includes(q)) hits.push({ st, g, gi, si }); }));
            list.innerHTML = hits.length ? hits.slice(0, 60).map((h) => `
                <div class="tnr-row" data-name="${esc(h.g.name)}" data-number="${h.st.number}">
                    ${tileHtml(h.st, h.g)}
                    <div class="tnr-row-text"><div class="tnr-row-name">${esc(h.st.name)}</div><div class="tnr-row-sub">${h.st.number} · ${esc(h.g.name)}</div></div>
                    ${live(h.st.number) ? '<span class="material-icons tnr-live">volume_up</span>' : ''}
                </div>`).join('') : '<div class="tnr-empty">No stations match.</div>';
            list.querySelectorAll('.tnr-row').forEach((r) => r.addEventListener('click', () => {
                const lg = liveGenres(), gi = lg.findIndex((g) => g.name === r.dataset.name);
                const si = lg[gi].stations.findIndex((s) => s.number === +r.dataset.number);
                tuneTo(gi, si);
            }));
            return;
        }

        if (S.mode === 'jamendo') {
            const g = gs[S.gi];
            const cur = p && p.kind === 'jam' && p.genre.name === g.name ? p.track : null;
            const upcoming = cur ? S.jamQueue.slice(0, 8) : [];
            list.innerHTML = cur || upcoming.length
                ? `<div class="tnr-row-sub" style="padding:.2em .6em .5em">Up next on Jamendo ${esc(g.name)}</div>` + upcoming.map((t) => `
                    <div class="tnr-row">
                        <div class="tnr-tile" style="background-color:${esc(g.color)};${bgImage(t.image)}"></div>
                        <div class="tnr-row-text"><div class="tnr-row-name">${esc(t.name)}</div><div class="tnr-row-sub">${esc(t.artist)}</div></div>
                    </div>`).join('')
                : `<div class="tnr-empty">Press play to begin</div>`;
            return;
        }

        const g = gs[S.gi];
        list.innerHTML = g.stations.map((st, si) => `
            <div class="tnr-row ${si === S.si ? 'on' : ''}" data-si="${si}">
                ${tileHtml(st, g)}
                <div class="tnr-row-text"><div class="tnr-row-name">${esc(st.name)}</div><div class="tnr-row-sub">${st.number}${st.genre ? ' · ' + esc(st.genre) : ''}</div></div>
                ${isFav(st.number) ? '<span class="material-icons tnr-star">star</span>' : ''}
                ${live(st.number) ? '<span class="material-icons tnr-live">volume_up</span>' : ''}
            </div>`).join('');
        list.querySelectorAll('.tnr-row').forEach((r) => r.addEventListener('click', () => tuneTo(S.gi, +r.dataset.si)));
        // Only after a tune, so a song-title refresh never yanks someone who scrolled away.
        const on = S.revealActive && $('.tnr-row.on', list);
        S.revealActive = false;
        if (on) {
            const r = on.getBoundingClientRect();
            if (r.top < 0 || r.bottom > window.innerHeight) on.scrollIntoView({ block: 'nearest' });
        }
    }

    function renderCard() {
        const card = $('.tnr-card'); if (!card) return;
        const gs = genresForMode(); if (!gs.length) { card.innerHTML = ''; return; }
        const p = S.playing, a = audio(), mine = cardIsPlaying(), paused = !mine || a.paused;
        const btn = (cls, icon, label, disabled) => `<button class="tnr-btn ${cls}" aria-label="${label}" title="${label}" ${disabled ? 'disabled' : ''}><span class="material-icons">${icon}</span></button>`;
        let tile, name, sub, controls;

        if (S.mode === 'jamendo') {
            const g = gs[S.gi];
            const t = p && p.kind === 'jam' && p.genre.name === g.name ? p.track : null;
            tile = t && t.image
                ? `<div class="tnr-tile" style="background-color:${esc(g.color)};${bgImage(t.image)}"></div>`
                : `<div class="tnr-tile" style="background-color:${esc(g.color)};padding:1em;box-sizing:border-box;line-height:1.3">Jamendo<br>${esc(g.name)}</div>`;
            name = t ? t.name : `Jamendo ${g.name}`;
            sub = t ? `${t.artist}${t.album ? ' · ' + t.album : ''}` : 'Creative Commons music';
            controls = btn('tnr-play', paused ? 'play_arrow' : 'pause', paused ? 'Play' : 'Pause')
                + btn('tnr-skip', 'skip_next', 'Skip', !t)
                + btn('tnr-keep', 'library_add', t && !t.downloadable ? "This artist doesn't allow downloads" : 'Keep in my library', !t || !t.downloadable)
                + btn('tnr-stop', 'stop', 'Stop', !mine);
        } else {
            const g = gs[S.gi], st = g.stations[S.si] || g.stations[0];
            const shown = p && p.kind === 'live' ? p.station : st;
            const sg = p && p.kind === 'live' ? p.genre : g;
            tile = tileHtml(shown, sg);
            name = shown.name;
            sub = `${shown.number} · ${shown.genre || sg.name}`;
            controls = btn('tnr-prev', 'skip_previous', 'Previous station')
                + btn('tnr-play', paused ? 'play_arrow' : 'pause', paused ? 'Play' : 'Pause')
                + btn('tnr-next', 'skip_next', 'Next station')
                + btn('tnr-fav', isFav(shown.number) ? 'star' : 'star_border', isFav(shown.number) ? 'Remove from favorites' : 'Add to favorites', !mine)
                + btn('tnr-stop', 'stop', 'Stop', !mine);
        }

        // Live radio: the box shows the song from the stream. Jamendo already shows the
        // song in the card itself, so the box previews what's next instead.
        let npLabel = 'Now playing', title;
        if (p && !mine) {
            // Something else is on: say what, and that Play here switches to this.
            title = p.kind === 'live' ? `${p.station.name} is playing. Press play to switch.`
                : `Jamendo ${p.genre.name} is playing. Press play to switch.`;
        } else if (S.mode === 'jamendo' && p && p.kind === 'jam' && p.track) {
            const nx = S.jamQueue[0];
            npLabel = 'Up next';
            title = nx ? `${nx.artist} - ${nx.name}` : 'Finding more tracks…';
        } else {
            title = !p ? 'Not playing' : (a.paused ? 'Paused' : (S.nowTitle || (p.kind === 'live' ? "This station doesn't share song titles" : 'Loading…')));
        }
        card.innerHTML = `${tile}
            <p class="tnr-card-name">${esc(name)}</p>
            <p class="tnr-card-sub">${esc(sub)}</p>
            <div class="tnr-np"><p class="tnr-np-label">${npLabel}</p><p class="tnr-np-title">${esc(title)}</p></div>
            <div class="tnr-controls">${controls}</div>
            <div class="tnr-hint">${S.mode === 'jamendo'
                ? 'Left/right changes genre. N skips, K keeps, Space plays or pauses.'
                : 'Arrow keys tune: up/down station, left/right genre. Space plays or pauses.'}</div>`;
        const on = (sel, fn) => { const b = $(sel, card); if (b) b.addEventListener('click', fn); };
        on('.tnr-prev', () => step(-1)); on('.tnr-next', () => step(1)); on('.tnr-play', cardPlay);
        on('.tnr-fav', toggleFav); on('.tnr-stop', stop); on('.tnr-skip', () => nextJam()); on('.tnr-keep', keepTrack);
    }

    function renderMini() {
        let m = $('.tnr-mini');
        if (!m) {
            m = document.createElement('div'); m.className = 'tnr-mini';
            document.body.appendChild(m);
        }
        const p = S.playing;
        const dj = !p && music() ? music().djNow() : null;
        if (dj && !(S.active === 'music' && music().showsPlaying())) { drawDjMini(m, dj); return; }
        if (!p || S.pageVisible) { m.classList.remove('show'); return; }
        const a = audio();
        const name = p.kind === 'live' ? p.station.name : `Jamendo ${p.genre.name}`;
        const title = a.paused ? 'Paused' : (S.nowTitle || p.genre.name);
        const tile = p.kind === 'live' ? tileHtml(p.station, p.genre)
            : `<div class="tnr-tile" style="background-color:${esc(p.genre.color)};${p.track ? bgImage(p.track.image) : ''}"></div>`;
        m.innerHTML = `${tile}<div class="tnr-mini-text"><div class="tnr-mini-name">${esc(name)}</div><div class="tnr-mini-title">${esc(title)}</div></div>
            <button class="tnr-btn tnr-mplay" aria-label="${a.paused ? 'Play' : 'Pause'}"><span class="material-icons">${a.paused ? 'play_arrow' : 'pause'}</span></button>
            <button class="tnr-btn tnr-mstop" aria-label="Stop"><span class="material-icons">close</span></button>`;
        m.classList.add('show');
        m.querySelectorAll('.tnr-tile, .tnr-mini-text').forEach((el) => el.addEventListener('click', () => { location.hash = ROUTE; }));
        $('.tnr-mplay', m).addEventListener('click', togglePlay);
        $('.tnr-mstop', m).addEventListener('click', stop);
    }

    // DJ Mode (music.js) has no bar of its own either, so it borrows the radio's.
    function drawDjMini(m, dj) {
        m.innerHTML = `<div class="tnr-tile" style="${dj.art ? bgImage(dj.art) : 'background-color:#455A64'}"></div>
            <div class="tnr-mini-text"><div class="tnr-mini-name">${esc(dj.name)}</div><div class="tnr-mini-title">${esc(dj.artist)}</div></div>
            <button class="tnr-btn tnr-mplay" aria-label="${dj.paused ? 'Play' : 'Pause'}"><span class="material-icons">${dj.paused ? 'play_arrow' : 'pause'}</span></button>
            <button class="tnr-btn tnr-mstop" aria-label="Stop"><span class="material-icons">close</span></button>`;
        m.classList.add('show');
        m.querySelectorAll('.tnr-tile, .tnr-mini-text').forEach((el) => el.addEventListener('click', () => {
            history.pushState({ page: 'tuner-music' }, 'Music', MUSIC_ROUTE + '/dj');
            route();
        }));
        $('.tnr-mplay', m).addEventListener('click', dj.toggle);
        $('.tnr-mstop', m).addEventListener('click', dj.stop);
    }

    // =====================================================================
    // TV surf mode
    // =====================================================================
    //
    // Plays the free channels straight from their source HLS in the browser (hls.js,
    // or the browser's own HLS on Safari/iOS) instead of through Jellyfin's Live TV,
    // which took 46 s to open a channel. Channels whose CDN refuses cross-origin
    // requests fall back to the plugin's signed relay. Now/next comes from Dispatcharr's
    // guide via the plugin. Antenna channels (HDHomeRun) are broadcast MPEG-2, which no
    // browser plays, so the plugin converts the one being watched to HLS on the server
    // (see AntennaService); they take a few seconds longer to tune.

    const TV_ROUTE = '#/tuner/tv';
    const TV_PAGE_ID = 'tnr-tv-page';
    const TUNE_DELAY_MS = 450;     // surfing past channels only loads the one you stop on
    const BANNER_MS = 5000;
    const GROUP_COLORS = { 'Antenna': '#BA7517', 'News & Business': '#378ADD', 'Sports': '#639922', 'Movies': '#D85A30', 'Shows': '#7F77DD', 'Docs & Lifestyle': '#1D9E75' };
    const GROUP_ORDER = ['Antenna', 'News & Business', 'Sports', 'Movies', 'Shows', 'Docs & Lifestyle'];

    const T = {
        loaded: false, enabled: true, ticket: '', channels: [], guide: {},
        idx: 0, playingIdx: -1, lastIdx: -1, hls: null, usingRelay: false,
        digits: '', digitTimer: null, tuneTimer: null, bannerTimer: null, guideTimer: null,
        hlsLoading: null, antenna: null, live: null, liveTimer: null,
        opening: false,         // Surf just opened: the channel card is up until the picture plays
    };

    const LIBRARY_COLOR = '#C94F7C';   // channels made from playlists; their group is the server's name
    const groupColor = (g) => GROUP_COLORS[g] || (T.channels.some((c) => c.kind === 'library' && c.group === g) ? LIBRARY_COLOR : '#888780');
    const tvLogo = (ch) => (ch && ch.hasLogo ? ApiClient.getUrl(ch.logo) + '?t=' + encodeURIComponent(T.ticket) : '');
    // Numbers come as strings ("4.1", "101"); older saved state may hold plain numbers.
    const sameNum = (a, b) => String(a) === String(b);
    const fmtTime = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

    function loadHlsJs() {
        if (window.Hls) return Promise.resolve(window.Hls);
        if (!T.hlsLoading) {
            T.hlsLoading = new Promise((resolve, reject) => {
                const el = document.createElement('script');
                el.src = ApiClient.getUrl('Tuner/hls.js') + '?v=1.7.3';
                el.onload = () => resolve(window.Hls);
                // Forget a failed load, so the next tune tries again instead of
                // failing for the rest of the session.
                el.onerror = (e) => { T.hlsLoading = null; reject(e); };
                document.head.appendChild(el);
            });
        }
        return T.hlsLoading;
    }

    async function loadTv() {
        const data = await api('Tuner/tv');
        T.enabled = !!data.enabled;
        if (!T.enabled) { T.loaded = true; return; }
        T.ticket = data.ticket;
        T.channels = data.channels || [];
        const last = load('tvlast', null);
        const i = T.channels.findIndex((c) => sameNum(c.number, last));
        T.idx = i >= 0 ? i : 0;
        T.loaded = true;
        refreshGuide();
    }

    // Which antenna channels are playing for anyone right now. Once both tuners are
    // taken, those two can still be joined (they share a tuner) and every other antenna
    // channel can't, so surfing skips those and the guide says why. Checked every 15 s
    // while Surf is open; the server only says channel numbers, never who.
    async function refreshLive() {
        clearTimeout(T.liveTimer);
        try {
            const r = await fetch(ApiClient.getUrl('Tuner/tv/antenna/live') + '?t=' + encodeURIComponent(T.ticket));
            if (r.ok) { T.live = await r.json(); renderTvInfo(); }
        } catch (e) { /* keep last */ }
        if (S.active === 'tv') T.liveTimer = setTimeout(refreshLive, 15000);
    }

    // An antenna channel this viewer can't start: both tuners busy with other channels.
    // Holding one ourselves means changing channel frees it, so nothing is blocked then.
    function blocked(ch) {
        const L = T.live;
        if (!ch || ch.kind !== 'antenna' || !L || T.antenna) return false;
        return L.live.length >= L.tuners && !L.live.some((n) => sameNum(n, ch.number));
    }

    function busyMessage() {
        const names = ((T.live && T.live.live) || []).map((n) => {
            const c = T.channels.find((x) => sameNum(x.number, n));
            return c ? `${c.number} ${c.name}` : n;
        });
        return names.length ? `Both antenna tuners are in use. On now: ${names.join(', ')}` : 'Both antenna tuners are in use';
    }

    async function refreshGuide() {
        clearTimeout(T.guideTimer);
        try { T.guide = await api('Tuner/tv/guide'); renderTvInfo(); } catch (e) { /* keep last */ }
        // Programs change on the half hour; five minutes keeps the bar honest without chatter.
        // Our own channels change at odd times and we know exactly when: look again right after.
        const ends = T.channels.filter((c) => c.kind === 'library').map((c) => T.guide[String(c.number)])
            .filter((g) => g && g.now).map((g) => new Date(g.now.end) - Date.now() + 1000);
        if (S.active === 'tv') T.guideTimer = setTimeout(refreshGuide, Math.max(5000, Math.min(5 * 60 * 1000, ...ends)));
    }

    function nowNext(ch) {
        const g = ch && T.guide[String(ch.number)];
        const now = g && g.now && g.now.title !== ch.name ? g.now : null;
        const next = g && g.next && g.next.title !== ch.name ? g.next : null;
        return { now, next };
    }

    // ---------- tuning ----------

    // Channel up/down move the selection and banner immediately, then tune once the
    // viewer pauses, so flicking through ten channels doesn't open ten streams.
    function surf(d) {
        const n = T.channels.length;
        if (!n) return;
        let i = (T.idx + d + n) % n;
        for (let k = 0; k < n && blocked(T.channels[i]); k++) i = (i + d + n) % n;
        tvSelect(i);
    }

    function tvSelect(i, immediate) {
        if (i < 0 || i >= T.channels.length) return;
        if (T.opening) endOpening(false);   // a flip during the card: cut to normal surfing
        if (T.playingIdx >= 0 && i !== T.idx) T.lastIdx = T.playingIdx;
        T.idx = i;
        showBanner();
        renderTvInfo();
        clearTimeout(T.tuneTimer);
        T.tuneTimer = setTimeout(() => tvTune(T.idx), immediate ? 0 : TUNE_DELAY_MS);
    }

    function lastChannel() { if (T.lastIdx >= 0) tvSelect(T.lastIdx, true); }

    function teardownVideo() {
        releaseAntenna();
        if (T.hls) { try { T.hls.destroy(); } catch (e) { /* already gone */ } T.hls = null; }
        const v = $('.tnr-video');
        if (v) { v.pause(); v.removeAttribute('src'); v.load(); }
    }

    // An antenna channel holds one of the HDHomeRun's two tuners until the server hears
    // nobody is watching. Say so right away when tuning away instead of waiting for the
    // server's idle timeout, or surfing through three antenna channels would lock out
    // the third. keepalive lets the request finish even when the page is closing.
    function releaseAntenna() {
        if (!T.antenna) return;
        const n = T.antenna; T.antenna = null;
        try {
            fetch(ApiClient.getUrl(`Tuner/tv/antenna/${n}/release`) + '?t=' + encodeURIComponent(T.ticket), { method: 'POST', keepalive: true }).catch(() => {});
        } catch (e) { /* best effort; the server times it out anyway */ }
    }

    // Closing the tab or the app skips teardown; free the tuner then too.
    window.addEventListener('pagehide', releaseAntenna);

    // Channels whose CDN refused a direct cross-origin load. Remembered per browser so
    // the next visit goes straight to the relay instead of failing first (~0.5 s saved).
    const relayed = () => new Set(load('tvrelay', []));

    async function tvTune(i, viaRelay) {
        const ch = T.channels[i]; const v = $('.tnr-video');
        if (!ch || !v) return;
        const antenna = ch.kind === 'antenna', library = ch.kind === 'library';
        const ours = antenna || library;   // made by the plugin: our address, no relay to fall back on
        if (!ours && !viaRelay && relayed().has(String(ch.number))) viaRelay = true;
        // One thing playing at a time: TV takes over from radio.
        if (S.playing) stop();
        teardownVideo();
        T.playingIdx = i; T.usingRelay = !!viaRelay;
        if (antenna) T.antenna = ch.number;
        store('tvlast', ch.number);
        setStatus('Tuning…');
        staticBlip();
        const src = ours ? ApiClient.getUrl(ch.url) + '?t=' + encodeURIComponent(T.ticket)
            : viaRelay ? ApiClient.getUrl(ch.relay) + '&t=' + encodeURIComponent(T.ticket) : ch.url;
        const nativeHls = v.canPlayType('application/vnd.apple.mpegurl');
        let Hls = null;
        try { Hls = await loadHlsJs(); } catch (e) { /* fall back to native below */ }
        if (T.playingIdx !== i) return;   // viewer moved on while hls.js loaded

        if (Hls && Hls.isSupported()) {
            const hls = new Hls({
                // Start near the top quality instead of ramping up from 240p for 20 s.
                abrEwmaDefaultEstimate: 6e6,
                capLevelToPlayerSize: true,
                backBufferLength: 30,
                // Antenna: the first request waits while the server tunes and encodes
                // the first segment (3-6 s), longer than hls.js's default patience.
                manifestLoadingTimeOut: ours ? 20000 : 10000,
                liveSyncDurationCount: antenna ? 2 : 3,
            });
            T.hls = hls;
            hls.on(Hls.Events.MANIFEST_PARSED, () => { v.play().catch(() => setStatus('Press play')); });
            hls.on(Hls.Events.ERROR, (_, data) => {
                if (!data.fatal || T.hls !== hls) return;
                if (antenna) {
                    const code = data.response && data.response.code;
                    if (code === 429) { T.antenna = null; setStatus('Both antenna tuners are in use'); refreshLive().then(() => { if (T.hls === hls) setStatus(busyMessage()); }); } else setStatus(`${ch.name} isn't coming in right now`);
                } else if (library && data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                    // Stopped on the server (a laptop that slept, a restart): start it again,
                    // but only if it had been playing, or a dead channel would loop forever.
                    if (v.currentTime > 0) tvTune(i); else setStatus(`${ch.name} isn't available right now`);
                } else if (data.type === Hls.ErrorTypes.NETWORK_ERROR && !viaRelay) {
                    // Usually the CDN refusing a cross-origin request: go through the relay.
                    const r = relayed(); r.add(String(ch.number)); store('tvrelay', [...r]);
                    tvTune(i, true);
                } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
                    hls.recoverMediaError();
                } else {
                    setStatus(`${ch.name} isn't available right now`);
                }
            });
            hls.loadSource(src);
            hls.attachMedia(v);
        } else if (nativeHls) {
            v.src = src;
            v.onerror = () => { if (!ours && !viaRelay && T.playingIdx === i) tvTune(i, true); else setStatus(`${ch.name} isn't available right now`); };
            v.play().catch(() => setStatus('Press play'));
        } else {
            setStatus("This browser can't play live TV");
        }
    }

    function setStatus(msg) {
        const el = $('.tnr-tv-status');
        if (!el) return;
        // The channel card already says it's coming; anything else (an error) replaces it.
        if (T.opening && msg === 'Tuning…') msg = '';
        else if (T.opening && msg) endOpening(false);
        el.textContent = msg || '';
        el.classList.toggle('show', !!msg);
    }

    // ---------- digits ----------

    // Digits and "." (antenna subchannels like 9.5). "12" lands on 12.1, like a real set.
    function typeDigit(d) {
        if (d === '.' && T.digits.includes('.')) return;
        T.digits = (T.digits + d).slice(0, 5);
        const el = $('.tnr-tv-digits');
        if (el) el.textContent = T.digits.includes('.') ? T.digits : T.digits.padEnd(3, '_');
        clearTimeout(T.digitTimer);
        const fire = () => {
            const typed = T.digits; T.digits = '';
            if (el) el.textContent = '';
            const want = parseFloat(typed);
            if (Number.isNaN(want)) return;
            // Exact number, else the next channel up.
            let i = T.channels.findIndex((c) => sameNum(c.number, typed));
            if (i < 0) i = T.channels.findIndex((c) => parseFloat(c.number) >= want);
            if (i < 0) i = T.channels.length - 1;
            tvSelect(i, true);
        };
        const done = T.digits.includes('.') ? /\.\d{2}$/.test(T.digits) : T.digits.length >= 3;
        if (done) fire(); else T.digitTimer = setTimeout(fire, 2000);
    }

    // ---------- rendering ----------

    // ---------- opening Surf: the channel card ----------
    // WHY (Fretzflix, 2026-11-15): opening Surf showed a finished page with a black screen
    // saying "Tuning…" for about a second, which felt off next to the pages that now fade
    // in. Opening shows the channel's card instead (number, name, what's on) and crossfades
    // into the picture once it plays. Only on opening: flips stay quick and raw (static,
    // "Tuning…", banner), which suits surfing; a flip while the card is up cuts it at once.
    function startOpening() {
        const card = $('.tnr-tune-card'), screen = $('.tnr-screen'), ch = T.channels[T.idx];
        if (!card || !screen || !ch) return;
        const color = groupColor(ch.group), { now } = nowNext(ch);
        card.innerHTML = `<div class="tnr-tc-top"><span class="tnr-tc-num" style="color:${esc(color)}">${esc(ch.number)}</span>${ch.hasLogo ? `<img class="tnr-tc-logo" src="${esc(tvLogo(ch))}" alt="">` : ''}</div>
            <div class="tnr-tc-name">${esc(ch.name)}</div><div class="tnr-tc-group">${esc(ch.group || '')}</div>
            <div class="tnr-tc-now">${esc(now ? now.title : 'Live')}</div>
            <div class="tnr-tc-dots" aria-hidden="true"><span></span><span></span><span></span></div>`;
        card.style.setProperty('--tnr-ch', color);
        T.opening = true;
        screen.classList.add('tnr-opening');
    }
    function endOpening(fade) {
        T.opening = false;
        const screen = $('.tnr-screen'), card = $('.tnr-tune-card');
        if (!screen) return;
        if (!fade && card) { card.style.transition = 'none'; screen.classList.remove('tnr-opening'); void card.offsetWidth; card.style.transition = ''; }
        else screen.classList.remove('tnr-opening');
    }

    function showBanner() {
        const b = $('.tnr-banner'); if (!b) return;
        b.classList.add('show');
        clearTimeout(T.bannerTimer);
        T.bannerTimer = setTimeout(() => { if (!$('.tnr-video') || !$('.tnr-video').paused) b.classList.remove('show'); }, BANNER_MS);
    }

    function renderTvPage() {
        const page = document.getElementById(TV_PAGE_ID);
        if (!page || !T.loaded) return;
        const root = $('.tnr-wrap', page);
        if (!T.enabled) {
            root.innerHTML = '<div class="tnr-empty">Live TV isn\u2019t set up on this server yet.</div>';
            troubleHtml('Live TV isn\u2019t set up on this server yet.', 'It needs Dispatcharr: add its URL and API key in Dashboard -> Plugins -> Jellyfin-Tuned.')
                .then((h) => { if (!T.enabled && root.isConnected) root.innerHTML = h; });
            return;
        }
        root.innerHTML = `
            <div class="tnr-head"><h1>Surf TV</h1>
                <button class="tnr-btn tnr-static" title="Tuning sound">${load('static', true) ? 'Static on' : 'Static off'}</button></div>
            <div class="tnr-tv-main">
                <div class="tnr-screen" tabindex="-1">
                    <video class="tnr-video" playsinline></video>
                    <div class="tnr-tv-status"></div>
                    <div class="tnr-tune-card" aria-hidden="true"></div>
                    <button class="tnr-resume" aria-label="Resume" title="Resume (space)"><span class="material-icons">play_arrow</span></button>
                    <div class="tnr-tv-digits"></div>
                    <div class="tnr-banner show">
                        <div class="tnr-banner-num"></div>
                        <div class="tnr-banner-logo"></div>
                        <div class="tnr-banner-text">
                            <p class="tnr-banner-name"></p>
                            <p class="tnr-banner-now"></p>
                            <div class="tnr-bar"><div class="tnr-bar-fill"></div></div>
                            <p class="tnr-banner-next"></p>
                        </div>
                    </div>
                    <div class="tnr-screen-controls">
                        <button class="tnr-btn tnr-mute" aria-label="Mute"><span class="material-icons">volume_up</span></button>
                        <button class="tnr-btn tnr-full" aria-label="Full screen"><span class="material-icons">fullscreen</span></button>
                    </div>
                </div>
                <div class="tnr-side">
                    <div class="tnr-guide"></div>
                    <div class="tnr-side-btns">
                        <button class="tnr-btn tnr-down" aria-label="Channel down" title="Channel down"><span class="material-icons">keyboard_arrow_down</span></button>
                        <button class="tnr-btn tnr-up" aria-label="Channel up" title="Channel up"><span class="material-icons">keyboard_arrow_up</span></button>
                        <button class="tnr-btn tnr-last" title="Last channel (L)">Last</button>
                    </div>
                </div>
            </div>
            <div class="tnr-cats"></div>
            <div class="tnr-hint">Up/down changes channel, type a number to jump (12 for 12.1, or 9.5), L goes back, M mutes, F full screen.</div>`;

        const v = $('.tnr-video', root);
        v.volume = load('tvvol', 1); v.muted = load('tvmute', false);
        v.addEventListener('playing', () => { if (T.opening) endOpening(true); setStatus(''); showBanner(); });
        // 'waiting' can fire after 'playing' while the first segments settle; once the
        // picture is actually advancing, the "Tuning…" label has no business being up.
        let lastT = 0;
        v.addEventListener('timeupdate', () => { if (v.currentTime > lastT + 0.5) { lastT = v.currentTime; setStatus(''); } });
        v.addEventListener('emptied', () => { lastT = 0; });
        v.addEventListener('waiting', () => setStatus('Tuning…'));
        v.addEventListener('volumechange', () => { store('tvvol', v.volume); store('tvmute', v.muted); renderMuteIcon(); });
        // Paused (the space bar, or the browser pausing it in a background tab) showed a
        // still frame with no way back but knowing to click it. Show a big play button
        // instead; resuming jumps to the live point, since this is live TV.
        const resumeBtn = $('.tnr-resume', root);
        const syncPaused = () => resumeBtn.classList.toggle('show', v.paused && T.playingIdx >= 0 && !!v.currentSrc);
        v.addEventListener('pause', syncPaused); v.addEventListener('play', syncPaused); v.addEventListener('emptied', syncPaused);
        resumeBtn.addEventListener('click', (e) => { e.stopPropagation(); tvResume(); });
        const screen = $('.tnr-screen', root);
        screen.addEventListener('mousemove', showBanner);
        screen.addEventListener('click', (e) => { if (!e.target.closest('button')) { showBanner(); if (v.paused) tvResume(); } });
        // Phones: swipe up/down on the picture to change channel.
        let y0 = null;
        screen.addEventListener('touchstart', (e) => { y0 = e.touches[0].clientY; }, { passive: true });
        screen.addEventListener('touchend', (e) => {
            if (y0 == null) return; const dy = e.changedTouches[0].clientY - y0; y0 = null;
            if (Math.abs(dy) > 40) surf(dy < 0 ? 1 : -1);
        });
        $('.tnr-up', root).addEventListener('click', () => surf(1));
        $('.tnr-down', root).addEventListener('click', () => surf(-1));
        $('.tnr-last', root).addEventListener('click', lastChannel);
        $('.tnr-mute', root).addEventListener('click', () => { v.muted = !v.muted; });
        $('.tnr-full', root).addEventListener('click', toggleFullscreen);
        $('.tnr-static', root).addEventListener('click', (e) => { const val = !load('static', true); store('static', val); e.currentTarget.textContent = val ? 'Static on' : 'Static off'; });
        renderMuteIcon();
        renderTvInfo();
        T.opening = false;
        tvSelect(T.idx, true);
        startOpening();
    }

    // Back to live after a pause: hls.js knows the live point; native HLS (iPhone) uses
    // the end of the seekable range. If the stream went stale meanwhile, tune it again.
    function tvResume() {
        const v = $('.tnr-video'); if (!v || T.playingIdx < 0) return;
        try {
            if (T.hls && T.hls.liveSyncPosition != null) v.currentTime = T.hls.liveSyncPosition;
            else if (v.seekable && v.seekable.length) v.currentTime = v.seekable.end(v.seekable.length - 1) - 1;
        } catch (e) { /* seeking is a nicety; playing from where it stopped still works */ }
        v.play().catch(() => tvTune(T.playingIdx, T.usingRelay));
    }

    // Coming back to the browser tab after it paused the video: pick up live again by
    // itself, but only if it was playing when the tab was left (a pause by hand stays).
    let tvPlayingWhenHidden = false;
    document.addEventListener('visibilitychange', () => {
        const v = $('.tnr-video');
        if (S.active !== 'tv' || !v) return;
        if (document.hidden) tvPlayingWhenHidden = !v.paused;
        else if (tvPlayingWhenHidden && v.paused) tvResume();
    });

    function renderMuteIcon() {
        const v = $('.tnr-video'), b = $('.tnr-mute');
        if (v && b) b.innerHTML = `<span class="material-icons">${v.muted ? 'volume_off' : 'volume_up'}</span>`;
    }

    function toggleFullscreen() {
        const screen = $('.tnr-screen'); if (!screen) return;
        if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
        else if (screen.requestFullscreen) screen.requestFullscreen().catch(() => {});
        else { const v = $('.tnr-video'); if (v && v.webkitEnterFullscreen) v.webkitEnterFullscreen(); }   // iPhone
    }

    function renderTvInfo() {
        const ch = T.channels[T.idx]; if (!ch) return;
        const color = groupColor(ch.group), { now, next } = nowNext(ch);
        const set = (sel, text) => { const el = $(sel); if (el) el.textContent = text; };
        const num = $('.tnr-banner-num'); if (num) { num.textContent = ch.number; num.style.color = color; }
        const logo = $('.tnr-banner-logo');
        if (logo) logo.innerHTML = ch.hasLogo ? `<img src="${esc(tvLogo(ch))}" alt="">` : '';
        set('.tnr-banner-name', `${ch.name} · ${ch.group}`);
        set('.tnr-banner-now', now ? now.title : 'Live');
        // The opening card is drawn before the guide arrives; fill in what's on when it does.
        if (T.opening) set('.tnr-tc-now', now ? now.title : 'Live');
        const fill = $('.tnr-bar-fill');
        if (fill) {
            const pct = now ? Math.min(100, Math.max(0, ((Date.now() - new Date(now.start)) / (new Date(now.end) - new Date(now.start))) * 100)) : 0;
            fill.style.width = `${Math.round(pct)}%`; fill.style.background = color;
            fill.parentElement.style.visibility = now ? 'visible' : 'hidden';
        }
        set('.tnr-banner-next', next ? `Next at ${fmtTime(next.start)}: ${next.title}` : (now ? `Until ${fmtTime(now.end)}` : ''));   // no guide: leave it blank, not a notice
        const screen = $('.tnr-screen'); if (screen) screen.style.setProperty('--tnr-ch', color);

        // Side guide: three channels either side of the current one, higher numbers on top
        // so the list moves the way the arrow keys do (Up = channel up = the row above).
        const guide = $('.tnr-guide');
        if (guide) {
            const rows = [];
            for (let o = 3; o >= -3; o--) {
                const j = (T.idx + o + T.channels.length) % T.channels.length, c = T.channels[j], nn = nowNext(c);
                rows.push(`<div class="tnr-grow ${o === 0 ? 'on' : ''}" data-i="${j}">
                    <span class="tnr-gnum" style="color:${esc(groupColor(c.group))}">${c.number}</span>
                    <span class="tnr-gtext"><span class="tnr-gname">${esc(c.name)}</span><span class="tnr-gnow">${esc(blocked(c) ? 'In use: both antenna tuners are busy' : nn.now ? nn.now.title : 'Live')}</span></span>
                </div>`);
            }
            guide.innerHTML = rows.join('');
            guide.querySelectorAll('.tnr-grow').forEach((r) => r.addEventListener('click', () => tvSelect(+r.dataset.i, true)));
        }

        // Category chips: jump to the first channel of a block.
        const cats = $('.tnr-cats');
        if (cats) {
            const present = [...new Set(T.channels.filter((c) => c.kind === 'library').map((c) => c.group))].concat(GROUP_ORDER.filter((g) => T.channels.some((c) => c.group === g)))
                .concat([...new Set(T.channels.filter((c) => c.kind !== 'library').map((c) => c.group))].filter((g) => !GROUP_ORDER.includes(g)));
            cats.innerHTML = present.map((g) => `<button class="tnr-cat ${g === ch.group ? 'on' : ''}" data-g="${esc(g)}" ${g === ch.group ? `style="background:${esc(groupColor(g))}"` : ''}>${esc(g)}</button>`).join('');
            cats.querySelectorAll('.tnr-cat[data-g]').forEach((b) => b.addEventListener('click', () => {
                tvSelect(T.channels.findIndex((c) => c.group === b.dataset.g), true);
            }));
        }
    }

    // =====================================================================
    // Page lifecycle (mirrors how jellyfin-web swaps its own views)
    // =====================================================================

    const PAGES = {
        radio: { route: ROUTE, id: PAGE_ID, title: 'Radio', loading: 'Loading stations…' },
        tv: { route: TV_ROUTE, id: TV_PAGE_ID, title: TV_ON ? 'TV' : 'Surf TV', loading: 'Loading channels…' },
        music: { route: MUSIC_ROUTE, id: 'tnr-music-page', title: 'Music', loading: 'Loading your music…' },
        books: { route: BOOKS_ROUTE, id: 'tnr-books-page', title: 'Books', loading: 'Loading books…' },
        request: { route: REQUEST_ROUTE, id: 'tnr-request-page', title: 'Request', loading: 'Opening requests…' },
        apps: { route: APPS_ROUTE, id: 'tnr-apps-page', title: 'Get apps', loading: 'Loading apps…' },
    };

    function pageEl(kind) {
        const def = PAGES[kind];
        let page = document.getElementById(def.id);
        if (!page) {
            page = document.createElement('div');
            page.id = def.id;
            page.className = 'page type-interior mainAnimatedPage hide tnr-page';
            page.setAttribute('data-title', def.title);
            page.setAttribute('data-backbutton', 'true');
            page.innerHTML = `<div data-role="content"><div class="content-primary"><div class="tnr-wrap"><div class="tnr-empty">${def.loading}</div></div></div></div>`;
            (document.querySelector('.mainAnimatedPages') || document.body).appendChild(page);
        }
        return page;
    }

    function leave(kind) {
        const page = document.getElementById(PAGES[kind].id);
        if (page) {
            page.classList.add('hide');
            page.dispatchEvent(new CustomEvent('viewhide', { bubbles: true, detail: { type: 'custom' } }));
        }
        if (kind === 'music' && music()) music().leave();
        if (kind === 'books' && books()) books().leave();
        if (kind === 'tv') {
            // TV doesn't keep playing in the background the way radio does.
            clearTimeout(T.tuneTimer); clearTimeout(T.guideTimer); clearTimeout(T.liveTimer);
            teardownVideo(); T.playingIdx = -1;
            if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
        }
    }

    async function showPage(kind) {
        kind = kind || 'radio';
        if (S.active === kind) {
            // Music has views of its own (tabs, albums, artists); moving between them stays here.
            if (kind === 'music' && music()) music().show(pageEl('music'), location.hash);
            // Books too: search, a book's page and back are views of the one page.
            if (kind === 'books' && books()) books().show(pageEl('books'), location.hash);
            return;
        }
        if (S.active) leave(S.active);
        else {
            // Remember Jellyfin's own page so leaving ours puts it back.
            const own = document.querySelector('.mainAnimatedPage:not(.hide):not(.tnr-page)');
            if (own) {
                S.prevPage = own;
                own.classList.add('hide');
                own.dispatchEvent(new CustomEvent('viewhide', { bubbles: true, detail: { type: 'interior' } }));
            }
        }
        S.active = kind;
        S.pageVisible = kind === 'radio';
        startLocationWatcher();
        const page = pageEl(kind);
        page.classList.remove('hide');
        // Lets the stylesheet hide the previous library page's toolbar and move the top-bar
        // highlight to our link (Jellyfin's React bar doesn't know about our pages).
        document.body.classList.add('tnr-page-active');
        document.body.dataset.tnrPage = kind;
        document.documentElement.classList.toggle('tnr-req-open', kind === 'request');
        page.dispatchEvent(new CustomEvent('viewshow', { bubbles: true, detail: { type: 'custom', isRestored: false, options: {} } }));
        document.title = PAGES[kind].title;
        renderMini();
        // Move the section highlight now. WHY (Fretzflix, 2026-11-15): TV stayed lit going from
        // Guide or Classics to Request. The body observer only sees elements added or removed,
        // and a kept page (Request's frame, Surf) is only un-hidden, so nothing re-checked it.
        injectSections();
        try {
            if (kind === 'radio') { if (!S.loaded) await loadCatalog(); renderPage(); }
            else if (kind === 'music') await music().show(page, location.hash);
            else if (kind === 'request') renderRequestPage(page);
            else if (kind === 'books') await books().show(page, location.hash);
            else if (kind === 'apps') await renderAppsPage(page);
            else { if (!T.loaded) await loadTv(); else refreshGuide(); renderTvPage(); if (T.enabled) refreshLive(); }
        } catch (e) {
            const what = { radio: 'the station list', tv: 'the channel list', music: 'your music library', books: 'the book catalog', request: 'the request site', apps: 'the list of apps' }[kind];
            // Radio inside Music keeps the Music tabs, so the way back is still there.
            const tabs = kind === 'radio' && music() ? music().tabsHtml('radio') : '';
            const msg = await troubleHtml(`Couldn\u2019t load ${what} right now. Try again in a few minutes, and if it keeps happening, let the server owner know.`,
                'Check the Jellyfin-Tuned plugin settings (Dashboard -> Plugins -> Jellyfin-Tuned).');
            $('.tnr-wrap', page).innerHTML = `${tabs}${msg}`;
            if (tabs) music().bind($('.tnr-wrap', page));
        }
    }

    function hidePage() {
        if (!S.active) return;
        leave(S.active);
        if (S.prevPage && !document.querySelector('.mainAnimatedPage:not(.hide):not(.tnr-page)')) {
            S.prevPage.classList.remove('hide');
            S.prevPage.dispatchEvent(new CustomEvent('viewshow', { bubbles: true, detail: { type: 'interior', isRestored: true } }));
        }
        document.body.classList.remove('tnr-page-active');
        delete document.body.dataset.tnrPage;
        document.documentElement.classList.remove('tnr-req-open');
        S.active = null; S.pageVisible = false; S.prevPage = null;
        stopLocationWatcher();
        renderMini();
        // Back from Surf to Guide or Classics: Jellyfin shows its kept page again without
        // redrawing anything, so the body observer never fires; put the TV tabs back now.
        injectSections();
    }

    // jellyfin-web navigates with pushState, which fires no event, so poll the URL
    // while one of our pages is up to notice when the user goes somewhere else.
    function startLocationWatcher() {
        if (S.locTimer) return;
        S.locSig = location.pathname + location.hash;
        S.locTimer = setInterval(() => {
            const sig = location.pathname + location.hash;
            if (sig !== S.locSig) { S.locSig = sig; route(); }
        }, 150);
    }
    function stopLocationWatcher() { clearInterval(S.locTimer); S.locTimer = null; }

    function route() {
        if (catchMusicRoute()) return;
        if (location.hash.startsWith(ROUTE)) showPage('radio');
        else if (MUSIC_ON && music() && location.hash.startsWith(MUSIC_ROUTE)) showPage('music');
        else if (location.hash.startsWith(TV_ROUTE)) showPage('tv');
        else if (BOOKS_ON && books() && location.hash.startsWith(BOOKS_ROUTE)) showPage('books');
        else if (REQUEST_EMBED && location.hash.startsWith(REQUEST_ROUTE)) showPage('request');
        else if (GET_APPS_ON && location.hash.startsWith(APPS_ROUTE)) showPage('apps');
        else if (S.active) hidePage();
    }

    // Where an entry's link points: one of our pages, or (Request) the request site.
    const entryHref = (kind) => (kind === 'request' && !REQUEST_EMBED ? REQUEST_URL : PAGES[kind].route);

    function go(kind) {
        return (e) => {
            if (e) e.preventDefault();
            if (kind === 'request' && !REQUEST_EMBED) { openRequests(); return; }
            const r = PAGES[kind].route;
            if (location.hash !== r) history.pushState({ page: 'tuner-' + kind }, PAGES[kind].title, r);
            showPage(kind);
        };
    }

    // The request site is another website, so it opens beside Jellyfin rather than in place
    // of it (whatever is playing keeps playing). The desktop app's engine has no new-window
    // support, so window.open does nothing there; its NativeShell.openUrl hands the address
    // to the system browser instead.
    // The embedded request site. The frame is made once and kept, so going back to Request
    // finds Seerr where you left it (and doesn't load it again).
    function renderRequestPage(page) {
        const wrap = $('.tnr-wrap', page);
        // Sent here from an empty search (requestSearch): open Seerr on that search instead
        // of wherever the frame was.
        const start = S.reqNext; S.reqNext = null;
        if (!$('.tnr-req', wrap)) {
            wrap.innerHTML = `<div class="tnr-req-bar"><a href="${esc(REQUEST_URL)}" target="_blank" rel="noopener">Open in a new tab<span class="material-icons" aria-hidden="true">open_in_new</span></a></div>
            <iframe class="tnr-req" src="${esc(start || REQUEST_URL)}" title="Request movies and shows" allow="fullscreen" referrerpolicy="no-referrer"></iframe>`;
            window.addEventListener('resize', fitRequest);
        } else if (start) {
            $('.tnr-req', wrap).src = start;
        }
        window.scrollTo(0, 0);
        fitRequest();
    }

    // =====================================================================
    // Empty search -> Request
    // =====================================================================
    //
    // WHY (Fretzflix review 2026-11-06): searching for something the server doesn't have
    // ended at "Sorry! No results found" with nothing to do next, which is exactly when a
    // friend wants to ask for it. So under that message: "Can't find it? Request it",
    // opening the request site's own search for the same words (Seerr: /search?query=).
    // Only on Jellyfin's search page, and only with a Request site address set.
    function searchTerm() {
        const input = document.querySelector('#searchTextInput');
        if (input && input.value.trim()) return input.value.trim();
        const q = location.hash.split('?')[1] || '';
        return (new URLSearchParams(q).get('query') || '').trim();
    }
    function requestSearch(term) {
        const url = REQUEST_URL.replace(/\/+$/, '') + '/search?query=' + encodeURIComponent(term);
        if (!REQUEST_EMBED) { openRequests(url); return; }
        S.reqNext = url;
        go('request')();
    }
    function injectSearchRequest() {
        if (!REQUEST_URL || !location.hash.startsWith('#/search')) return;
        const msg = document.querySelector('.mainAnimatedPage:not(.hide) .noItemsMessage');
        const old = document.querySelector('.tnr-search-req');
        const term = msg ? searchTerm() : '';
        if (!term) { if (old) old.remove(); return; }
        if (old && old.dataset.q === term && old.previousElementSibling === msg) return;
        if (old) old.remove();
        const box = document.createElement('div');
        box.className = 'tnr-search-req';
        box.dataset.q = term;
        box.innerHTML = '<a href="#">Can’t find it? Request it</a>';
        box.firstChild.addEventListener('click', (e) => { e.preventDefault(); requestSearch(term); });
        msg.after(box);
    }

    // The request site scrolls itself, so the frame fills exactly the window below where it
    // starts and Jellyfin's page doesn't scroll at all while it's open (html.tnr-req-open).
    // Before (2026-11-05), a fixed calc() height plus Jellyfin's ~250 px of page padding
    // made the page scroll a little too, and the wheel moved both (it felt awkward).
    function fitRequest() {
        const f = $('.tnr-req');
        if (!f || !f.offsetParent) return;
        f.style.height = Math.max(240, window.innerHeight - f.getBoundingClientRect().top - 12) + 'px';
    }

    function openRequests(url) {
        const to = url || REQUEST_URL;
        if (window.NativeShell && typeof window.NativeShell.openUrl === 'function') window.NativeShell.openUrl(to, '_blank');
        else window.open(to, '_blank', 'noopener');
    }

    // =====================================================================
    // Get apps (settings menu -> Get apps)
    // =====================================================================
    //
    // WHY (Fretzflix, 2026-11-09): friends kept asking which app to use where, and the
    // desktop answer had just changed (Jellyfin Media Player 1.12.0 -> Jellyfin Desktop).
    // One page per server: the admin lists the apps in the plugin settings, and each person
    // sees the ones for the device they're on first, the rest under "Other devices" (the
    // guess is sometimes wrong: an iPad says it's a Mac, Samsung DeX looks like Linux).

    const DEVICE_HERE = {
        android: 'your Android phone', iphone: 'your iPhone or iPad', windows: 'this Windows PC',
        mac: 'this Mac', linux: 'this Linux PC', tv: 'this TV',
    };
    const DEVICE_GROUP = {
        android: 'Android phones and tablets', iphone: 'iPhone and iPad', windows: 'Windows',
        mac: 'Mac', linux: 'Linux', tv: 'TVs', watch: 'Wear OS watches',
    };
    // Button labels when one app has a different download per device.
    const DEVICE_SHORT = { android: 'Android', iphone: 'iPhone', windows: 'Windows', mac: 'Mac', linux: 'Linux', tv: 'TV', watch: 'Watch' };
    // A watch never opens this page: its apps go on from the phone, so an Android phone
    // sees them with its own (Fretzpod Watch installs from Fretzpod's Android app).
    const forHere = (app, here) => app.devices.indexOf(here) >= 0 || (here === 'android' && app.devices.indexOf('watch') >= 0);

    // "Step by step" under an app (the admin's Steps, one per line), closed until asked for.
    function stepsBlock(steps) {
        if (!steps || !steps.length) return '';
        return `<details class="tnr-app-steps"><summary>Step by step</summary><ol>${steps.map((x) => `<li>${esc(x)}</li>`).join('')}</ol></details>`;
    }
    const andList = (xs) => (xs.length < 2 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1]);

    function thisDevice() {
        const ua = navigator.userAgent || '';
        if (/SmartTV|SMART-TV|Tizen|Web0S|WebOS|BRAVIA|CrKey|GoogleTV|Android TV|\bAFT[A-Z]/i.test(ua)) return 'tv';
        if (/Android/i.test(ua)) return 'android';
        // iPadOS asks for desktop sites and says "Macintosh"; only it has a touch screen.
        if (/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iphone';
        if (/Windows/i.test(ua)) return 'windows';
        if (/Macintosh|Mac OS X/i.test(ua)) return 'mac';
        if (/CrOS/.test(ua)) return '';
        if (/Linux|X11/i.test(ua)) return 'linux';
        return '';
    }

    // Jellyfin's own apps say who they are through NativeShell (the desktop and phone apps
    // show these same web pages), so the page can say "You're using this", or for the old
    // desktop app, that this one replaces it.
    function hostAppName() {
        try {
            const h = window.NativeShell && window.NativeShell.AppHost;
            const n = h && (typeof h.appName === 'function' ? h.appName() : h.appName);
            return String(n || '');
        } catch (e) { return ''; }
    }
    const KNOWN_APPS = [
        { url: /github\.com\/jellyfin\/jellyfin-desktop/i, using: /jellyfin desktop/i, replaces: /media player/i },
        { url: /org\.jellyfin\.mobile/i, using: /android/i },
        { url: /apps\.apple\.com\/.*id1480192618/i, using: /ios|iphone|ipad/i },
    ];
    function hostBadge(app) {
        const host = hostAppName();
        if (!host) return '';
        const k = KNOWN_APPS.find((x) => x.url.test(app.url));
        if (!k) return '';
        if (k.using.test(host)) return 'You’re using this';
        if (k.replaces && k.replaces.test(host)) return 'Replaces the app you’re using';
        return '';
    }

    // Where an app's button goes on one device (a GitHub project has a file per device).
    function target(app, device) {
        const file = app.links && app.links[device];
        return { url: file ? file.url : app.url, file };
    }
    function actionFor(url, file) {
        if (/play\.google\.com/i.test(url)) return 'Get it on Google Play';
        if (/apps\.apple\.com/i.test(url)) return 'Get it on the App Store';
        if (/amazon\.[a-z.]+\//i.test(url)) return 'Get it from Amazon';
        if ((file && file.file) || /\.apk(\?|#|$)/i.test(url)) return 'Download';
        if (/\/releases(\/|$)/i.test(url)) return 'See downloads';
        return 'Open';
    }
    const versionLine = (file) => `Version ${esc(file.version.replace(/^v(?=\d)/i, ''))}${file.test ? ', a test version' : ''}`;

    // One app as a card, for the device this page is on.
    // same: an app above with the same download (Fretzpod Watch goes on through the Fretzpod
    // app), so the button names that app rather than repeat its Download.
    function appEntry(app, device, big, same) {
        const { url, file } = target(app, device);
        const action = same ? 'Get ' + same.name : actionFor(url, file);
        const lines = [];
        if (app.note) lines.push(esc(app.note));
        // Tags are usually "v2.1.0"; "Version v2.1.0" reads oddly.
        if (file && file.version) lines.push(versionLine(file));
        if (big && file && file.file && /\.zip$/i.test(file.file)) lines.push('It downloads as a zip: open it, then run the file inside.');
        if (big && app.webApp && device === 'android') lines.push('Open it in Chrome, then tap the three dots -> Add to Home screen -> Install.');
        if (big && app.webApp && device === 'iphone') lines.push('Open it in Safari, then tap Share -> Add to Home Screen -> Add.');
        const badge = big ? hostBadge(app) : '';
        return `<div class="${big ? 'tnr-app' : 'tnr-app-row'}">
            <div class="tnr-app-text"><div class="tnr-app-name">${esc(app.name)}${badge ? ` <span class="tnr-app-badge">${esc(badge)}</span>` : ''}</div>
            ${lines.map((l) => `<div class="tnr-app-line">${l}</div>`).join('')}</div>
            <a class="tnr-app-go${big ? ' raised button-submit emby-button' : ''}" href="${esc(url)}" target="_blank" rel="noopener">${esc(action)}</a>
            ${big ? stepsBlock(app.steps) : ''}
        </div>`;
    }

    // One app as a row under Other devices: which devices it's for, and one button, or one
    // per device when their downloads differ (Jellyfin Desktop's Windows and Linux files,
    // Jellify's two store pages). parts: the app's entries ({app, devices}) with this name.
    function otherRow(name, parts) {
        const byUrl = new Map();
        const devices = [];
        parts.forEach(({ app, devices: ds }) => ds.forEach((d) => {
            const t = target(app, d);
            if (!byUrl.has(t.url)) byUrl.set(t.url, { url: t.url, file: t.file, devices: [] });
            byUrl.get(t.url).devices.push(d);
            if (devices.indexOf(d) < 0) devices.push(d);
        }));
        const targets = [...byUrl.values()];
        const lines = [...new Set(parts.map((p) => p.app.note).filter(Boolean))].map(esc);
        // One device: its full name ("iPhone and iPad"); several: the short ones, so the
        // line doesn't read "Android phones and tablets and iPhone and iPad".
        lines.push('For ' + esc(devices.length === 1 ? DEVICE_GROUP[devices[0]] : andList(devices.map((d) => DEVICE_SHORT[d]))));
        const versions = [...new Set(targets.filter((t) => t.file && t.file.version).map((t) => versionLine(t.file)))];
        if (versions.length === 1) lines.push(versions[0]);
        const buttons = targets.map((t) => {
            const label = targets.length === 1 ? actionFor(t.url, t.file) : andList(t.devices.map((d) => DEVICE_SHORT[d]));
            return `<a class="tnr-app-go" href="${esc(t.url)}" target="_blank" rel="noopener">${esc(label)}</a>`;
        });
        return `<div class="tnr-app-row">
            <div class="tnr-app-text"><div class="tnr-app-name">${esc(name)}</div>
            ${lines.map((l) => `<div class="tnr-app-line">${l}</div>`).join('')}</div>
            <div class="tnr-app-gos">${buttons.join('')}</div>
            ${stepsBlock((parts.find((p) => p.app.steps && p.app.steps.length) || { app: {} }).app.steps)}
        </div>`;
    }

    async function renderAppsPage(page) {
        const wrap = $('.tnr-wrap', page);
        const data = await api('Tuner/apps');
        if (!data || !data.enabled) {
            wrap.innerHTML = '<div class="tnr-empty">Get apps is turned off on this server.</div>';
            return;
        }
        const here = thisDevice();
        const apps = data.apps || [];
        const mine = here ? apps.filter((a) => forHere(a, here)) : [];
        // Other devices: each app once, in the admin's order (2026-11-10: grouping by device
        // listed an Android + iPhone app like Fretzpod twice). Entries with the same name
        // (Jellify's Android and iPhone store pages are two entries) share one row. An app
        // already shown above is left out unless another device gets a different download.
        const others = [];
        apps.forEach((a) => {
            const devices = a.devices.filter((d) => d !== here && DEVICE_GROUP[d]);
            if (!devices.length || (mine.indexOf(a) >= 0 && devices.every((d) => target(a, d).url === target(a, here).url))) return;
            const row = others.find((o) => o.name.toLowerCase() === a.name.toLowerCase());
            if (row) row.parts.push({ app: a, devices });
            else others.push({ name: a.name, parts: [{ app: a, devices }] });
        });
        let html = '<div class="tnr-apps">';
        if (mine.length) {
            html += `<h2 class="tnr-apps-head">For ${esc(DEVICE_HERE[here])}</h2>` + mine.map((a, i) => appEntry(a, here, true,
                mine.slice(0, i).find((b) => target(b, here).url === target(a, here).url))).join('');
        } else {
            html += `<div class="tnr-empty">${here ? `Nothing here for ${esc(DEVICE_HERE[here])} yet.` : 'Pick your device below.'}</div>`;
        }
        if (others.length) {
            // Open from the start when there was nothing for this device to show.
            html += `<details class="tnr-apps-more"${mine.length ? '' : ' open'}><summary>Other devices</summary>`
                + others.map((o) => otherRow(o.name, o.parts)).join('')
                + '</details>';
        }
        html += '</div>';
        wrap.innerHTML = html;
        // The desktop app (old and new) can't open new windows, and the phone app opens them
        // inside itself: NativeShell.openUrl hands the address to the system browser, where
        // downloads and stores work. Plain browsers follow the link as usual.
        wrap.querySelectorAll('a.tnr-app-go').forEach((a) => a.addEventListener('click', (e) => {
            if (window.NativeShell && typeof window.NativeShell.openUrl === 'function') {
                e.preventDefault();
                window.NativeShell.openUrl(a.href, '_blank');
            }
        }));
    }

    // The row in Jellyfin's settings menu: a copy of its own Profile row (same look, spacing
    // and focus), put at the end of the first list, after Subtitles and the app's own rows.
    // React redraws that page now and then; the body observer puts the row back.
    function injectAppsRow() {
        if (!GET_APPS_ON) return;
        const menu = document.querySelector('#myPreferencesMenuPage:not(.hide)');
        if (!menu || menu.querySelector('.tnr-apps-row')) return;
        const model = menu.querySelector('a.lnkUserProfile');
        const section = model && model.closest('.verticalSection');
        if (!section) return;
        const row = model.cloneNode(true);
        row.classList.remove('lnkUserProfile');
        row.classList.add('tnr-apps-row');
        row.setAttribute('href', APPS_ROUTE);
        const icon = row.querySelector('.listItemIcon');
        if (icon) { icon.classList.remove('person'); icon.classList.add('get_app'); icon.textContent = ''; }
        const text = row.querySelector('.listItemBodyText');
        if (text) text.textContent = 'Get apps';
        // The copied row may be Jellyfin's emby-linkbutton, which would also send its router
        // to #/tuner/apps (a "not found" page). Ours is added first, so it can stop that one.
        row.addEventListener('click', (e) => { e.stopImmediatePropagation(); go('apps')(e); });
        const rows = section.querySelectorAll('a.listItem-border, button.listItem-border');
        (rows.length ? rows[rows.length - 1] : model).after(row);
    }

    // =====================================================================
    // Entry points: side menu and top bar
    // =====================================================================

    // MUI icon paths, so our buttons match Jellyfin's own SVG icons.
    const ICONS = {
        radio: 'M3.24 6.15C2.51 6.43 2 7.17 2 8v12c0 1.1.89 2 2 2h16c1.11 0 2-.9 2-2V8c0-1.11-.89-2-2-2H8.3l8.26-3.34L15.88 1zM7 20c-1.66 0-3-1.34-3-3s1.34-3 3-3 3 1.34 3 3-1.34 3-3 3m13-8h-2v-2h-2v2H4V8h16z',
        tv: 'M21 3H3c-1.11 0-2 .89-2 2v12c0 1.1.89 2 2 2h5v2h8v-2h5c1.1 0 1.99-.9 1.99-2L23 5c0-1.11-.9-2-2-2m0 14H3V5h18zM16 11l-7 4V7z',
        // Material "menu_book" (an open book).
        books: 'M21 5c-1.11-.35-2.33-.5-3.5-.5-1.95 0-4.05.4-5.5 1.5-1.45-1.1-3.55-1.5-5.5-1.5S2.45 4.9 1 6v14.65c0 .25.25.5.5.5.1 0 .15-.05.25-.05C3.1 20.45 5.05 20 6.5 20c1.95 0 4.05.4 5.5 1.5 1.35-.85 3.8-1.5 5.5-1.5 1.65 0 3.35.3 4.75 1.05.1.05.15.05.25.05.25 0 .5-.25.5-.5V6c-.6-.45-1.25-.75-2-1m0 13.5c-1.1-.35-2.3-.5-3.5-.5-1.7 0-4.15.65-5.5 1.5V8c1.35-.85 3.8-1.5 5.5-1.5 1.2 0 2.4.15 3.5.5z',
        request: 'M13 7h-2v4H7v2h4v4h2v-4h4v-2h-4zm-1-5C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2m0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8',
    };
    // With the Music page on, Radio is a tab inside Music and leaves the menu and top bar
    // (which also gives the crowded top bar one link less to fit).
    const ENTRIES = [
        { kind: 'radio', label: 'Radio', material: 'radio' },
        { kind: 'tv', label: TV_ON ? 'TV' : 'Surf TV', material: 'live_tv' },
        // Right before Request (Fretzflix, 2026-11-23): finding a book sits next to asking for a movie.
        { kind: 'books', label: 'Books', material: 'menu_book' },
        { kind: 'request', label: 'Request', material: 'add_circle_outline' },
    ].filter((en) => !(MUSIC_ON && en.kind === 'radio') && !(en.kind === 'request' && !REQUEST_URL) && !(en.kind === 'books' && !BOOKS_ON));

    // Jellyfin 12 ships two web layouts. The classic one has .mainDrawer-scrollContainer;
    // the newer one keeps that element in the DOM but hidden, and shows an MUI drawer
    // instead. Put the links in whichever is actually visible (same rule Jellyfin
    // Enhanced uses), and never in the admin dashboard's drawer.
    function sidebarTarget() {
        const legacy = document.querySelector('.mainDrawer-scrollContainer');
        if (legacy && legacy.offsetParent !== null) return { el: legacy, kind: 'legacy' };
        if (document.body.classList.contains('dashboardDocument')) return null;
        const paper = document.querySelector('.MuiDrawer-paper');
        if (!paper) return legacy ? { el: legacy, kind: 'legacy' } : null;
        return { el: paper.querySelector('[role="presentation"]') || paper, kind: 'mui' };
    }

    function closeDrawer(kind) {
        if (kind === 'mui') {
            const bd = document.querySelector('.MuiDrawer-root .MuiBackdrop-root');
            if (bd) bd.click();
        } else if (document.body.classList.contains('drawer-open')) {
            document.body.classList.remove('drawer-open');
        }
    }

    // Our entries sit IN the side menu's Libraries list, next to Movies, Shows and Music.
    // WHY (Fretzflix review 2026-11-06): they used to be a section of their own under a
    // "Jellyfin-Tuned" heading, so friends saw the plugin's name, TV sat apart from the
    // other things to watch, and the heading's indent matched neither list around it.
    // Placement: TV right after Music (where Live TV, which TV takes in, would be);
    // Request last, after every library, since it's "not in here yet".
    // MUI layout: each entry is a clone of one of Jellyfin's own library rows, so it gets
    // the exact spacing and hover; React may redraw the list and drop them, and the body
    // observer calls this again. Classic layout: the same rows Jellyfin's links use.
    function injectNav() {
        const t = sidebarTarget();
        if (!t) return;
        const list = t.kind === 'mui'
            ? t.el.querySelector('ul.MuiList-subheader')
            : t.el.querySelector('.libraryMenuOptions');
        // No libraries list drawn yet (signing in, menu still building): try on the next redraw.
        if (!list || list.querySelector('.tnr-nav-item[data-v="3"]')) return;
        document.querySelectorAll('.tnr-nav, .tnr-nav-item').forEach((n) => n.remove());
        const rows = t.kind === 'mui'
            ? Array.from(list.querySelectorAll(':scope > li'))
            : Array.from(list.querySelectorAll('a.navMenuOption'));
        const model = rows.find((r) => r.querySelector('svg, a') || r.tagName === 'A');
        const hrefIn = (r) => (r.tagName === 'A' ? hrefOf(r) : hrefOf(r.querySelector('a') || r));
        let anchor = rows.find((r) => /collectionType=music\b/.test(hrefIn(r)));
        ENTRIES.forEach((en) => {
            let item;
            if (t.kind === 'mui' && model) {
                item = model.cloneNode(true);
                const a = item.querySelector('a') || item;
                a.setAttribute('href', entryHref(en.kind));
                a.classList.remove('Mui-selected');
                const path = item.querySelector('svg path');
                if (path) path.setAttribute('d', ICONS[en.kind]);
                const svg = item.querySelector('svg');
                if (svg) svg.removeAttribute('data-testid');
                const text = item.querySelector('.MuiListItemText-primary');
                if (text) text.textContent = en.label;
            } else if (t.kind === 'mui') {
                item = document.createElement('li');
                item.innerHTML = `<a class="tnr-nav-link" href="${entryHref(en.kind)}"><span class="material-icons" aria-hidden="true">${en.material}</span><span>${en.label}</span></a>`;
            } else {
                item = document.createElement('a');
                item.setAttribute('is', 'emby-linkbutton');
                item.className = 'navMenuOption lnkMediaFolder emby-button';
                item.setAttribute('href', entryHref(en.kind));
                item.innerHTML = `<span class="material-icons navMenuOptionIcon" aria-hidden="true">${en.material}</span>
                       <span class="sectionName navMenuOptionText">${en.label}</span>`;
            }
            item.classList.add('tnr-nav-item');
            item.dataset.v = '3';
            item.dataset.kind = en.kind;
            item.addEventListener('click', (e) => { go(en.kind)(e); closeDrawer(t.kind); });
            // Books and Request go after every library ("get something new"), in that order.
            if (en.kind !== 'request' && en.kind !== 'books' && anchor && anchor.parentNode === list) { anchor.after(item); anchor = item; }
            else list.appendChild(item);
        });
    }

    const svgIcon = (kind) => `<svg class="MuiSvgIcon-root MuiSvgIcon-fontSizeMedium" focusable="false" aria-hidden="true" viewBox="0 0 24 24" style="width:1em;height:1em;font-size:1.5rem;fill:currentColor"><path d="${ICONS[kind]}"></path></svg>`;

    // How should the top bar look: our text links (and which of Jellyfin's links move into
    // "More" to make room), or our icons next to Search?
    //
    // WHY: Jellyfin decides "wide enough for text links" from the window size alone and
    // shows a fixed number of library links for that size. Two more labels on top made
    // every label wrap onto two cramped lines ("the top options were all squished"). The goal:
    // Radio and Surf TV as text right after Live TV, with the libraries after Live TV
    // (the classics, by the library order every account now has) giving up their spot
    // first. So: try 0, then 1, then 2... of those trailing libraries tucked into "More"
    // until everything fits on one line; only if it still doesn't fit do ours fall back
    // to icons, the same as on narrow screens.
    //
    // Widths come from the label text (canvas measureText) plus a link's padding and icon,
    // not from the links as rendered: a wrapped link reports a smaller width, a link we've
    // hidden reports none, and our own elements are left out of the room. So the answer is
    // the same whichever layout is showing, and switching can't make it flip back and forth.
    const measureCtx = document.createElement('canvas').getContext('2d');
    function oneLineWidth(a, label) {
        const cs = getComputedStyle(a);
        measureCtx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
        // measureText ignores letter-spacing, which MUI buttons set, so add it per character.
        let w = measureCtx.measureText(label).width + (parseFloat(cs.letterSpacing) || 0) * label.length
            + parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight)
            + parseFloat(cs.marginLeft) + parseFloat(cs.marginRight);
        const icon = a.querySelector('.MuiButton-startIcon');
        if (icon) {
            const ics = getComputedStyle(icon);
            w += icon.getBoundingClientRect().width + parseFloat(ics.marginLeft) + parseFloat(ics.marginRight);
        }
        return w;
    }
    // A link's in-app route ("#/movies?..."). Usually that's the whole href, but the desktop
    // app connected by its https address writes full ones ("file:///C:/Program%20Files/
    // Jellyfin/.../index.html#/movies?..."), and every check here compares from "#/".
    // Seen 2026-11-07: nothing in the bar matched, so nothing was hidden and TV/Request
    // fell back to icons. Other sites' links (Request) have no "#/" and stay as they are.
    const hrefOf = (a) => {
        const h = (a && a.getAttribute('href')) || '';
        const i = h.indexOf('#/');
        return i > 0 ? h.slice(i) : h;
    };
    const jellyfinMore = (stack) => stack.querySelector(':scope > button[aria-controls="user-view-overflow-menu"]');
    function planTopNav(bar, stack, links, model) {
        const gap = parseFloat(getComputedStyle(stack).columnGap) || 0;
        const live = links.indexOf(model);
        const movable = live >= 0 ? links.length - live - 1 : 0;   // libraries after where ours go
        const jfMore = jellyfinMore(stack);
        const others = Array.from(stack.children).filter((c) => c.tagName !== 'A' && c !== jfMore && !c.classList.contains('tnr-more'));
        const w = (label) => oneLineWidth(model, label);   // every bar link has the same padding and icon
        const ours = ENTRIES.reduce((sum, en) => sum + w(en.label), 0);
        // label + arrow ~ label + icon; measured only while shown (we may have hidden it)
        const moreW = jfMore && jfMore.offsetWidth ? jfMore.getBoundingClientRect().width : w('More');
        const othersW = others.reduce((sum, c) => sum + c.getBoundingClientRect().width, 0);
        // Space the stack can have: the bar minus its padding and what everything else in it
        // (the icon cluster on the right, the user button) actually holds. Measured by
        // contents, not box: the icon cluster stretches to fill whatever the links leave
        // (507 px wide holding 278 px of icons at 1366), so its box would make the answer
        // depend on the current layout. Our own icons are left out.
        const bcs = getComputedStyle(bar);
        let room = bar.clientWidth - parseFloat(bcs.paddingLeft) - parseFloat(bcs.paddingRight);
        Array.from(bar.children).forEach((c) => {
            if (c === stack) return;
            const kids = Array.from(c.children).filter((k) => !k.classList.contains('tnr-topicon'));
            if (!kids.length) { room -= c.getBoundingClientRect().width; return; }
            const ccs = getComputedStyle(c);
            room -= kids.reduce((sum, k) => sum + k.getBoundingClientRect().width, 0)
                + (parseFloat(ccs.columnGap) || 0) * (kids.length - 1)
                + parseFloat(ccs.paddingLeft) + parseFloat(ccs.paddingRight)
                + parseFloat(ccs.marginLeft) + parseFloat(ccs.marginRight);
        });
        for (let k = 0; k <= movable; k++) {
            const shown = links.slice(0, links.length - k);
            const withMore = !!jfMore || k > 0;
            const count = shown.length + ENTRIES.length + others.length + (withMore ? 1 : 0);
            const need = shown.reduce((sum, a) => sum + w(a.textContent.trim()), 0) + ours + othersW
                + (withMore ? moreW : 0) + gap * (count - 1);
            // A few px of slack for rounding. Measured on the live bar: at 1366 px everything
            // fits with ~8 px to spare and nothing wraps, so more slack would switch too early.
            if (need + 4 <= room) return { text: true, tucked: links.slice(links.length - k) };
        }
        // Ours go in as icons next to Search. That normally leaves enough room, but on pages
        // Jellyfin doesn't know (ours) it shows its wide bar at ANY width, without the menu
        // button, so on a narrow window its links ran under the icons (seen going Dashboard ->
        // Radio at ~550 px). So tuck Jellyfin's links from the end, all of them if needed
        // (never the logo/home link), and as a last resort shrink the logo to its icon.
        const search = bar.querySelector('a[aria-label="Search"], button[aria-label="Search"]');
        const iconRoom = room - (search ? search.getBoundingClientRect().width : 46) * ENTRIES.length;
        const keep = hrefOf(links[0]) === '#/' ? 1 : 0;
        const width = (a) => (hrefOf(a) === '#/' ? a.getBoundingClientRect().width : w(a.textContent.trim()));
        for (let k = 0; k <= links.length - keep; k++) {
            const shown = links.slice(0, links.length - k);
            const withMore = !!jfMore || k > 0;
            const count = shown.length + others.length + (withMore ? 1 : 0);
            const need = shown.reduce((sum, a) => sum + width(a), 0) + othersW
                + (withMore ? moreW : 0) + gap * (count - 1);
            if (need + 4 <= iconRoom) return { text: false, tucked: links.slice(links.length - k) };
        }
        return { text: false, tucked: links.slice(keep), compact: true };
    }

    // Links we've tucked away, offered in "More": Jellyfin's own menu if it's showing one
    // (we add them to it each time it opens), otherwise our own "More" button + menu built
    // from Jellyfin's button so it looks the same.
    function tuckedItems() {
        const jf = Array.from(document.querySelectorAll('.MuiAppBar-root a[data-tnr-tucked]'))
            .map((a) => ({ href: hrefOf(a), label: a.textContent.trim(), svg: a.querySelector('svg') }));
        // Our icons when a crowded phone bar hid them (see injectTopBar). They open with go(),
        // not the href: a plain hash change makes Jellyfin render its "Page not found".
        const ours = Array.from(document.querySelectorAll('.MuiAppBar-root .tnr-topicon[data-tnr-hidden]'))
            .map((b) => ({ href: entryHref(b.dataset.kind), label: b.getAttribute('aria-label'), svg: b.querySelector('svg'), kind: b.dataset.kind }));
        return jf.concat(ours);
    }
    function fillJellyfinMore() {
        const list = document.querySelector('#user-view-overflow-menu ul[role="menu"]');
        if (!list) return false;
        list.querySelectorAll('.tnr-moreitem').forEach((n) => n.remove());
        list.querySelectorAll('a[role="menuitem"]').forEach((a) => { if (isMerged(hrefOf(a))) a.style.display = 'none'; });
        const proto = list.querySelector('a[role="menuitem"]:not(.tnr-moreitem)');
        // Tucked links come before everything Jellyfin already put in its More (they sat
        // left of it in the bar), so they go at the top, in bar order.
        const first = list.firstChild;
        tuckedItems().forEach((it) => {
            let li;
            if (proto) {
                li = proto.cloneNode(true);
                const text = li.querySelector('.MuiListItemText-primary');
                if (text) text.textContent = it.label;
                const svg = li.querySelector('svg');
                if (svg && it.svg) svg.replaceWith(it.svg.cloneNode(true));
            } else {
                li = document.createElement('a');
                li.className = 'tnr-more-item';
                li.textContent = it.label;
            }
            li.classList.add('tnr-moreitem');
            li.setAttribute('href', it.href);
            if (it.kind) {
                li.addEventListener('click', (e) => {
                    go(it.kind)(e);
                    // close Jellyfin's menu the way a click outside it would
                    const bd = document.querySelector('#user-view-overflow-menu .MuiBackdrop-root');
                    if (bd) bd.click();
                });
            }
            list.insertBefore(li, first);
        });
        return true;
    }
    function hookJellyfinMore(btn) {
        if (btn.dataset.tnrHooked) return;
        btn.dataset.tnrHooked = '1';
        // The menu is rendered by React after the click; try for a few frames.
        btn.addEventListener('click', () => {
            let tries = 0;
            const attempt = () => { if (!fillJellyfinMore() && ++tries < 20) requestAnimationFrame(attempt); };
            requestAnimationFrame(attempt);
        });
    }

    function closeOurMore() {
        document.querySelectorAll('.tnr-more-menu').forEach((n) => n.remove());
        document.querySelectorAll('.tnr-more[aria-expanded="true"]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
    }
    function openOurMore(btn) {
        closeOurMore();
        const menu = document.createElement('div');
        menu.className = 'tnr-more-menu';
        menu.setAttribute('role', 'menu');
        tuckedItems().forEach((it) => {
            const a = document.createElement('a');
            a.className = 'tnr-more-item';
            a.setAttribute('role', 'menuitem');
            a.setAttribute('href', it.href);
            if (it.svg) a.appendChild(it.svg.cloneNode(true));
            a.appendChild(document.createTextNode(it.label));
            if (it.kind) a.addEventListener('click', go(it.kind));
            a.addEventListener('click', closeOurMore);
            menu.appendChild(a);
        });
        const r = btn.getBoundingClientRect();
        menu.style.top = `${Math.round(r.bottom + 4)}px`;
        menu.style.left = `${Math.round(Math.min(r.left, window.innerWidth - 240))}px`;
        document.body.appendChild(menu);
        btn.setAttribute('aria-expanded', 'true');
        const away = (e) => {
            if (e.type === 'keydown' && e.key !== 'Escape') return;
            if (e.type === 'pointerdown' && (menu.contains(e.target) || btn.contains(e.target))) return;
            closeOurMore();
            ['pointerdown', 'keydown', 'scroll', 'resize'].forEach((t) => window.removeEventListener(t, away, true));
        };
        ['pointerdown', 'keydown', 'scroll', 'resize'].forEach((t) => window.addEventListener(t, away, true));
    }
    function ourMoreButton(model) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = model.className;
        b.classList.remove('MuiButton-textPrimary', 'MuiButton-colorPrimary');
        b.classList.add('tnr-more');
        b.setAttribute('aria-haspopup', 'true');
        b.setAttribute('aria-expanded', 'false');
        b.textContent = 'More';
        const end = document.createElement('span');
        end.className = 'MuiButton-icon MuiButton-endIcon MuiButton-iconSizeMedium tnr-more-arrow';
        const svg = model.querySelector('svg') ? model.querySelector('svg').cloneNode(true) : null;
        if (svg) {
            svg.removeAttribute('data-testid');
            svg.querySelectorAll('path').forEach((p, i) => (i === 0 ? p.setAttribute('d', 'm7 10 5 5 5-5z') : p.remove()));
            end.appendChild(svg);
        }
        b.appendChild(end);
        b.addEventListener('click', (e) => {
            e.preventDefault();
            if (document.querySelector('.tnr-more-menu')) closeOurMore(); else openOurMore(b);
        });
        return b;
    }

    // Jellyfin 12's newer layout shows library links across the top bar when the window
    // is wide and only icons when it's narrow, with the side menu hidden at full width.
    // So the entries go in the top bar either way: text links right after Live TV when
    // wide and there's room (see planTopNav), icons next to Search otherwise. They're
    // clones of Jellyfin's own elements so they get its exact styling; React may re-render
    // the bar and drop them, and the body observer puts them back.
    // True when some group in the bar holds more than its box: the right-hand icon cluster
    // keeps its width and lets the icons spill left over whatever is beside it.
    function barCrowded(bar) {
        if (bar.scrollWidth > bar.clientWidth + 1) return true;
        return Array.from(bar.children).some((c) => {
            const kids = Array.from(c.children).filter((k) => k.offsetParent !== null);
            if (!kids.length) return false;
            const need = kids.reduce((sum, k) => sum + k.getBoundingClientRect().width, 0);
            return need > c.getBoundingClientRect().width + 1;
        });
    }

    function injectTopBar() {
        const bar = document.querySelector('.MuiAppBar-root .MuiToolbar-root');
        if (bar) {
            const stack = bar.querySelector(':scope > .MuiStack-root');
            const all = stack ? Array.from(stack.querySelectorAll(':scope > a:not(.tnr-topnav)')) : [];
            // Pages a section has taken in (Live TV, the Classics libraries) leave the bar.
            all.forEach((a) => a.toggleAttribute('data-tnr-merged', isMerged(hrefOf(a))));
            const links = all.filter((a) => !a.hasAttribute('data-tnr-merged'));
            // Ours go right after Live TV. When Live TV is folded into TV, they take its place:
            // after the last visible link before it (Music), measured on that visible link.
            // When Jellyfin has moved Live TV into its own More (a narrower window), they go
            // after the last library still in the bar: falling back to links[1] put them
            // right after Favorites (desktop app at 1028 px, 2026-11-07).
            const liveLink = all.find((a) => hrefOf(a).startsWith('#/livetv'));
            const place = liveLink || null;
            const model = liveLink && !liveLink.hasAttribute('data-tnr-merged') ? liveLink
                : (liveLink ? links.filter((a) => a.compareDocumentPosition(liveLink) & Node.DOCUMENT_POSITION_FOLLOWING).pop() : null) || links[1];
            const jfWide = all.some((a) => hrefOf(a).startsWith('#/home?tab') || hrefOf(a).startsWith('#/livetv'));
            const plan = jfWide && model ? planTopNav(bar, stack, links, model) : { text: false, tucked: [] };
            // Tuck (or un-tuck) Jellyfin's trailing links. A data attribute, not a class:
            // React rewrites className on re-render but leaves attributes it doesn't own.
            links.forEach((a) => a.toggleAttribute('data-tnr-tucked', plan.tucked.includes(a)));
            if (links[0] && hrefOf(links[0]) === '#/') links[0].toggleAttribute('data-tnr-compact', !!plan.compact);
            const jfMore = stack ? jellyfinMore(stack) : null;
            let ourMore = stack ? stack.querySelector(':scope > .tnr-more') : null;
            if (plan.tucked.length && !jfMore) {
                if (!ourMore) { ourMore = ourMoreButton(model); stack.appendChild(ourMore); }
            } else if (ourMore) {
                ourMore.remove();
                closeOurMore();
            }
            // hooked whenever it shows: it may carry hidden icons even with nothing tucked
            if (jfMore) hookJellyfinMore(jfMore);
            if (plan.text) {
                document.querySelectorAll('.tnr-topicon').forEach((n) => n.remove());
                let anchor = place || links.filter((a) => !plan.tucked.includes(a)).pop() || model;
                ENTRIES.forEach((en) => {
                    let a = stack.querySelector(`.tnr-topnav[data-kind="${en.kind}"]`);
                    if (!a) {
                        a = model.cloneNode(true);
                        ['data-tnr-merged', 'data-tnr-tucked', 'data-tnr-compact'].forEach((k) => a.removeAttribute(k));
                        a.classList.remove('MuiButton-textPrimary', 'MuiButton-colorPrimary');
                        a.classList.add('tnr-topnav');
                        a.dataset.kind = en.kind;
                        a.setAttribute('href', entryHref(en.kind));
                        const icon = a.querySelector('.MuiButton-startIcon');
                        if (icon) icon.innerHTML = svgIcon(en.kind);
                        Array.from(a.childNodes).filter((n) => n.nodeType === 3).forEach((n) => n.remove());
                        a.appendChild(document.createTextNode(en.label));
                        a.addEventListener('click', go(en.kind));
                    }
                    // Also moves ours when the anchor changed (Jellyfin moving Live TV in or out
                    // of its More as the window is resized). Already in place: no DOM change,
                    // so the body observer doesn't loop.
                    if (anchor.nextElementSibling !== a) anchor.after(a);
                    anchor = a;
                });
            } else {
                document.querySelectorAll('.tnr-topnav').forEach((n) => n.remove());
                const search = bar.querySelector('a[aria-label="Search"], button[aria-label="Search"]');
                if (search) {
                    ENTRIES.forEach((en) => {
                        if (bar.querySelector(`.tnr-topicon[data-kind="${en.kind}"]`)) return;
                        const b = search.cloneNode(true);
                        b.classList.add('tnr-topicon');
                        b.dataset.kind = en.kind;
                        b.setAttribute('aria-label', en.label);
                        b.setAttribute('title', en.label);
                        if (b.tagName === 'A') b.setAttribute('href', entryHref(en.kind));
                        const path = b.querySelector('path');
                        if (path) path.setAttribute('d', ICONS[en.kind]);
                        const svg = b.querySelector('svg');
                        if (svg) svg.removeAttribute('data-testid');
                        b.addEventListener('click', go(en.kind));
                        search.before(b);
                    });
                }
                // Phones: Jellyfin Enhanced's button plus our two icons don't fit beside the
                // menu button (at 375 px the icon row ran 14 px under it, even on Home). Hide our
                // icons then: with the menu button there, Radio and Surf TV are in the side menu;
                // on our own pages (no side menu) they're offered in More instead (tuckedItems).
                // An attribute, so the body observer doesn't loop on it.
                // One at a time, Request last (Fretzflix review 2026-11-06: at 390 px Request
                // was the first thing to go, while for a friend it matters more than TV).
                const icons = Array.from(bar.querySelectorAll('.tnr-topicon'));
                icons.forEach((b) => b.removeAttribute('data-tnr-hidden'));
                const carrier = bar.querySelector('button[aria-label="Open Menu"]')
                    || (stack && (jellyfinMore(stack) || stack.querySelector(':scope > .tnr-more')));
                if (icons.length && carrier) {
                    const order = icons.filter((b) => b.dataset.kind !== 'request')
                        .concat(icons.filter((b) => b.dataset.kind === 'request'));
                    for (const b of order) {
                        if (!barCrowded(bar)) break;
                        b.setAttribute('data-tnr-hidden', '');
                    }
                }
            }
            // Jellyfin's More can end up holding only libraries a section took in (Live TV and
            // both Classics in the desktop app at 1028 px), which we hide in its menu, so it
            // opened empty. Hide the button then. Text layout only: with icons, More may be
            // carrying our hidden ones.
            if (jfMore) jfMore.toggleAttribute('data-tnr-merged', plan.text && !plan.tucked.length && moreHoldsOnlyMerged(all));
            return;
        }
        // Classic layout: header icons next to Jellyfin's own header buttons.
        const right = document.querySelector('.skinHeader .headerRight');
        if (right && right.offsetParent !== null) {
            ENTRIES.slice().reverse().forEach((en) => {
                if (right.querySelector(`.tnr-topicon[data-kind="${en.kind}"]`)) return;
                const b = document.createElement('button');
                b.type = 'button';
                b.className = 'headerButton headerButtonRight paper-icon-button-light tnr-topicon';
                b.dataset.kind = en.kind;
                b.title = en.label;
                b.setAttribute('aria-label', en.label);
                b.innerHTML = `<span class="material-icons" aria-hidden="true">${en.material}</span>`;
                b.addEventListener('click', go(en.kind));
                right.insertBefore(b, right.firstChild);
            });
        }
    }

    // =====================================================================
    // Keyboard
    // =====================================================================

    document.addEventListener('keydown', (e) => {
        if (!S.active || e.ctrlKey || e.metaKey || e.altKey) return;
        const tag = (e.target && e.target.tagName) || '';
        if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target && e.target.isContentEditable)) return;
        let fn;
        if (S.active === 'radio') {
            fn = {
                ArrowDown: () => step(1), ArrowUp: () => step(-1),
                ArrowRight: () => stepGenre(1), ArrowLeft: () => stepGenre(-1),
                ' ': togglePlay, f: toggleFav, n: () => nextJam(), k: keepTrack, r: randomStation,
                '/': () => { const s = $('.tnr-search'); if (s) s.focus(); },
            }[e.key];
        } else if (S.active === 'tv') {
            const v = $('.tnr-video');
            if (/^[0-9.]$/.test(e.key)) fn = () => typeDigit(e.key);
            else {
                fn = {
                    // Channel up goes to the higher number, like a remote.
                    ArrowUp: () => surf(1), ArrowDown: () => surf(-1), PageUp: () => surf(1), PageDown: () => surf(-1),
                    l: lastChannel, m: () => { if (v) v.muted = !v.muted; }, f: toggleFullscreen,
                    ' ': () => { if (v) { if (v.paused) tvResume(); else v.pause(); } },
                    i: showBanner, Enter: showBanner,
                }[e.key];
            }
        }
        if (fn) { e.preventDefault(); fn(); }
    });

    // =====================================================================
    // Sections: TV (Surf | Guide | Classics) and Movies (Movies | Classics)
    // =====================================================================
    //
    // A section is one top bar link standing for several pages, shown as tabs. They wrap
    // rather than replace: Guide is Jellyfin's Live TV page, Classics and Movies are
    // Jellyfin's pages for those libraries, each with our tabs added to the start of the
    // toolbar under the top bar (where the page's own "Shows" / "Movies" menu sits). Surf is
    // ours and gets the same bar drawn to match. The pages a section takes in leave the top
    // bar, the side menu and My Media; the section's link stays lit on all its pages.
    // WHY TV opens on Surf: it plays the same channels and opens one almost at once, where
    // Live TV took 46 s; Live TV's own extras are the guide grid and recordings.
    // In My Media, TV's tile is Jellyfin's Live TV tile renamed "TV" and opening Surf.

    // views: the account's libraries in its own order, as { key, href } (see moreHoldsOnlyMerged)
    const SECT = { loaded: false, list: [], views: [] };

    async function loadSections() {
        try {
            const views = await api(`Users/${ApiClient.getCurrentUserId()}/Views`);
            const items = (views && views.Items) || [];
            SECT.views = items.map((v) => (v.CollectionType === 'livetv'
                ? { key: 'livetv', href: '#/livetv?collectionType=livetv' }
                : { key: v.Id, href: `#/${v.CollectionType === 'movies' ? 'movies' : v.CollectionType === 'tvshows' ? 'tv' : 'other'}?topParentId=${v.Id}` }));
            const named = (name, type) => {
                const want = (name || '').trim().toLowerCase();
                return want ? items.find((v) => (v.Name || '').trim().toLowerCase() === want && v.CollectionType === type) : null;
            };
            const libTab = (key, label, v, extra) => Object.assign({
                key, label, libId: v.Id, href: `#/${v.CollectionType === 'movies' ? 'movies' : 'tv'}?topParentId=${v.Id}&collectionType=${v.CollectionType}`,
                // A library's pages all carry its id; its items' detail pages don't, and get no tabs.
                match: (h) => /^#\/(movies|tv)\?/.test(h) && h.includes('topParentId=' + v.Id),
            }, extra);
            const list = [];
            if (TV_ON) {
                const tabs = [{ key: 'surf', label: 'Surf', href: TV_ROUTE, ours: 'tv', match: (h) => h.startsWith(TV_ROUTE) }];
                const guide = items.find((v) => v.CollectionType === 'livetv');
                if (guide) tabs.push({ key: 'guide', label: 'Guide', libId: guide.Id, tile: 'tv', href: '#/livetv?collectionType=livetv', match: (h) => h.startsWith('#/livetv') });
                const cls = named(TV_CLASSICS, 'tvshows');
                if (cls) tabs.push(libTab('classics', 'Classics', cls));
                list.push({ key: 'tv', tabs, artFrom: cls ? cls.Id : null });
            }
            if (MOVIES_ON) {
                const cls = named(MOVIES_CLASSICS, 'movies');
                // "Library" is the first other movie library, in the account's library order.
                // Labelled Library, not Movies (2026-11-06): Jellyfin's own "Movies" view menu sits
                // right beside the tabs, so the page read "Movies | Classics  Movies".
                const main = cls && items.find((v) => v.CollectionType === 'movies' && v.Id !== cls.Id);
                if (main) list.push({ key: 'movies', tabs: [libTab('movies', 'Library', main, { main: true }), libTab('classics', 'Classics', cls)] });
            }
            SECT.list = list;
        } catch (e) { /* no sections: everything stays as Jellyfin has it */ }
        SECT.loaded = true;
        injectTopBar(); injectSections();
    }

    // Pages a section has taken in: their links leave the bar, menus and My Media. The
    // section's own page (Surf, or the Movies library) stays.
    const sectionTabFor = (href) => {
        for (const sec of SECT.list) for (const t of sec.tabs) if (t.match(href)) return { sec, t };
        return null;
    };
    const isMerged = (href) => { const hit = sectionTabFor(href); return !!hit && !hit.t.main && !hit.t.ours; };

    // Whether Jellyfin's More (top bar) holds only pages a section took in. Its menu isn't in
    // the page until it's opened, so work it out: Jellyfin lists the account's libraries in
    // order and moves the ones that don't fit into More, so More holds every library after
    // the last one still in the bar. Anything we can't match (a library type we don't map,
    // no list yet) counts as not merged, which keeps More showing.
    function moreHoldsOnlyMerged(barLinks) {
        if (!SECT.views.length) return false;
        const keyOf = (h) => (h.startsWith('#/livetv') ? 'livetv' : (h.match(/topParentId=([0-9a-f]+)/i) || [])[1]);
        const inBar = new Set(barLinks.map((a) => keyOf(hrefOf(a))).filter(Boolean));
        let last = -1;
        SECT.views.forEach((v, i) => { if (inBar.has(v.key)) last = i; });
        const rest = last >= 0 ? SECT.views.slice(last + 1) : [];
        return rest.length > 0 && rest.every((v) => isMerged(v.href));
    }

    function sectionTabsEl(sec, active) {
        const nav = document.createElement('nav');
        nav.className = 'tnr-tvtabs';
        nav.setAttribute('aria-label', sec.key === 'tv' ? 'TV' : 'Movies');
        nav.dataset.tab = sec.key + ':' + active;
        nav.innerHTML = sec.tabs.map((t) => `<a class="tnr-tvtab${t.key === active ? ' on' : ''}" href="${t.href}"${t.key === active ? ' aria-current="page"' : ''} data-key="${t.key}">${t.label}</a>`).join('');
        // Our pages open with go(): a plain hash change to one makes Jellyfin draw "page not
        // found". Jellyfin's pages are ordinary links.
        sec.tabs.filter((t) => t.ours).forEach((t) => nav.querySelector(`[data-key="${t.key}"]`).addEventListener('click', go(t.ours)));
        return nav;
    }

    function injectSections() {
        if (!SECT.loaded || !SECT.list.length) return;
        const hit = sectionTabFor(location.hash);
        // The section's link stays lit on all its pages (Jellyfin would light the hidden one).
        const lit = !hit ? null : hit.sec.key === 'tv'
            ? document.querySelector('.MuiAppBar-root .tnr-topnav[data-kind="tv"], .MuiAppBar-root .tnr-topicon[data-kind="tv"]')
            : document.querySelector(`.MuiAppBar-root .MuiStack-root > a[href*="topParentId=${hit.sec.tabs[0].libId}"]`);
        document.querySelectorAll('.MuiAppBar-root [data-tnr-lit]').forEach((a) => { if (a !== lit) a.removeAttribute('data-tnr-lit'); });
        if (lit && !lit.hasAttribute('data-tnr-lit')) lit.setAttribute('data-tnr-lit', '');
        // Side menu: the taken-in pages are reached through the section now.
        document.querySelectorAll('.MuiDrawer-root a[href], .mainDrawer a[href]').forEach((a) => a.toggleAttribute('data-tnr-merged', isMerged(hrefOf(a))));
        foldMyMedia();
        foldHomeLiveTv();
        // Jellyfin's pages: the start of the second toolbar.
        const bar = document.querySelectorAll('.MuiAppBar-root > .MuiToolbar-root')[1];
        const want = hit && !hit.t.ours && !S.active ? hit.sec.key + ':' + hit.t.key : null;
        document.querySelectorAll('.tnr-tvtabs[data-where="bar"]').forEach((n) => { if (n.parentNode !== bar || n.dataset.tab !== want) n.remove(); });
        if (want && bar && !bar.querySelector(':scope > .tnr-tvtabs')) {
            const nav = sectionTabsEl(hit.sec, hit.t.key);
            nav.dataset.where = 'bar';
            bar.prepend(nav);
        }
        // Surf (ours): a bar of the same height and padding at the top of the page.
        const tv = SECT.list.find((x) => x.key === 'tv');
        const page = document.getElementById(TV_PAGE_ID);
        if (tv && page && !page.querySelector(':scope > .tnr-tvtabs')) {
            const nav = sectionTabsEl(tv, 'surf');
            nav.classList.add('tnr-tvtabs-page');
            page.prepend(nav);
        }
        const strip = page && page.querySelector(':scope > .tnr-tvtabs');
        const top = document.querySelector('.MuiAppBar-root > .MuiToolbar-root');
        if (strip && top) {
            const cs = getComputedStyle(top);
            strip.style.paddingLeft = cs.paddingLeft; strip.style.paddingRight = cs.paddingRight;
        }
    }

    // My Media on the home page: the taken-in libraries' tiles go, and Live TV's tile becomes
    // "TV" and opens Surf. Both the big tiles and the "small" buttons some people pick.
    function foldMyMedia() {
        document.querySelectorAll('.homeSectionsContainer .card[data-collectiontype]:not(.tnr-season), .homeSectionsContainer a.homeLibraryButton:not(.tnr-season)').forEach((el) => {
            const href = el.matches('a') ? hrefOf(el) : hrefOf(el.querySelector('a[href]') || el);
            const hit = sectionTabFor(href);
            const tile = hit && hit.t.tile;
            el.toggleAttribute('data-tnr-merged', !!hit && !tile && isMerged(href));
            if (!tile) return;
            el.dataset.tnrTile = tile;
            const label = el.querySelector('.cardText, .homeLibraryText');
            if (label && label.textContent.trim() !== 'TV') label.textContent = 'TV';
            const img = el.querySelector('.cardImageContainer');
            if (img) { img.setAttribute('aria-label', 'TV'); tvTileArt(img); }
        });
    }

    // The TV tile's picture. Jellyfin has none for Live TV (a blue box with an icon), so it
    // gets what the library tiles have: a show's backdrop with the name across it. The show
    // is picked among those that HAVE a backdrop (Classics first, else any TV library), a
    // different one each day, the same for everyone that day.
    const TVART = { list: null, loading: false };
    function tvTileArt(img) {
        if (img.dataset.tnrArt) return;
        const tv = SECT.list.find((x) => x.key === 'tv');
        if (!tv) return;
        if (!TVART.list) {
            if (TVART.loading) return;
            TVART.loading = true;
            // Classics first; if none of its shows has a backdrop (public-domain classics often
            // only have posters), any show that does.
            const find = (parent) => {
                const q = { IncludeItemTypes: 'Series', Recursive: true, ImageTypes: 'Backdrop', Fields: 'BackdropImageTags', Limit: 500 };
                if (parent) q.ParentId = parent;
                return api(`Users/${ApiClient.getCurrentUserId()}/Items?` + new URLSearchParams(q))
                    .then((r) => ((r && r.Items) || []).filter((x) => (x.BackdropImageTags || []).length));
            };
            find(tv.artFrom).then((l) => (l.length || !tv.artFrom ? l : find(null))).then(
                (l) => { TVART.list = l; },
                () => { TVART.list = []; },
            ).then(() => { TVART.loading = false; foldMyMedia(); });
            return;
        }
        if (!TVART.list.length) return;
        const d = new Date();
        const day = Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 864e5);
        const show = TVART.list[day % TVART.list.length];
        // Same size and quality the other library tiles ask for (see seasonImageUrl).
        const proto = document.querySelector('.homeSectionsContainer .card[data-type="CollectionFolder"] .cardImageContainer');
        const protoSrc = proto && (proto.getAttribute('data-src') || (/url\("?([^")]+)"?\)/.exec(proto.style.backgroundImage) || [])[1]);
        const q = new URLSearchParams((protoSrc || '').split('?')[1] || 'fillHeight=203&fillWidth=360&quality=96');
        q.set('tag', show.BackdropImageTags[0]);
        img.dataset.tnrArt = show.Id;
        img.classList.remove('defaultCardBackground', 'defaultCardBackground1', 'defaultCardBackground2', 'defaultCardBackground3', 'defaultCardBackground4', 'defaultCardBackground5');
        img.style.backgroundImage = `url("${ApiClient.getUrl(`Items/${show.Id}/Images/Backdrop/0`)}?${q}")`;
        img.style.backgroundSize = 'cover';
        img.style.backgroundPosition = 'center';
        const icon = img.querySelector('.cardImageIcon');
        if (icon) icon.style.display = 'none';
        // The name across the picture, like Jellyfin draws into the library tiles' images.
        // An SVG so the text scales with the tile.
        if (!img.querySelector('.tnr-tilename')) {
            img.insertAdjacentHTML('beforeend', '<svg class="tnr-tilename" viewBox="0 0 960 540" aria-hidden="true"><text x="480" y="270">TV</text></svg>');
        }
    }

    // The home page's "Live TV" section: its buttons went to the Live TV tabs we folded away
    // (Programs, Guide, Channels...), and its "On Now" cards to Jellyfin's program pages,
    // which open a channel through Live TV (46 s). With the TV section on, it's "TV" with our
    // tabs as its buttons, and an On Now card opens Surf on that program's channel.
    function foldHomeLiveTv() {
        const tv = SECT.list.find((x) => x.key === 'tv');
        if (!tv) return;
        document.querySelectorAll('.homeSectionsContainer .verticalSection').forEach((sec) => {
            const own = Array.from(sec.querySelectorAll('.scrollSlider > a[href^="#/livetv?tab="]'));
            if (!own.length) return;
            own.forEach((a) => a.setAttribute('data-tnr-merged', ''));
            const title = sec.querySelector('.sectionTitle');
            if (title && title.textContent.trim() !== 'TV') title.textContent = 'TV';
            const slider = own[0].parentElement;
            if (slider.querySelector(':scope > .tnr-tvbtn')) return;
            const first = slider.firstChild;
            tv.tabs.forEach((t) => {
                const b = own[0].cloneNode(true);
                b.removeAttribute('data-tnr-merged');
                b.classList.add('tnr-tvbtn');
                b.setAttribute('href', t.href);
                const label = b.querySelector('span') || b;
                label.textContent = t.label;
                if (t.ours) b.addEventListener('click', go(t.ours));
                slider.insertBefore(b, first);
            });
        });
    }

    // Surf, tuned to a given channel number (or where it was if the number isn't there).
    function openSurfAt(number) {
        if (number != null) {
            store('tvlast', String(number));
            if (T.loaded) { const i = T.channels.findIndex((c) => sameNum(c.number, number)); if (i >= 0) T.idx = i; }
        }
        if (S.active === 'tv') { tvSelect(T.idx, true); return; }
        go('tv')();
    }

    // Jellyfin's channel numbers match Surf's (both come from Dispatcharr and the HDHomeRun),
    // so a program or channel card can say where to tune.
    async function channelNumberOf(card) {
        const id = card.dataset.id;
        if (card.dataset.type === 'TvChannel') return (await api(`LiveTv/Channels/${id}`)).Number;
        const prog = await api(`LiveTv/Programs/${id}`);
        return prog.ChannelId ? (await api(`LiveTv/Channels/${prog.ChannelId}`)).Number : null;
    }

    document.addEventListener('click', (e) => {
        if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        if (!SECT.list.some((x) => x.key === 'tv')) return;
        const tile = e.target.closest('[data-tnr-tile="tv"], .homeSectionsContainer a[href^="#/list?type=Programs"]');
        const card = !tile && e.target.closest('.homeSectionsContainer .card[data-type="Program"], .homeSectionsContainer .card[data-type="TvChannel"]');
        if (!tile && !card) return;
        e.preventDefault();
        e.stopPropagation();
        if (tile) { go('tv')(); return; }
        channelNumberOf(card).then((n) => openSurfAt(n), () => openSurfAt(null));
    }, true);

    // =====================================================================
    // Music page: Jellyfin's Music links open ours (music.js draws it)
    // =====================================================================
    //
    // Every way into Jellyfin's music library (the top bar link, the side menu, the My Media
    // tile, "Recently Added in Music" titles) goes to #/music?topParentId=... Clicks on those
    // are caught before Jellyfin's router sees them, so its music page never even starts
    // loading. Anything that still lands on #/music (Back, a bookmark, a link we didn't
    // catch) is swapped for ours by catchMusicRoute(). "Classic view" turns this off until a
    // Music link is clicked again.

    const isJellyfinMusic = (h) => /^#\/music(\?|$)/.test(h || '') && !/[?&]collectionType=(?!music\b)/.test(h);

    function catchMusicRoute() {
        if (!MUSIC_ON || !music() || !isJellyfinMusic(location.hash) || music().classicOn()) return false;
        history.replaceState(history.state, 'Music', MUSIC_ROUTE);
        showPage('music');
        return true;
    }

    document.addEventListener('click', (e) => {
        if (!MUSIC_ON || !music() || e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        const a = e.target.closest('a[href]');
        const hit = (a && isJellyfinMusic(hrefOf(a)) && a)
            || e.target.closest('.card[data-collectiontype="music"]');
        if (!hit || hit.closest('.tnr-page')) return;
        e.preventDefault();
        e.stopPropagation();
        music().classicOff();
        const t = sidebarTarget();
        if (t && hit.closest('.MuiDrawer-root, .mainDrawer')) closeDrawer(t.kind);
        if (S.active === 'music' && location.hash.startsWith(MUSIC_ROUTE)) {
            // Already here: the Music link goes back to the first tab.
            if (location.hash !== MUSIC_ROUTE) history.pushState({ page: 'tuner-music' }, 'Music', MUSIC_ROUTE);
            showPage('music');
            return;
        }
        go('music')();
    }, true);

    // The media bar along the bottom: clicking the song on it opened Jellyfin's full-screen
    // "Now playing" page, which (with our theme) had no way back. With the Music page on,
    // music opens our Now Playing tab instead, as a new history entry so Back returns to
    // wherever you were, and music.js shows a back arrow there for the same thing.
    document.addEventListener('click', (e) => {
        if (!MUSIC_ON || !music() || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        const bar = e.target.closest('.nowPlayingBar');
        if (!bar || e.target.closest('button, input, .sliderContainer, .nowPlayingBarPositionContainer, .emby-slider')) return;
        if (!e.target.closest('.nowPlayingBarInfoContainer, .nowPlayingImage, .nowPlayingBarText, .nowPlayingBarCenter')) return;
        const pm = window.playbackManager || (window.Emby && window.Emby.PlaybackManager);
        const item = pm && pm.currentItem ? pm.currentItem() : null;
        if (item && item.MediaType && item.MediaType !== 'Audio') return;   // a video: Jellyfin's player
        e.preventDefault(); e.stopPropagation();
        music().cameFrom(location.hash);
        history.pushState({ page: 'tuner-music' }, 'Music', MUSIC_ROUTE + '/nowplaying');
        showPage('music');
        if (S.active === 'music') music().show(pageEl('music'), location.hash);
    }, true);

    // Networks (Shows -> Networks, any card for a Studio): most networks have no picture
    // (79 of 105 here, mostly small Japanese stations from anime, and Jellyfin's Studio
    // Images source has none for them), so the page was a wall of blank grey cards. Every
    // network card gets the same treatment instead: its name on a colored gradient, the
    // color picked from the name so it stays the same everywhere. Logos go too, on purpose:
    // a few logos among name tiles looked worse than all names. Only with the TV section on.
    const NET_COLORS = [['#5b2a86', '#2d1650'], ['#22506b', '#10293a'], ['#7a2a3e', '#3d1320'], ['#2a6b5e', '#123630'],
        ['#46306b', '#211536'], ['#8a6d2a', '#43330f'], ['#2d4f7a', '#14263e'], ['#6b2a5e', '#35122e'], ['#3d5a2a', '#1c2b12']];
    const netNames = new Map();
    function styleNetworks() {
        if (!TV_ON) return;
        document.querySelectorAll('.card[data-type="Studio"]:not([data-tnr-net])').forEach((card) => {
            card.setAttribute('data-tnr-net', '');
            const box = card.querySelector('.cardImageContainer');
            if (!box) return;
            const draw = (name) => {
                if (!name || box.querySelector('.tnr-netname')) return;
                let h = 0; for (let i = 0; i < name.length; i++) h = (Math.imul(h, 31) + name.charCodeAt(i)) | 0;
                const [a, b] = NET_COLORS[(h >>> 0) % NET_COLORS.length];
                box.style.setProperty('--tnr-net-a', a); box.style.setProperty('--tnr-net-b', b);
                const span = document.createElement('span');
                span.className = 'tnr-netname' + (name.length > 20 ? ' long' : '');
                span.textContent = name;
                box.appendChild(span);
                card.classList.add('tnr-net');
            };
            const text = card.querySelector('.cardText');
            const id = card.getAttribute('data-id');
            if (text && text.textContent.trim()) draw(text.textContent.trim());
            else if (id && netNames.has(id)) draw(netNames.get(id));
            else if (id) {
                ApiClient.getItem(ApiClient.getCurrentUserId(), id)
                    .then((it) => { netNames.set(id, it.Name); draw(it.Name); }).catch(() => {});
            }
        });
    }

    // Load item art on hover (setting, Home -> Everywhere). WHY (Fretzflix, 2026-11-15): the
    // big backdrop is the slowest part of opening a movie or show. When the mouse rests on a
    // poster for a moment, its backdrop is downloaded into the browser's cache, so the item
    // page opens with the art already there.
    // The address must match the item page's exactly (size from the screen, quality, the
    // order of the parameters), and it's built in a part of jellyfin-web we can't call. So
    // it's learned: each item page's backdrop request is kept as a template (localStorage),
    // and a hovered item's address is that template with its id and image tag swapped in.
    // A new screen or a Jellyfin update relearns on the next item page.
    // Hovering wildly does nothing: it waits for a 150 ms rest, keeps one download at a
    // time (the newest wins), and does each item once. Mouse only; nothing on touch.
    function warmItemPages() {
        if (!WARM_ON || !window.PerformanceObserver) return;
        const KEY = 'tnr.backdropTemplate';
        const BACKDROP = /\/Items\/[0-9a-f]{32}\/Images\/Backdrop\/0\?/i;
        let template = null;
        try { template = localStorage.getItem(KEY); } catch (e) { /* private mode */ }
        try {
            new PerformanceObserver((list) => list.getEntries().forEach((e) => {
                if (!location.hash.startsWith('#/details') || !BACKDROP.test(e.name) || !/[?&]tag=/i.test(e.name)) return;
                template = e.name;
                try { localStorage.setItem(KEY, template); } catch (err) { /* private mode */ }
            })).observe({ type: 'resource', buffered: true });
        } catch (e) { return; }
        const fill = (id, tag) => template.replace(/\/Items\/[0-9a-f]{32}\//i, `/Items/${id}/`)
            .replace(/([?&]tag=)[^&]*/i, '$1' + encodeURIComponent(tag));
        // Straight fetch with ApiClient's headers: ApiClient.ajax logs every request.
        async function itemJson(id) {
            const headers = { Accept: 'application/json' };
            if (typeof ApiClient.setRequestHeaders === 'function') ApiClient.setRequestHeaders(headers);
            const res = await fetch(ApiClient.getUrl(`Users/${ApiClient.getCurrentUserId()}/Items/${id}`), { headers });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
        }
        const done = new Set();
        let timer = 0, hoverId = '', img = null;
        async function warm(id) {
            if (!template || done.has(id) || !window.ApiClient) return;
            done.add(id);
            let it;
            try { it = await itemJson(id); } catch (e) { done.delete(id); return; }
            if (hoverId !== id) { done.delete(id); return; }   // moved on while it loaded
            let src = '';
            if (it.BackdropImageTags && it.BackdropImageTags.length) src = fill(it.BackdropItemId || it.Id, it.BackdropImageTags[0]);
            else if (it.ParentBackdropItemId && it.ParentBackdropImageTags && it.ParentBackdropImageTags.length) src = fill(it.ParentBackdropItemId, it.ParentBackdropImageTags[0]);
            if (!src) return;
            if (img) img.src = '';                               // cancel the previous one
            img = new Image();
            img.decoding = 'async';
            img.src = src;
        }
        const cardOf = (el) => (el && el.closest ? el.closest('.card[data-id], .listItem[data-id]') : null);
        document.addEventListener('pointerover', (e) => {
            if (e.pointerType !== 'mouse') return;
            const card = cardOf(e.target);
            const id = card && card.getAttribute('data-id');
            if (!id || id === hoverId) return;
            hoverId = id;
            clearTimeout(timer);
            timer = setTimeout(() => warm(id), 150);
        }, { passive: true });
        document.addEventListener('pointerout', (e) => {
            const card = cardOf(e.target);
            if (card && !card.contains(e.relatedTarget)) { hoverId = ''; clearTimeout(timer); }
        }, { passive: true });
    }

    // A floating "back to top" button on long pages, ours and Jellyfin's alike: it shows
    // once you're two screens down and hides again near the top.
    function injectBackToTop() {
        if (document.querySelector('.tnr-totop')) return;
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'tnr-totop'; b.title = 'Back to top'; b.setAttribute('aria-label', 'Back to top');
        b.innerHTML = '<span class="material-icons" aria-hidden="true">arrow_upward</span>';
        // smooth.js (Smooth scrolling setting) glides it with the same feel as the wheel.
        b.addEventListener('click', () => (window.TunerSmooth ? window.TunerSmooth.scrollTo(0)
            : window.scrollTo({ top: 0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })));
        document.body.appendChild(b);
        let tick = false;
        const sync = () => { tick = false; b.classList.toggle('show', window.scrollY > window.innerHeight * 2 && !document.fullscreenElement); };
        window.addEventListener('scroll', () => { if (!tick) { tick = true; requestAnimationFrame(sync); } }, { passive: true });
        sync();
    }

    // jellyfin-web answers addresses it doesn't know (ours, after Back or Forward) with its
    // "page not found" view, drawn after we've already put ours up. While the address is one
    // of ours, nothing of Jellyfin's should be showing.
    function hideStrayPages() {
        if (!S.active || !location.hash.startsWith('#/tuner/')) return;
        document.querySelectorAll('.mainAnimatedPage:not(.hide):not(.tnr-page)').forEach((p) => p.classList.add('hide'));
        keepOurTitle();
    }
    // That same "page not found" view also renames the browser tab ("Page not found" when
    // #/tuner/request was opened directly, Fretzflix review 2026-11-06). Put our page's
    // title back. Not on Music, whose own views (an album, an artist) set their titles.
    function keepOurTitle() {
        if (!S.active || S.active === 'music' || !location.hash.startsWith('#/tuner/')) return;
        const want = PAGES[S.active].title;
        if (document.title !== want) document.title = want;
    }

    // What music.js needs from this file.
    // =====================================================================
    // Player controls stay up while the mouse rests on them
    // =====================================================================
    //
    // jellyfin-web hides the video player's controls about 3 s after the mouse last MOVED,
    // even with the mouse resting on them. A click a moment later lands on the video
    // instead, which pauses it. Reported as "the settings gear paused the video instead of
    // opening its menu" (Fretzflix review 2026-11-05) and reproduced: rest on the gear 5 s,
    // click, the video pauses. Then Jellyfin Enhanced's pause screen covers the player a few
    // seconds later and the next click resumes, so it looked like the gear toggles playback.
    //
    // While a video is open, once a second: if the mouse is resting on the controls, send
    // jellyfin-web the small mouse move a hand on the mouse would make. It ignores moves
    // under 10 px, so the nudge alternates 12 px either side of the real position. Checked
    // by position rather than by which element the last move landed on, because the move
    // that wakes the controls lands before they're drawn.
    function keepOsdUnderMouse() {
        const OSD = '.videoOsdBottom, .osdHeader';
        // The player page stays in the document (hidden) after playback, so "open" = visible.
        const playerOpen = () => !!document.querySelector('#videoOsdPage:not(.hide) .videoOsdBottom');
        let timer = null, at = null, flip = false;
        const tick = () => {
            if (!playerOpen()) { clearInterval(timer); timer = null; return; }
            const over = at && document.elementFromPoint(at.x, at.y);
            if (!over || !over.closest(OSD)) return;
            flip = !flip;
            const d = flip ? 12 : -12;
            over.dispatchEvent(new PointerEvent('pointermove', {
                bubbles: true, pointerType: 'mouse',
                clientX: at.x + d, clientY: at.y, screenX: at.sx + d, screenY: at.sy,
            }));
        };
        document.addEventListener('pointermove', (e) => {
            if (!e.isTrusted || e.pointerType !== 'mouse') return;
            at = { x: e.clientX, y: e.clientY, sx: e.screenX, sy: e.screenY };
            if (!timer && playerOpen()) timer = setInterval(tick, 1000);
        }, { passive: true, capture: true });
    }
    keepOsdUnderMouse();

    window.Tuner = {
        route,
        go: (kind) => go(kind)(),
        toast,
        renderMini,
        stopJellyfin,
        stopRadio: () => { if (S.playing) stop(); },
        toggleRadio: () => togglePlay(),
        radio: () => {
            const p = S.playing;
            if (!p) return null;
            const live = p.kind === 'live';
            return {
                name: live ? p.station.name : `Jamendo ${p.genre.name}`,
                title: S.nowTitle, genre: p.genre.name, color: live ? colorOfStation(p.station, p.genre) : p.genre.color,
                logo: live ? logoUrl(p.station) : (p.track && p.track.image) || '', paused: audio().paused,
            };
        },
    };

    // =====================================================================
    // Seasonal tiles in My Media (e.g. Halloween in October)
    // =====================================================================
    //
    // A season is a normal Jellyfin collection plus dates in the plugin settings; the server
    // says which are in season today (/Tuner/seasons, usually an empty list). Jellyfin builds
    // My Media from the libraries alone, so the tile is a copy of a library card pointed at the
    // collection: same size, same hover and focus, and its click goes through Jellyfin's own
    // card handling to the collection page. Out of season the list is empty and nothing is
    // drawn. The native TV apps draw their own home screen and won't show it.

    const SEASON_TTL_MS = 30 * 60 * 1000;   // a tab left open overnight picks up a new season
    const SEASON = { tiles: null, at: 0, loading: false };

    function seasonTiles() {
        if (!SEASON.loading && Date.now() - SEASON.at > SEASON_TTL_MS) {
            SEASON.loading = true;
            api('Tuner/seasons').then(
                (t) => { SEASON.tiles = Array.isArray(t) ? t : []; },
                () => { SEASON.tiles = SEASON.tiles || []; },   // plugin older than the page, or offline
            ).then(() => { SEASON.at = Date.now(); SEASON.loading = false; injectSeasonal(); });
        }
        return SEASON.tiles;   // null until the first answer
    }

    function seasonImageUrl(t, protoSrc) {
        // Same size and quality the library cards ask for, so the tile matches them exactly.
        const q = new URLSearchParams((protoSrc || '').split('?')[1] || 'fillHeight=203&fillWidth=360&quality=96');
        q.delete('tag');
        if (t.imageTag) q.set('tag', t.imageTag);
        return ApiClient.getUrl(`Items/${t.id}/Images/${t.imageType}`) + '?' + q.toString();
    }

    function seasonCard(proto, t) {
        const card = proto.cloneNode(true);
        const href = `#/details?id=${t.id}&serverId=${encodeURIComponent(proto.dataset.serverid || ApiClient.serverId())}`;
        card.classList.add('tnr-season');
        card.removeAttribute('data-tnr-merged'); delete card.dataset.tnrTile;
        // data-index points into the library list Jellyfin rendered; this card isn't in it.
        ['index', 'collectiontype', 'path', 'prefix'].forEach((k) => card.removeAttribute('data-' + k));
        Object.assign(card.dataset, { id: t.id, type: 'BoxSet', isfolder: 'true' });
        const img = card.querySelector('.cardImageContainer');
        if (img) {
            const protoImg = proto.querySelector('.cardImageContainer');
            const protoSrc = protoImg && (protoImg.getAttribute('data-src') || (/url\("?([^")]+)"?\)/.exec(protoImg.style.backgroundImage) || [])[1]);
            img.setAttribute('href', href);
            img.setAttribute('aria-label', t.name);
            ['data-src', 'data-blurhash'].forEach((a) => img.removeAttribute(a));
            img.classList.remove('lazy');
            img.style.backgroundImage = `url("${seasonImageUrl(t, protoSrc)}")`;
        }
        const icon = card.querySelector('.cardImageIcon');
        if (icon) icon.className = 'cardImageIcon material-icons collections';
        card.querySelectorAll('.cardText a').forEach((a) => {
            a.setAttribute('href', href);
            a.removeAttribute('data-collectiontype');
            Object.assign(a.dataset, { id: t.id, type: 'BoxSet' });
            a.title = t.name;
            a.textContent = t.name;
        });
        return card;
    }

    // Users who picked "My media (small)" get buttons instead of tiles.
    function seasonButton(proto, t) {
        const b = proto.cloneNode(true);
        b.classList.add('tnr-season');
        b.removeAttribute('data-tnr-merged'); delete b.dataset.tnrTile;
        b.dataset.id = t.id;
        b.setAttribute('href', `#/details?id=${t.id}&serverId=${encodeURIComponent(ApiClient.serverId())}`);
        const icon = b.querySelector('.homeLibraryIcon');
        if (icon) icon.className = 'material-icons homeLibraryIcon collections';
        const text = b.querySelector('.homeLibraryText');
        if (text) text.textContent = t.name;
        return b;
    }

    function injectSeasonal() {
        const lists = new Map();   // container -> prototype element to copy
        document.querySelectorAll('.homeSectionsContainer .card[data-type="CollectionFolder"]:not(.tnr-season)').forEach((c) => {
            if (!lists.has(c.parentElement)) lists.set(c.parentElement, { proto: c, make: seasonCard });
        });
        document.querySelectorAll('.homeSectionsContainer .homeLibraryButtonContainer').forEach((c) => {
            const proto = c.querySelector('a.homeLibraryButton:not(.tnr-season)');
            if (proto) lists.set(c, { proto, make: seasonButton });
        });
        if (!lists.size) return;
        const tiles = seasonTiles();
        if (!tiles) return;
        lists.forEach(({ proto, make }, list) => {
            list.querySelectorAll(':scope > .tnr-season').forEach((el) => {
                if (!tiles.some((t) => t.id === el.dataset.id)) el.remove();
            });
            // In front of the libraries: it's only there a few weeks a year, so it leads.
            const first = list.querySelector(':scope > :not(.tnr-season)');
            tiles.forEach((t) => {
                if (!list.querySelector(`:scope > .tnr-season[data-id="${t.id}"]`)) list.insertBefore(make(proto, t), first);
            });
        });
    }

    // A collection page puts anything that isn't a movie, show, episode, video, album or book
    // under "Other Items". For a seasonal collection that's its playlist (e.g. Halloween Mix),
    // so call the section what it is when it holds only playlists.
    function relabelCollectionPlaylists() {
        document.querySelectorAll('.collectionItems .verticalSection').forEach((sec) => {
            const cards = sec.querySelectorAll('.card');
            const title = sec.querySelector('.sectionTitle');
            if (!title || !cards.length || title.dataset.tnrRelabeled) return;
            if (Array.from(cards).every((c) => c.dataset.type === 'Playlist')) {
                title.textContent = cards.length > 1 ? 'Playlists' : 'Playlist';
                title.dataset.tnrRelabeled = '1';
            }
        });
    }

    // Plain names for two things a first-time viewer couldn't place (review 2026-11-15):
    //   - Jellyfin's "SyncPlay" (watching in step with friends) reads as "Watch party".
    //     Not "Watch together": that's already the name of party.js's shared-link player
    //     inside a group.
    //   - Jellyfin Enhanced's account-menu entry (its settings panel) reads as "Extras".
    // jellyfin-web's strings are bundled, not fetched, so this renames them where they show:
    // the top bar button's tooltip and label, the SyncPlay popup and its dialogs, toasts.
    // Only those places: the admin dashboard keeps Jellyfin's real names.
    const PLAIN_SCOPES = '.MuiTooltip-tooltip, .MuiPopover-paper, .syncPlayGroupMenu, .actionSheet, .toast, .dialog';
    function plainSyncPlay(t) {
        return t.replace(/^SyncPlay Settings/, 'Watch party settings')
            .replace(/^SyncPlay\b/, 'Watch party')
            .replace(/\bSyncPlay\b/g, 'watch party');
    }
    function relabelPlainNames() {
        if (location.hash.startsWith('#/dashboard')) return;
        document.querySelectorAll('[title*="SyncPlay"], [aria-label*="SyncPlay"]').forEach((el) => {
            if (el.closest('.tnrp-panel')) return; // party.js's own, already plain
            if (el.title) el.title = plainSyncPlay(el.title);
            const al = el.getAttribute('aria-label');
            if (al) el.setAttribute('aria-label', plainSyncPlay(al));
        });
        document.querySelectorAll(PLAIN_SCOPES).forEach((scope) => {
            if (!scope.textContent.includes('SyncPlay')) return;
            const w = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
            for (let n = w.nextNode(); n; n = w.nextNode()) {
                if (n.nodeValue.includes('SyncPlay')) n.nodeValue = plainSyncPlay(n.nodeValue);
            }
        });
        const je = document.querySelector('#jellyfinEnhancedUserMenuLink .MuiListItemText-primary');
        if (je && je.textContent !== 'Extras') je.textContent = 'Extras';
    }

    // A "SoggyCards" entry under Extras in the avatar menu, opening the fish card game
    // (a friend app on its own site) in a new tab. Built the way Jellyfin Enhanced builds
    // Extras: a clone of the menu's own item, so it keeps MUI's look.
    const SOGGY_URL = 'https://soggy.fretzflix.duckdns.org/';
    const FISH_PATH = 'M22 12c-2-3.6-5-5.5-8.5-5.5S8.3 8.4 7 10.2L3 7v10l4-3.2c1.3 1.8 3.5 3.7 6.5 3.7S20 15.6 22 12zM17 10.5a1 1 0 1 0 0 2 1 1 0 1 0 0-2z';
    function injectSoggyLink() {
        if (document.getElementById('tnrSoggyMenuLink')) return;
        const je = document.getElementById('jellyfinEnhancedUserMenuLink');
        if (!je) return;
        const link = je.cloneNode(true); // cloneNode drops JE's click handler
        link.id = 'tnrSoggyMenuLink';
        link.href = SOGGY_URL;
        link.target = '_blank';
        link.rel = 'noopener';
        const icon = link.querySelector('.material-icons, svg');
        if (icon) {
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.setAttribute('viewBox', '0 0 24 24');
            svg.setAttribute('aria-hidden', 'true');
            svg.setAttribute('class', 'MuiSvgIcon-root MuiSvgIcon-fontSizeMedium');
            // MUI styles its icons through generated css-* classes this clone doesn't get, so the
            // fish drew in the SVG default black on the dark menu. Take the text color like JE's icon.
            svg.setAttribute('fill', 'currentColor');
            svg.style.cssText = 'width:1em;height:1em;font-size:1.5rem;flex-shrink:0';
            svg.innerHTML = `<path fill-rule="evenodd" d="${FISH_PATH}"/>`;
            icon.replaceWith(svg);
        }
        const text = link.querySelector('.MuiListItemText-primary');
        if (text) text.textContent = 'SoggyCards';
        link.addEventListener('click', (e) => {
            // Not a real MenuItem, so nothing closes the menu: click its backdrop.
            document.getElementById('app-user-menu')?.querySelector(':scope > .MuiBackdrop-root')?.click();
            // Sign in for them (SoggyCards 0.28.0): SoggyCards checks this browser's Jellyfin token
            // with Jellyfin and answers a one-time 60 s code, which the new tab gets in its #fragment.
            // The token itself never goes in a URL (history keeps URLs; Jellyfin tokens don't expire).
            // The tab opens now, inside the click, or popup blockers stop it after the await.
            const token = window.ApiClient && ApiClient.accessToken && ApiClient.accessToken();
            if (!token) return; // plain link: SoggyCards asks for a password
            const tab = window.open('', '_blank');
            if (!tab) return;
            e.preventDefault();
            tab.opener = null;
            fetch(SOGGY_URL + 'api/handoff', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ token })
            }).then((r) => r.ok ? r.json() : {}).catch(() => ({})).then((j) => {
                tab.location.replace(SOGGY_URL + (j.code ? '#fz=' + encodeURIComponent(j.code) : ''));
            });
        });
        je.insertAdjacentElement('afterend', link);
    }

    // =====================================================================
    // Boot
    // =====================================================================

    // WHY: Jellyfin 12's layout (the one with the "Movies" / "Shows" view menu) picks a library's
    // first tab with userSettings.get('landing-<id>', false), and that false means "this browser
    // only": it reads localStorage "<userId>-landing-<id>" and never the server copy. So the
    // account's choice (Settings > Home > Default screen, or the Genres default the plugin's
    // upkeep writes) only reached the browser it was made in. Copy the server's values down.
    // Settings saves to both places, so the server copy is always the latest choice.
    async function syncLandingTabs() {
        try {
            const uid = ApiClient.getCurrentUserId();
            const p = await api(`DisplayPreferences/usersettings?userId=${uid}&client=emby`);
            const prefs = (p && p.CustomPrefs) || {};
            for (const [k, v] of Object.entries(prefs)) {
                if (k.startsWith('landing-') && v) localStorage.setItem(`${uid}-${k}`, v);
            }
        } catch (e) { /* the library opens on Jellyfin's own default */ }
    }

    function boot() {
        if (!window.ApiClient || !ApiClient.getCurrentUserId || !ApiClient.getCurrentUserId()) {
            setTimeout(boot, 500);
            return;
        }
        syncLandingTabs();
        if (MUSIC_ON) document.body.classList.add('tnr-music-on');
        if (TV_ON || MOVIES_ON) loadSections();
        injectNav();
        injectTopBar();
        injectSeasonal();
        // A reload on the settings menu draws it before this runs, with nothing left to change.
        injectAppsRow();
        // The drawer and top bar are rebuilt on navigation, login and resize; put the links back.
        // Same for the home page's My Media row and a collection page's sections.
        let pending = false;
        new MutationObserver(() => {
            if (pending) return; pending = true;
            requestAnimationFrame(() => { pending = false; injectNav(); injectTopBar(); injectSeasonal(); relabelCollectionPlaylists(); relabelPlainNames(); injectSoggyLink(); catchMusicRoute(); hideStrayPages(); injectSections(); styleNetworks(); injectSearchRequest(); injectAppsRow(); });
        }).observe(document.body, { childList: true, subtree: true });
        // The tab title lives in <head>, which the body observer doesn't see.
        new MutationObserver(keepOurTitle).observe(document.head, { childList: true, subtree: true, characterData: true });
        // Rotating a phone or resizing the window changes how many dial numbers fit.
        let rz;
        // It also changes whether our top bar links fit, and resizing within Jellyfin's
        // wide layout doesn't always re-render the bar, so re-check that too.
        window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => { injectTopBar(); if (S.active === 'radio') { renderScale(); renderNeedle(); } }, 150); });
        window.addEventListener('popstate', route);
        window.addEventListener('hashchange', route);
        injectBackToTop();
        warmItemPages();
        route();
    }
    boot();
})();
