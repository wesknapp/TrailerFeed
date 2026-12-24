/* TrailerFeed — swipeable feed of fresh film and TV trailers (TMDB + YouTube).
   Everything (key, taste, history) is stored in this browser's localStorage. */
'use strict';

const API = 'https://api.themoviedb.org/3';
const IMG = 'https://image.tmdb.org/t/p/';
const DAY = 864e5;

// ---------- storage ----------
const LS = {
  get(k, d) { try { const v = localStorage.getItem('tf_' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('tf_' + k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem('tf_' + k); } catch {} },
};

let apiKey = LS.get('key', '');
let filters = Object.assign({ sort: 'rec', windowDays: 30, release: 'new', yearFrom: new Date().getFullYear() - 3, yearTo: new Date().getFullYear(), lang: 'en', genres: [], hideWatched: true, kinds: ['movie'] }, LS.get('filters', {}));
if (!Array.isArray(filters.kinds) || !filters.kinds.length) filters.kinds = ['movie'];
if (filters.release === 'all') filters.release = 'new'; // old 'Any' setting let classic films in; reset to the default
let taste = LS.get('taste', {});        // genreId -> weight
let history = LS.get('history', {});    // movieId -> summary (watched trailers)
// trailerKey -> times seen (on screen 2s+, counted once per app session). Hidden after SHOW_MAX.
let views = LS.get('views', null);
if (!views) { views = {}; Object.values(history).forEach((h) => { if (h.key) views[h.key] = 1; }); LS.set('views', views); }
const SHOW_MAX = 2;
const countedThisSession = new Set();
let liked = LS.get('liked', {});        // uid -> summary
let disliked = LS.get('disliked', {});  // uid -> 1
let genres = LS.get('genres2', []);     // [{id, name, kinds: ['movie','tv']}] (films and TV merged)
// Films and TV shows can share an id number on TMDB, so everything is keyed by a "uid": films keep their plain id
// (so lists saved before TV was added still match) and TV shows are "tv" + id.
const uidOf = (m) => (m.kind === 'tv' ? 'tv' + m.id : String(m.id));
const uidOk = (u) => /^(tv)?\d{1,9}$/.test(String(u));
const keyOf = (x) => (uidOk(x.uid) ? x.uid : String(x.id)); // for saved summaries (older ones have no uid)
let muted = true;
// Country for release dates, age ratings and streaming services. Most users are in the UK, so that's the fallback.
const REGIONS = { GB: 'United Kingdom', IE: 'Ireland', US: 'United States', CA: 'Canada', AU: 'Australia', NZ: 'New Zealand',
  DE: 'Germany', FR: 'France', ES: 'Spain', IT: 'Italy', NL: 'Netherlands', SE: 'Sweden', NO: 'Norway', DK: 'Denmark', IN: 'India', ZA: 'South Africa' };
function detectRegion() {
  for (const l of navigator.languages || [navigator.language || '']) { const r = (l.split('-')[1] || '').toUpperCase(); if (REGIONS[r]) return r; }
  return 'GB';
}
let region = LS.get('region', '') || detectRegion();
const flag = (cc) => cc.replace(/./g, (c) => String.fromCodePoint(127397 + c.charCodeAt(0)));

const $ = (s) => document.querySelector(s);
const feed = $('#feed');
const items = new Map();                // uid -> title object
let exhausted = false, loading = false;
// One page-tracker per kind of title being shown (films and/or TV), so a mixed feed can take turns between them.
let sources = []; let srcTurn = 0;
const seen = new Set();
let active = null, activeSince = 0;

// ---------- helpers ----------
// TMDB is community-edited, so anything that ends up in a URL is checked against a strict pattern first.
const img = (size, p) => (typeof p === 'string' && /^\/[\w.-]{1,100}$/.test(p) ? IMG + size + p : '');
const ytKeyOk = (k) => typeof k === 'string' && /^[\w-]{6,32}$/.test(k);
// Open external pages without giving them a handle back to this tab (prevents "reverse tabnabbing").
const openExt = (url) => { const w = window.open(url, '_blank', 'noopener,noreferrer'); if (w) w.opener = null; };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ymd = (d) => d.toISOString().slice(0, 10);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const genreName = (id) => (genres.find((g) => g.id === id) || {}).name;
const status = (t) => { $('#status').textContent = t || ''; };

function relTime(iso) {
  const d = Math.floor((Date.now() - new Date(iso)) / DAY);
  if (d <= 0) return 'today';
  if (d === 1) return 'yesterday';
  if (d < 7) return d + 'd ago';
  if (d < 60) return Math.round(d / 7) + 'w ago';
  if (d < 730) return Math.round(d / 30) + 'mo ago';
  return Math.round(d / 365) + 'y ago';
}
function fmtDate(r) {
  if (!r) return '';
  const d = new Date(r + 'T00:00:00');
  const opts = { day: 'numeric', month: 'short' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString(undefined, opts);
}

// If config.js names a TrailerFeed server, everyone uses that (no TMDB key needed on the phone).
// Without one, each person pastes their own TMDB key, as before.
const API_BASE = String(window.TRAILERFEED_CONFIG?.apiBase || '').trim().replace(/\/+$/, '');
const SHARED = !!API_BASE;
const ready = () => SHARED || !!apiKey;

async function tmdb(path, params = {}, key = apiKey) {
  const headers = { accept: 'application/json' };
  let url;
  if (SHARED) {
    url = new URL(API_BASE + '/3' + path);
  } else {
    url = new URL(API + path);
    if (key.startsWith('eyJ')) headers.Authorization = 'Bearer ' + key; // v4 read token
    else url.searchParams.set('api_key', key);                            // v3 key
  }
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') url.searchParams.set(k, v);
  const res = await fetch(url, { headers });
  if (!res.ok) { const e = new Error('TMDB ' + res.status); e.status = res.status; throw e; }
  return res.json();
}

// ---------- setup ----------
function showSetup(err) {
  $('#setup').classList.remove('hidden');
  $('#keyError').textContent = err || '';
  $('#keyInput').value = '';
}
$('#keySave').onclick = async () => {
  const k = $('#keyInput').value.trim();
  if (!k) return;
  $('#keySave').textContent = 'Checking…';
  try {
    await loadGenres(k);
    apiKey = k; LS.set('key', k);
    $('#setup').classList.add('hidden');
    resetFeed();
  } catch (e) {
    $('#keyError').textContent = e.status === 401 ? "That key didn't work — check you copied the whole thing." : "Couldn't reach TMDB: " + e.message;
  }
  $('#keySave').textContent = 'Start watching';
};

// ---------- feed loading ----------
function discoverParams(kind, page) {
  const now = Date.now(), tv = kind === 'tv';
  // TMDB does the ordering across all pages; 'rec' and 'trailer' are then re-ordered within each batch (see rank)
  const SORT_BY = { rec: 'popularity.desc', popular: 'popularity.desc', trailer: 'popularity.desc', rated: 'vote_average.desc',
    oldest: tv ? 'first_air_date.asc' : 'primary_release_date.asc', newest: tv ? 'first_air_date.desc' : 'primary_release_date.desc' };
  const p = { sort_by: SORT_BY[filters.sort] || 'popularity.desc', include_adult: 'false', language: 'en-US', page };
  if (!tv) p.include_video = 'false';
  // Release date: 'new' = out in the last 3 months or coming soon, 'year' = last 12 months or coming soon,
  // 'upcoming' = not out yet, 'any' = every year, 'range' = already out, between two chosen years.
  // For TV, new/past year/coming soon look at when EPISODES air, so returning shows with a new season count too;
  // a year range looks at when the show first aired.
  const D = tv ? 'air_date' : 'primary_release_date';
  const back = { new: 90, year: 365 }[filters.release];
  if (back) {
    p[D + '.gte'] = ymd(new Date(now - back * DAY));
    p[D + '.lte'] = ymd(new Date(now + 540 * DAY));
  } else if (filters.release === 'upcoming') {
    p[D + '.gte'] = ymd(new Date(now + DAY));
    p[D + '.lte'] = ymd(new Date(now + 540 * DAY));
  } else if (filters.release === 'range') {
    const [from, to] = yearRange(), F = tv ? 'first_air_date' : 'primary_release_date';
    p[F + '.gte'] = from + '-01-01';
    p[F + '.lte'] = [to + '-12-31', ymd(new Date())].sort()[0];
  }
  if (filters.sort === 'rated') p['vote_count.gte'] = 50; // skip titles rated 10/10 by two people
  if (filters.lang) p.with_original_language = filters.lang;
  const gs = genresFor(kind);
  if (gs.length) p.with_genres = gs.join('|'); // OR
  return p;
}

// ---------- films + TV helpers ----------
// TMDB uses different genre lists for films and TV; these line up the ones that mean the same thing.
const GENRE_MOVIE_TO_TV = { 28: 10759, 12: 10759, 878: 10765, 14: 10765, 10752: 10768 };
const GENRE_TV_TO_MOVIE = { 10759: [28, 12], 10765: [878, 14], 10768: [10752] };
const genreKinds = (id) => (genres.find((g) => g.id === id)?.kinds || ['movie']);
function genresFor(kind) {
  const out = new Set();
  for (const id of filters.genres) {
    if (!genres.length || genreKinds(id).includes(kind)) out.add(id);
    else if (kind === 'tv' && GENRE_MOVIE_TO_TV[id]) out.add(GENRE_MOVIE_TO_TV[id]);
    else if (kind === 'movie') (GENRE_TV_TO_MOVIE[id] || []).forEach((x) => out.add(x));
  }
  return [...out];
}
async function loadGenres(key) {
  const [mv, tv] = await Promise.all([tmdb('/genre/movie/list', { language: 'en-US' }, key),
    tmdb('/genre/tv/list', { language: 'en-US' }, key).catch(() => ({ genres: [] }))]);
  const map = new Map();
  for (const [kind, list] of [['movie', mv.genres || []], ['tv', tv.genres || []]]) {
    for (const g of list) { const e = map.get(g.id) || { id: g.id, name: g.name, kinds: [] }; e.kinds.push(kind); map.set(g.id, e); }
  }
  genres = [...map.values()]; LS.set('genres2', genres);
}
// A list result from /discover or /search, as one common shape
function normalize(r, kind) {
  if (kind !== 'tv') return { ...r, kind: 'movie' };
  return { kind: 'tv', id: r.id, title: r.name || r.original_name || '', overview: r.overview, release_date: r.first_air_date || '',
    genre_ids: r.genre_ids || (r.genres || []).map((g) => g.id), backdrop_path: r.backdrop_path, poster_path: r.poster_path,
    vote_count: r.vote_count, vote_average: r.vote_average };
}
function fetchDetails(kind, id) {
  return tmdb(`/${kind === 'tv' ? 'tv' : 'movie'}/${+id}`, { language: 'en-US',
    append_to_response: kind === 'tv' ? 'videos,content_ratings,watch/providers' : 'videos,release_dates,watch/providers' });
}
// Adds the trailer, release info and streaming services from a details call; null if there's no usable trailer.
function withDetails(m, v) {
  const t = pickTrailer(v.videos?.results);
  if (!t) return null;
  Object.assign(m, { trailer: t, providers: v['watch/providers']?.results?.[region] || null });
  if (m.kind === 'tv') m.tvInfo = tvRelease(v); else m.local = localRelease(v);
  return m;
}
function tvRelease(v) {
  const n = v.next_episode_to_air, l = v.last_episode_to_air;
  return { cert: (v.content_ratings?.results || []).find((r) => r.iso_3166_1 === region)?.rating || '',
    status: v.status || '', seasons: v.number_of_seasons || 0, first: v.first_air_date || '',
    next: n && n.air_date ? { date: n.air_date, season: n.season_number, episode: n.episode_number } : null,
    last: l && l.air_date ? { date: l.air_date, season: l.season_number } : null };
}
// TV: check the window against episode dates (list results only carry the first-aired date)
function tvInWindow(m) {
  const T = m.tvInfo; if (!T) return true;
  const today = ymd(new Date()), nextD = T.next?.date || '', lastD = T.last?.date || '';
  if (filters.release === 'upcoming') return nextD > today || T.first > today;
  const back = { new: 90, year: 365 }[filters.release];
  if (back) { const from = ymd(new Date(Date.now() - back * DAY)); return nextD >= today || lastD >= from || T.first >= from; }
  return true;
}
function makeSources() {
  const kinds = filters.kinds.filter((k) => k === 'movie' || k === 'tv');
  sources = (kinds.length ? kinds : ['movie']).map((kind) => ({ kind, pagesDone: new Set(), total: 0, done: false }));
  // a genre with no match for a kind (e.g. "Reality" for films) leaves that kind out rather than showing everything
  if (filters.genres.length) sources.forEach((s) => { if (!genresFor(s.kind).length) s.done = true; });
  srcTurn = 0;
}
function nextSource() {
  for (let i = 0; i < sources.length; i++) {
    const s = sources[(srcTurn + i) % sources.length];
    if (!s.done) { srcTurn = (srcTurn + i + 1) % sources.length; return s; }
  }
  return null;
}

function pickTrailer(vids) {
  const yt = (vids || []).filter((v) => v.site === 'YouTube' && (v.type === 'Trailer' || v.type === 'Teaser') && ytKeyOk(v.key));
  if (!yt.length) return null;
  yt.sort((a, b) =>
    (b.type === 'Trailer') - (a.type === 'Trailer') ||
    new Date(b.published_at) - new Date(a.published_at) ||
    (b.official === true) - (a.official === true));
  return yt[0];
}

// Double-check the movie's own release date: TMDB's date filter can let old films through on a re-release
// (e.g. an anniversary re-release), so they'd show with their original date from years ago.
// The chosen year range, in order (someone may pick "2026 to 2023").
function yearRange() {
  const thisYear = new Date().getFullYear();
  const f = Math.min(Math.max(+filters.yearFrom || thisYear - 3, 1900), thisYear), t = Math.min(Math.max(+filters.yearTo || thisYear, 1900), thisYear);
  return f <= t ? [f, t] : [t, f];
}
function inRelease(m) {
  const back = { new: 90, year: 365 }[filters.release];
  const d = m.release_date;
  if (m.kind === 'tv' && filters.release !== 'range') return true; // TV episode dates are checked after details (tvInWindow)
  if (filters.release === 'range') {
    const [from, to] = yearRange();
    return !!d && d <= ymd(new Date()) && d >= from + '-01-01' && d <= to + '-12-31';
  }
  if (filters.release === 'upcoming') return !!d && d > ymd(new Date());
  if (back) return !!d && d >= ymd(new Date(Date.now() - back * DAY));
  return true;
}
const inWindow = (m) => !filters.windowDays || Date.now() - new Date(m.trailer.published_at) <= filters.windowDays * DAY;

function tasteScore(m) {
  const ids = m.genre_ids || [];
  if (!ids.length) return 0;
  return ids.reduce((s, g) => s + (taste[g] || 0), 0) / Math.sqrt(ids.length);
}

function rank(batch) {
  if (filters.sort === 'trailer') return batch.sort((a, b) => new Date(b.trailer.published_at) - new Date(a.trailer.published_at));
  if (filters.sort !== 'rec') return batch; // keep TMDB's order exactly
  // keep TMDB popularity order as the baseline, nudge by learned taste, add a little shuffle,
  // and push trailers you've already seen once behind ones you haven't
  return batch
    .map((m, i) => ({ m, s: tasteScore(m) - i * 0.15 + Math.random() * 1.2 - (views[m.trailer.key] ? 2 : 0) }))
    .sort((a, b) => b.s - a.s)
    .map(({ m }) => {
      const top = (m.genre_ids || []).filter((g) => (taste[g] || 0) >= 2).sort((a, b) => taste[b] - taste[a])[0];
      if (top && genreName(top)) m.why = 'Because you like ' + genreName(top);
      return m;
    });
}

// Picks the next page of results to load.
//  - Recommended: mostly the popular pages, but starting somewhere different each visit (random pick from the
//    next few unloaded pages), so you don't get the same opening trailers every time.
//  - Surprise me: any page, in random order. Capped so it stays among films that are likely to have trailers.
//  - Other sorts: strictly in order, since the order is the point.
function nextPage(src) {
  const { pagesDone, total } = src;
  const mode = filters.sort === 'random' ? 'random' : filters.sort === 'rec' ? 'mixed' : 'order';
  const cap = mode === 'random' ? (filters.release === 'any' || filters.release === 'year' || filters.release === 'range' ? 60 : 500) : 500;
  const last = total ? Math.min(total, cap) : 0;
  if (mode === 'order' || (!last && mode === 'mixed' && pagesDone.size)) {
    let p = 1; while (pagesDone.has(p)) p++;
    return !last || p <= last ? p : 0;
  }
  if (!last) return 1 + Math.floor(Math.random() * (mode === 'random' ? 20 : 4)); // first guess, before we know the total
  const open = []; for (let p = 1; p <= last; p++) if (!pagesDone.has(p)) open.push(p);
  if (!open.length) return 0;
  const pool = mode === 'random' ? open : open.slice(0, 4);
  return pool[Math.floor(Math.random() * pool.length)];
}

async function loadMore() {
  if (loading || exhausted || !ready()) return;
  loading = true;
  status('Finding trailers…');
  const hadCards = feed.querySelectorAll('.card').length;
  const maxPages = hadCards ? 6 : 15; // dig deeper when the feed is empty (e.g. "past week")
  let added = 0, tried = 0;
  try {
    while (added < 5 && tried < maxPages && !exhausted) {
      const src = nextSource(); tried++;
      if (!src) { exhausted = true; break; }
      const page = nextPage(src);
      if (!page) { src.done = true; if (!sources.some((s) => !s.done)) exhausted = true; continue; }
      const data = await tmdb(`/discover/${src.kind}`, discoverParams(src.kind, page));
      src.pagesDone.add(page);
      src.total = Math.min(data.total_pages || 0, 500);
      if (!src.total || !nextPage(src)) src.done = true; // no results at all, or every page loaded
      if (!sources.some((s) => !s.done)) exhausted = true;
      const results = (data.results || []).map((r) => normalize(r, src.kind));
      if (filters.sort === 'random') results.sort(() => Math.random() - 0.5);
      const cands = results.filter((m) => !seen.has(uidOf(m)) && !disliked[uidOf(m)] && inRelease(m));
      cands.forEach((m) => seen.add(uidOf(m)));
      // one call each: trailers + release dates / air dates + age rating + streaming services (JustWatch data via TMDB)
      const withVids = await Promise.all(cands.map(async (m) => { try { return withDetails(m, await fetchDetails(m.kind, m.id)); } catch { return null; } }));
      const batch = rank(withVids.filter(Boolean).filter(inWindow).filter(tvInWindow).filter((m) => !(filters.hideWatched && (views[m.trailer.key] || 0) >= SHOW_MAX)));
      batch.forEach((m) => { renderCard(m); added++; });
    }
  } catch (e) {
    if (e.status === 401 && !SHARED) { showSetup('Your TMDB key stopped working — paste it again.'); }
    else if (SHARED) status(e.status === 429 ? 'Lots of requests right now. Try again in a moment.' : "Couldn't load trailers. Check your connection and try again.");
    else status("Couldn't load: " + e.message);
    loading = false;
    return;
  }
  loading = false;
  status('');
  if (!feed.querySelector('.card') && exhausted) {
    feed.innerHTML = '<div class="empty"><div>No trailers match these filters.<br><br>Try a wider date range or fewer categories.</div></div>';
  } else if (!added && !exhausted && !hadCards) {
    // nothing yet but more pages exist — keep digging
    loadMore();
  }
}

function resetFeed() {
  if (active) deactivate(active);
  feed.innerHTML = '';
  feed.scrollTop = 0;
  exhausted = false; seen.clear(); items.clear(); makeSources();
  updateFilterLabel();
  loadMore();
}

// ---------- local release info ----------
// TMDB release types: 1 premiere, 2 limited cinema, 3 cinema, 4 digital, 5 physical, 6 TV
function localRelease(v) {
  const rd = (v.release_dates?.results || []).find((r) => r.iso_3166_1 === region)?.release_dates || [];
  const first = (t) => rd.filter((x) => x.type === t).map((x) => x.release_date.slice(0, 10)).sort()[0];
  const wide = first(3), limited = first(2);
  return { cc: region, cinema: wide || limited || null, limited: !wide && !!limited, digital: first(4) || first(6) || null,
    cert: (rd.find((x) => x.certification && x.type === 3) || rd.find((x) => x.certification))?.certification || '' };
}
const daysFrom = (d) => Math.round((new Date(d + 'T00:00:00') - new Date(ymd(new Date()) + 'T00:00:00')) / DAY);

// Works out the headline release line for a card and what buttons make sense.
function tvReleaseInfo(m) {
  const T = m.tvInfo || {}, P = m.providers, today = ymd(new Date());
  const streaming = (P?.flatrate || []).map((p) => p.provider_name).slice(0, 3);
  const r = { streaming, canRent: !!(P?.rent || P?.buy), showtimes: false, cert: T.cert || '' };
  const n = T.next, s = T.seasons, seasons = `${s} season${s === 1 ? '' : 's'}`;
  if (T.first && T.first > today) Object.assign(r, { text: `Premieres ${fmtDate(T.first)}`, soon: true, calDate: T.first, calKind: 'series premiere' });
  else if (n && n.episode === 1) Object.assign(r, { text: `Season ${n.season} premieres ${fmtDate(n.date)}`, soon: true, calDate: n.date, calKind: `season ${n.season} premiere` });
  else if (n) Object.assign(r, { text: `Airing now · next episode ${fmtDate(n.date)}`, now: true, calDate: n.date, calKind: 'next episode' });
  else if (/ended|cancel/i.test(T.status || '')) r.text = s ? `Ended · ${seasons}` : 'Ended';
  else if (s) r.text = seasons + (T.last ? ' · last aired ' + fmtDate(T.last.date) : '');
  return r;
}
function releaseInfo(m) {
  if (m.kind === 'tv') return tvReleaseInfo(m);
  const L = m.local || { cc: region }, P = m.providers, today = ymd(new Date());
  const f = flag(L.cc), name = L.cc === 'GB' ? 'UK' : L.cc;
  const streaming = (P?.flatrate || []).map((p) => p.provider_name).slice(0, 3);
  const r = { streaming, canRent: !!(P?.rent || P?.buy), watchLink: P?.link || '' };
  if (L.cinema && L.cinema > today) Object.assign(r, { text: `${f} ${L.limited ? 'Limited cinemas' : 'In cinemas'} ${fmtDate(L.cinema)}`, soon: true, calDate: L.cinema, calKind: 'in cinemas' });
  else if (L.cinema && daysFrom(L.cinema) > -75 && !streaming.length) Object.assign(r, { text: `${f} In cinemas now`, now: true });
  else if (L.digital && L.digital > today) Object.assign(r, { text: `${f} Digital release ${fmtDate(L.digital)}`, soon: true, calDate: L.digital, calKind: 'digital release' });
  else if (!L.cinema && !L.digital && m.release_date > today) Object.assign(r, { text: `Out ${fmtDate(m.release_date)} · ${name} date TBC`, soon: true, calDate: m.release_date, calKind: 'expected release' });
  else { const d = L.cinema || L.digital || m.release_date; if (d) r.text = `Released ${fmtDate(d)}`; }
  // showtimes make sense from ~4 weeks before (pre-booking) until it's left cinemas
  r.showtimes = !!(L.cinema && daysFrom(L.cinema) <= 28 && daysFrom(L.cinema) > -75 && !streaming.length);
  r.cert = L.cert;
  return r;
}

// ---------- calendar ----------
function icsEscape(s) { return String(s).replace(/\\/g, '\\\\').replace(/[,;]/g, (c) => '\\' + c).replace(/\n/g, '\\n'); }
function calEvent(x) { // x: { id, title, calDate, calKind, key }
  const start = x.calDate.replace(/-/g, '');
  const endD = new Date(x.calDate + 'T00:00:00Z'); endD.setUTCDate(endD.getUTCDate() + 1);
  const end = endD.toISOString().slice(0, 10).replace(/-/g, '');
  const title = `${x.kind === 'tv' ? '📺' : '🎬'} ${x.title} – ${x.calKind}`;
  const details = `Trailer: https://www.youtube.com/watch?v=${x.key}\nShowtimes: ${showtimesUrl(x.title)}\nRelease dates can move – check nearer the time.`;
  return { start, end, title, details };
}
function downloadIcs(x) {
  const e = calEvent(x);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//TrailerFeed//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'BEGIN:VEVENT',
    `UID:trailerfeed-${x.id}-${e.start}@trailerfeed`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${e.start}`, `DTEND;VALUE=DATE:${e.end}`,
    `SUMMARY:${icsEscape(e.title)}`, `DESCRIPTION:${icsEscape(e.details)}`, 'TRANSP:TRANSPARENT',
    'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${icsEscape(e.title)} tomorrow`, 'TRIGGER:-PT15H', 'END:VALARM', // 9am the day before
    'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const file = x.title.replace(/[^\w]+/g, '-').replace(/^-|-$/g, '') + '.ics';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([ics], { type: 'text/calendar;charset=utf-8' }));
  a.download = file; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
}
function googleCalUrl(x) {
  const e = calEvent(x);
  return 'https://calendar.google.com/calendar/render?action=TEMPLATE&text=' + encodeURIComponent(e.title) +
    '&dates=' + e.start + '/' + e.end + '&details=' + encodeURIComponent(e.details);
}
let calTarget = null;
function openCal(x) {
  calTarget = x;
  $('#calTitle').textContent = `${x.title} – ${x.calKind} ${fmtDate(x.calDate)}`;
  $('#calSheet').classList.remove('hidden');
}
$('#calIcs').onclick = () => { if (calTarget) downloadIcs(calTarget); $('#calSheet').classList.add('hidden'); };
$('#calGoogle').onclick = () => { if (calTarget) openExt(googleCalUrl(calTarget)); $('#calSheet').classList.add('hidden'); };
// Your cinema: a chain plus an optional town/branch, used to make the showtimes search specific.
const CHAINS = {
  GB: ['Odeon', 'Cineworld', 'Vue', 'Everyman', 'Picturehouse', 'Showcase', 'Curzon', 'The Light', 'Omniplex', 'Reel'],
  IE: ['Omniplex', 'Odeon', 'Cineworld', 'IMC', 'Vue', 'Light House'],
  US: ['AMC', 'Regal', 'Cinemark', 'Alamo Drafthouse', 'Marcus', 'Harkins'],
  CA: ['Cineplex', 'Landmark'], AU: ['Hoyts', 'Event', 'Village', 'Reading', 'Palace'], NZ: ['Event', 'Hoyts', 'Reading'],
};
let cinema = LS.get('cinema', { chain: '', place: '' });
const cinemaName = () => [cinema.chain, cinema.place].filter(Boolean).join(' ').trim();
const timesWord = () => (region === 'GB' || region === 'IE' || region === 'AU' || region === 'NZ' ? 'cinema times' : 'showtimes');
const showtimesUrl = (title) => 'https://www.google.com/search?q=' +
  encodeURIComponent(`${title} ${cinemaName() ? cinemaName() + ' ' + timesWord() : timesWord() + ' near me'}`);

// ---------- cards ----------
function renderCard(m, after) {
  const uid = uidOf(m);
  items.set(uid, m);
  const el = document.createElement('section');
  el.className = 'card';
  el.dataset.id = uid;
  const back = img('w780', m.backdrop_path) || img('w500', m.poster_path);
  const ri = m.rel = releaseInfo(m);
  const g = (m.genre_ids || []).map(genreName).filter(Boolean).slice(0, 3).join(' · ');
  el.innerHTML = `
    <div class="bg" style="background-image:url('${back}')"></div>
    <div class="stage" style="background-image:url('${back}')"><div class="play-hint">▶</div></div>
    <div class="scrub"><button class="pp" aria-label="Pause or play"></button><div class="track"><div class="bar"></div><div class="knob"></div></div><span class="time"></span></div>
    <div class="info">
      <h2>${esc(m.title)}</h2>
      <div class="meta">
        ${m.kind === 'tv' ? '<span class="kind">📺 TV series</span>' : ''}
        ${ri.text ? `<span class="badge ${ri.soon ? 'soon' : ri.now ? 'now' : ''}">${esc(ri.text)}</span>` : ''}
        ${ri.cert ? `<span class="cert">${esc(ri.cert)}</span>` : ''}
        <span>🎞 ${esc(m.trailer.type)} ${relTime(m.trailer.published_at)}</span>
        ${g ? `<span>${esc(g)}</span>` : ''}
        ${m.vote_count > 20 ? `<span>★ ${m.vote_average.toFixed(1)}</span>` : ''}
      </div>
      ${ri.streaming.length ? `<div class="stream">📺 On ${esc(ri.streaming.join(', '))} <small>· JustWatch</small></div>` : ri.canRent && !ri.soon ? `<div class="stream">📺 Rent or buy digitally</div>` : ''}
      <p class="overview">${esc(m.overview)}</p>
      ${ri.calDate || ri.showtimes ? `<div class="chips-row">
        ${ri.calDate ? `<button data-act="cal">📅 Add to calendar</button>` : ''}
        ${ri.showtimes ? `<button data-act="times">🎟 ${cinemaName() ? 'Times at ' + esc(cinemaName()) : 'Find showtimes'}</button>` : ''}
      </div>` : ''}
      ${views[m.trailer.key] ? `<div class="seen">👁 Seen before${filters.hideWatched ? ' · last time it shows' : ''}</div>` : ''}
      ${m.why ? `<div class="why">✨ ${esc(m.why)}</div>` : ''}
    </div>
    <div class="actions">
      <button data-act="like" class="${liked[uid] ? 'liked' : ''}"><span class="ico">♥</span>Save</button>
      <button data-act="nope"><span class="ico">👎</span>Not for me</button>
      <button data-act="yt"><span class="ico">↗</span>YouTube</button>
    </div>`;
  bindScrub(el);
  el.querySelector('.overview').onclick = (e) => e.currentTarget.classList.toggle('open');
  el.querySelector('.stage').onclick = () => { if (active !== el) el.scrollIntoView({ behavior: 'smooth' }); };
  el.querySelector('.chips-row')?.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.act === 'cal') openCal({ id: uid, kind: m.kind, title: m.title, key: m.trailer.key, calDate: ri.calDate, calKind: ri.calKind });
    else if (b.dataset.act === 'times') openExt(showtimesUrl(m.title));
  });
  el.querySelector('.actions').onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const act = b.dataset.act;
    if (act === 'like') toggleLike(m, b);
    else if (act === 'nope') nope(m, el);
    else if (act === 'yt') openExt('https://www.youtube.com/watch?v=' + m.trailer.key);
  };
  if (after && after.parentNode === feed) after.after(el); else feed.appendChild(el);
  io.observe(el);
  return el;
}

const summary = (m) => ({ id: m.id, uid: uidOf(m), kind: m.kind || 'movie', title: m.title, poster: m.poster_path, date: m.release_date, key: m.trailer.key, t: Date.now(),
  calDate: m.rel?.calDate || null, calKind: m.rel?.calKind || '', relText: m.rel?.text || '' });

function adjust(m, delta) {
  (m.genre_ids || []).forEach((g) => { taste[g] = clamp((taste[g] || 0) + delta, -6, 12); });
  LS.set('taste', taste);
}
function toggleLike(m, btn) {
  const uid = uidOf(m);
  if (liked[uid]) { delete liked[uid]; adjust(m, -2); btn.classList.remove('liked'); }
  else { liked[uid] = summary(m); adjust(m, 2); btn.classList.add('liked'); }
  LS.set('liked', liked);
}
function nope(m, el) {
  disliked[uidOf(m)] = 1; LS.set('disliked', disliked);
  adjust(m, -1.5);
  const next = el.nextElementSibling;
  if (next) next.scrollIntoView({ behavior: 'smooth' });
  setTimeout(() => { if (active === el) deactivate(el); io.unobserve(el); el.remove(); if (!next) loadMore(); }, 450);
}

// ---------- playback ----------
const YT_ORIGIN = 'https://www.youtube-nocookie.com';
function ytCmd(iframe, func, args = []) {
  try { iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func, args }), YT_ORIGIN); } catch {}
}

// ---------- seek bar ----------
// The player reports currentTime/duration; we draw our own bar (YouTube's controls are hidden) and seek with seekTo.
let scrubbing = false;
const fmtT = (s) => { s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
function paintScrub(el, frac) {
  const sc = el?.querySelector('.scrub'); if (!sc) return;
  if (frac === undefined) {
    if (scrubbing || !played.dur) return;
    frac = played.cur / played.dur;
  }
  sc.classList.toggle('ready', !!played.dur);
  sc.style.setProperty('--p', Math.max(0, Math.min(1, frac)));
}
function seekBy(sec) {
  const f = active?.querySelector('iframe'); if (!f || !played.dur) return;
  played.cur = clamp(played.cur + sec, 0, played.dur - 0.5);
  ytCmd(f, 'seekTo', [played.cur, true]); paintScrub(active); wake(active);
}
function bindScrub(el) {
  const sc = el.querySelector('.scrub'), track = sc.querySelector('.track');
  let frac = 0;
  const at = (e) => { const r = track.getBoundingClientRect(); frac = clamp((e.clientX - r.left) / r.width, 0, 1);
    paintScrub(el, frac); sc.querySelector('.time').textContent = fmtT(frac * played.dur) + ' / ' + fmtT(played.dur); };
  // Our own pause/play, so there's no need to tap the YouTube player (which brings up its overlay)
  sc.querySelector('.pp').addEventListener('click', (e) => { e.stopPropagation(); if (active === el) togglePause(el); });
  sc.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.pp') || active !== el || !played.dur) return;
    e.preventDefault(); e.stopPropagation();
    try { sc.setPointerCapture(e.pointerId); } catch {}
    scrubbing = true; sc.classList.add('drag'); clearTimeout(calmTimer); el.classList.remove('calm'); at(e);
  });
  sc.addEventListener('pointermove', (e) => { if (scrubbing && active === el) at(e); });
  const end = () => {
    if (!scrubbing) return;
    scrubbing = false; sc.classList.remove('drag');
    const f = el.querySelector('iframe');
    if (f && played.dur) { played.cur = frac * played.dur; ytCmd(f, 'seekTo', [played.cur, true]); }
    if (!el.classList.contains('paused')) wake(el);
  };
  sc.addEventListener('pointerup', end);
  sc.addEventListener('pointercancel', end);
  sc.addEventListener('click', (e) => e.stopPropagation());
}
function mountPlayer(el) {
  const m = items.get(el.dataset.id); if (!m) return;
  const stage = el.querySelector('.stage');
  if (stage.querySelector('iframe')) return;
  const k = m.trailer.key;
  const origin = location.origin && location.origin !== 'null' ? '&origin=' + encodeURIComponent(location.origin) : '';
  const f = document.createElement('iframe');
  f.src = `https://www.youtube-nocookie.com/embed/${k}?autoplay=1&mute=1&playsinline=1&rel=0&enablejsapi=1&controls=0&disablekb=1&fs=0&iv_load_policy=3${origin}`;
  f.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
  f.allowFullscreen = true;
  f.referrerPolicy = 'strict-origin-when-cross-origin';
  f.onload = () => {
    // ask the player to report play/pause so our state stays in sync
    try { f.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: k }), YT_ORIGIN); } catch {}
    if (!muted) [300, 1000, 2000].forEach((t) => setTimeout(() => ytCmd(f, 'unMute'), t)); };
  stage.appendChild(f);
}
function unmountPlayer(el) { delete el.dataset.ended; el.querySelector('.stage iframe')?.remove(); el.classList.remove('paused'); }

// Fade the overlay text/buttons a few seconds into a trailer so the video is visible.
let calmTimer = 0;
function wake(el) {
  el.classList.remove('calm');
  clearTimeout(calmTimer);
  calmTimer = setTimeout(() => { if (active === el && !el.classList.contains('paused')) el.classList.add('calm'); }, 3000);
}
// Player reports its state: 1 = playing, 2 = paused. Keeps our pause icon right when YouTube itself is tapped.
window.addEventListener('message', (e) => {
  if (e.origin !== YT_ORIGIN) return;
  let d; try { d = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch { return; }
  const el = active, f = el?.querySelector('iframe');
  if (!d?.info || !f || e.source !== f.contentWindow) return;
  // currentTime is the trailer's own position: it stays at 0 while a YouTube ad plays, so ads don't count as watching
  if (typeof d.info.currentTime === 'number') { played.got = true; played.t = Math.max(played.t, d.info.currentTime); played.cur = d.info.currentTime; }
  if (d.info.duration > 0) played.dur = d.info.duration;
  if (d.info.currentTime !== undefined || d.info.duration) paintScrub(el);
  const st = d.info.playerState;
  if (st === 0) return nextAfterEnd(el); // trailer finished
  if (st === 2 && !el.classList.contains('paused')) { el.classList.add('paused'); clearTimeout(calmTimer); }
  else if (st === 1 && el.classList.contains('paused')) { el.classList.remove('paused'); wake(el); if (!muted) ytCmd(f, 'unMute'); }
});
// When a trailer ends, move on to the next one (loading more if we're at the bottom of the feed).
function nextAfterEnd(el) {
  if (el.dataset.ended) return;
  el.dataset.ended = '1';
  played.t = Math.max(played.t, played.dur || 0);
  const next = el.nextElementSibling;
  if (next?.classList.contains('card')) next.scrollIntoView({ behavior: 'smooth' });
  else { loadMore(); setTimeout(() => { const n = el.nextElementSibling; if (n?.classList.contains('card') && active === el) n.scrollIntoView({ behavior: 'smooth' }); }, 2500); }
}
let played = { got: false, t: 0, cur: 0, dur: 0 }; // how far into the trailer itself the active card got (seconds)
function togglePause(el) {
  const f = el.querySelector('iframe'); if (!f) return;
  const paused = el.classList.toggle('paused');
  if (paused) clearTimeout(calmTimer); else wake(el);
  ytCmd(f, paused ? 'pauseVideo' : 'playVideo');
  if (!paused && !muted) ytCmd(f, 'unMute');
}
function activate(el) {
  if (active === el) return;
  if (active) deactivate(active);
  active = el; activeSince = Date.now(); played = { got: false, t: 0, cur: 0, dur: 0 }; scrubbing = false; paintScrub(el, 0);
  mountPlayer(el);
  wake(el);
  const cards = [...feed.querySelectorAll('.card')];
  if (cards.indexOf(el) >= cards.length - 3) loadMore();
}
function deactivate(el) {
  if (active !== el) return;
  unmountPlayer(el);
  el.classList.remove('calm');
  learn(items.get(el.dataset.id), Date.now() - activeSince, played);
  active = null;
}

function learn(m, ms, pl) {
  if (!m) return;
  const wall = ms / 1000;
  // Use real trailer playback when the player reports it (excludes ads/buffering); otherwise fall back to time on screen
  const s = pl?.got ? pl.t : wall;
  if (s >= 2 && !countedThisSession.has(m.trailer.key)) {
    countedThisSession.add(m.trailer.key);
    views[m.trailer.key] = (views[m.trailer.key] || 0) + 1;
    LS.set('views', views);
  }
  if (s >= 15) {
    history[uidOf(m)] = summary(m); LS.set('history', history);
    adjust(m, s >= 45 ? 1 : 0.5);
  } else if (wall < 2.5) { // flicked straight past
    adjust(m, -0.2);
  }
}

const io = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (e.isIntersecting && e.intersectionRatio >= 0.6) activate(e.target);
    else if (e.target === active && e.intersectionRatio < 0.6) deactivate(e.target);
  }
}, { root: feed, threshold: [0, 0.6] });

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { if (active) { const el = active; deactivate(el); el.dataset.resume = '1'; } }
  else {
    const el = feed.querySelector('.card[data-resume]');
    if (el) { delete el.dataset.resume; activate(el); }
  }
});

function toggleSound() {
  muted = !muted;
  $('#btnSound').textContent = muted ? '🔇' : '🔊';
  const f = active?.querySelector('iframe');
  if (f) { ytCmd(f, muted ? 'mute' : 'unMute'); if (!muted) ytCmd(f, 'playVideo'); }
}
$('#btnSound').onclick = toggleSound;

// ---------- full-screen video mode (⛶) ----------
// Our own layout (body.immersive) makes the video as big as possible with the controls around it. Where the browser
// allows it we also go truly full screen and, on phones, turn to landscape. iPhone doesn't allow either for web
// pages, so there it's the layout only (turn the phone yourself for the biggest picture).
const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement;
let immersive = false, wentFullscreen = false;
async function setImmersive(on) {
  immersive = on;
  document.body.classList.toggle('immersive', on);
  $('#btnFull').classList.toggle('on', on);
  $('#btnFull').setAttribute('aria-label', on ? 'Exit full screen' : 'Full screen');
  const d = document.documentElement;
  if (on && !fsEl() && (document.fullscreenEnabled || document.webkitFullscreenEnabled)) {
    try {
      await (d.requestFullscreen || d.webkitRequestFullscreen).call(d, { navigationUI: 'hide' });
      wentFullscreen = true;
      if (matchMedia('(pointer: coarse)').matches) await screen.orientation?.lock?.('landscape').catch(() => {});
    } catch {}
  } else if (!on) {
    try { screen.orientation?.unlock?.(); } catch {}
    if (fsEl()) { try { await (document.exitFullscreen || document.webkitExitFullscreen).call(document); } catch {} }
    wentFullscreen = false;
  }
  // the layout changed size: snap back onto the trailer that was playing
  setTimeout(() => active?.scrollIntoView({ block: 'start' }), 250);
}
$('#btnFull').onclick = () => setImmersive(!immersive);
// Leaving browser full screen another way (Back gesture, Esc) also leaves the mode
const onFs = () => { document.body.classList.toggle('fs', !!fsEl()); if (!fsEl() && wentFullscreen && immersive) setImmersive(false); };
document.addEventListener('fullscreenchange', onFs);
document.addEventListener('webkitfullscreenchange', onFs);

// Keyboard (PC): ↑/↓ or J/K = previous/next, Space = pause, M = sound, F = full screen, V = fit/fill
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || /INPUT|TEXTAREA/.test(document.activeElement?.tagName)) return;
  if (document.querySelector('.sheet:not(.hidden), #setup:not(.hidden)')) return;
  const k = e.key.toLowerCase();
  const go = (dir) => {
    const cur = active || feed.querySelector('.card');
    const next = cur && (dir > 0 ? cur.nextElementSibling : cur.previousElementSibling);
    if (next?.classList.contains('card')) next.scrollIntoView({ behavior: 'smooth' });
  };
  if (k === 'arrowdown' || k === 'j' || k === 'pagedown') go(1);
  else if (k === 'arrowup' || k === 'k' || k === 'pageup') go(-1);
  else if (k === ' ' && active) togglePause(active);
  else if (k === 'arrowright' || k === 'l') seekBy(5);
  else if (k === 'arrowleft' || k === 'h') seekBy(-5);
  else if (k === 'm') toggleSound();
  else if (k === 'f') setImmersive(!immersive);
  else if (k === '/') openSearch();
  else if (k === 'escape' && immersive) setImmersive(false);
  else return;
  e.preventDefault();
});


// ---------- filters sheet ----------
const REL_LABEL = { new: 'New', year: 'Past year', upcoming: 'Coming soon', any: 'All years' };
let draft = null;

function updateFilterLabel() {
  const SORT_LABEL = { random: 'Surprise', popular: 'Popular', oldest: 'Oldest first', newest: 'Newest first', trailer: 'New trailers', rated: 'Top rated' };
  let t = REL_LABEL[filters.release] || 'New';
  const kinds = filters.kinds || ['movie'];
  if (filters.release === 'range') { const [f, to] = yearRange(); t = f === to ? String(f) : `${f}–${to}`; }
  if (SORT_LABEL[filters.sort]) t += ' · ' + SORT_LABEL[filters.sort];
  if (filters.genres.length === 1) t += ' · ' + (genreName(filters.genres[0]) || '');
  else if (filters.genres.length > 1) t += ' · ' + filters.genres.length + ' genres';
  if (kinds.includes('tv')) t = (kinds.includes('movie') ? '🎬📺 ' : '📺 ') + t;
  $('#filterLabel').textContent = t;
}
function paintSheet() {
  document.querySelectorAll('#windowSeg button').forEach((b) => b.classList.toggle('on', +b.dataset.w === draft.windowDays));
  document.querySelectorAll('#sortSeg button').forEach((b) => b.classList.toggle('on', b.dataset.s === (draft.sort || 'rec')));
  document.querySelectorAll('#releaseSeg button').forEach((b) => b.classList.toggle('on', b.dataset.r === draft.release));
  $('#yearsBox').classList.toggle('hidden', draft.release !== 'range');
  $('#yearFrom').value = draft.yearFrom; $('#yearTo').value = draft.yearTo;
  const lo = Math.min(draft.yearFrom, draft.yearTo), hi = Math.max(draft.yearFrom, draft.yearTo);
  document.querySelectorAll('#yearPresets button').forEach((b) => b.classList.toggle('on', +b.dataset.from === lo && +b.dataset.to === hi));
  document.querySelectorAll('#langSeg button').forEach((b) => b.classList.toggle('on', b.dataset.lang === (draft.lang || '')));
  document.querySelectorAll('#kindSeg button').forEach((b) => b.classList.toggle('on', draft.kinds.includes(b.dataset.k)));
  // only show genres that apply to what's being shown
  $('#genreChips').innerHTML = genres.filter((g) => (g.kinds || ['movie']).some((k) => draft.kinds.includes(k))).map((g) => `<button data-g="${g.id}" class="${draft.genres.includes(g.id) ? 'on' : ''}">${esc(g.name)}</button>`).join('');
  $('#hideWatched').checked = draft.hideWatched;
}
$('#btnFilters').onclick = () => { draft = JSON.parse(JSON.stringify(filters)); paintSheet();
  $('#regionSel').value = region; paintCinema(region, cinema.chain); $('#placeInput').value = cinema.place; $('#filterSheet').classList.remove('hidden'); };
$('#windowSeg').onclick = (e) => { const b = e.target.closest('button'); if (b) { draft.windowDays = +b.dataset.w; paintSheet(); } };
$('#kindSeg').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const k = b.dataset.k, on = draft.kinds.includes(k);
  if (on && draft.kinds.length === 1) return; // keep at least one ticked
  draft.kinds = on ? draft.kinds.filter((x) => x !== k) : [...draft.kinds, k];
  // drop selected genres that no longer apply to anything shown
  draft.genres = draft.genres.filter((id) => !genres.length || genreKinds(id).some((x) => draft.kinds.includes(x)));
  paintSheet();
};
$('#sortSeg').onclick = (e) => { const b = e.target.closest('button'); if (b) { draft.sort = b.dataset.s; paintSheet(); } };
// Year range: two dropdowns plus one-tap presets
(function setupYears() {
  const thisYear = new Date().getFullYear();
  const opts = Array.from({ length: thisYear - 1919 }, (_, i) => thisYear - i).map((y) => `<option value="${y}">${y}</option>`).join('');
  $('#yearFrom').innerHTML = opts; $('#yearTo').innerHTML = opts;
  const presets = [['This year', thisYear, thisYear], ['Last 2 years', thisYear - 1, thisYear], ['Last 5 years', thisYear - 4, thisYear],
    ['2020s', 2020, Math.min(2029, thisYear)], ['2010s', 2010, 2019], ['2000s', 2000, 2009], ['1990s', 1990, 1999], ['1980s', 1980, 1989]];
  $('#yearPresets').innerHTML = presets.map(([l, f, t]) => `<button data-from="${f}" data-to="${t}">${l}</button>`).join('');
})();
$('#yearPresets').onclick = (e) => { const b = e.target.closest('button'); if (b) { draft.yearFrom = +b.dataset.from; draft.yearTo = +b.dataset.to; paintSheet(); } };
$('#yearFrom').onchange = (e) => { draft.yearFrom = +e.target.value; paintSheet(); };
$('#yearTo').onchange = (e) => { draft.yearTo = +e.target.value; paintSheet(); };
$('#releaseSeg').onclick = (e) => { const b = e.target.closest('button'); if (b) { draft.release = b.dataset.r; paintSheet(); } };
$('#langSeg').onclick = (e) => { const b = e.target.closest('button'); if (b) { draft.lang = b.dataset.lang; paintSheet(); } };
$('#genreChips').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const id = +b.dataset.g;
  draft.genres = draft.genres.includes(id) ? draft.genres.filter((x) => x !== id) : [...draft.genres, id];
  paintSheet();
};
$('#hideWatched').onchange = (e) => { draft.hideWatched = e.target.checked; };
$('#applyFilters').onclick = () => {
  filters = draft; LS.set('filters', filters);
  region = $('#regionSel').value; LS.set('region', region);
  cinema = { chain: $('#chainSel').value === '__other' ? '' : $('#chainSel').value, place: $('#placeInput').value.trim().slice(0, 60) };
  LS.set('cinema', cinema);
  $('#filterSheet').classList.add('hidden');
  resetFeed();
};
// Optional, off by default: trim YouTube's title bar and logo off the player (see .trim-yt in style.css)
let trimYT = LS.get('trimYT', false);
document.body.classList.toggle('trim-yt', trimYT);
$('#trimYT').checked = trimYT;
$('#trimYT').onchange = (e) => { trimYT = e.target.checked; LS.set('trimYT', trimYT); document.body.classList.toggle('trim-yt', trimYT); };
$('#resetTaste').onclick = () => { if (confirm('Forget what you like and start fresh?')) { taste = {}; disliked = {}; LS.del('taste'); LS.del('disliked'); resetFeed(); $('#filterSheet').classList.add('hidden'); } };
$('#clearHistory').onclick = () => { if (confirm('Clear your watched list?')) { history = {}; views = {}; countedThisSession.clear(); LS.del('history'); LS.set('views', views); resetFeed(); $('#filterSheet').classList.add('hidden'); } };
// Country + cinema live in the filter sheet and take effect on Apply, like the other filters.
$('#regionSel').innerHTML = Object.entries(REGIONS).map(([c, n]) => `<option value="${c}">${flag(c)} ${n}</option>`).join('');
function paintCinema(rg, chain) {
  const list = CHAINS[rg] || [];
  const opts = ['', ...list, ...(chain && !list.includes(chain) ? [chain] : [])];
  $('#chainSel').innerHTML = opts.map((c) => `<option value="${esc(c)}">${c ? esc(c) : 'Any cinema near me'}</option>`).join('') +
    '<option value="__other">Other (type it below)…</option>';
  $('#chainSel').value = chain || '';
}
$('#regionSel').onchange = (e) => paintCinema(e.target.value, '');
$('#chainSel').onchange = (e) => { if (e.target.value === '__other') { $('#chainSel').value = ''; $('#placeInput').focus(); } };
$('#changeKey').onclick = () => { $('#filterSheet').classList.add('hidden'); showSetup(); };

// ---------- saved / watched sheet ----------
let listMode = 'liked';
// ---------- open any film's trailer in the feed (search results, watchlist) ----------
// Fetches the film, puts its card right after the one you're on (or jumps to it if it's already in the feed)
// and scrolls there, so it plays like any other trailer. Swiping on carries on with the normal feed.
async function showTitle(uid) {
  uid = String(uid); if (!uidOk(uid)) return;
  const kind = uid.startsWith('tv') ? 'tv' : 'movie', id = +uid.replace('tv', '');
  const existing = feed.querySelector(`.card[data-id="${uid}"]`);
  if (existing) { existing.scrollIntoView({ behavior: 'smooth' }); return; }
  status('Loading trailer…');
  try {
    const v = await fetchDetails(kind, id);
    const m = withDetails(normalize({ ...v, genre_ids: (v.genres || []).map((g) => g.id) }, kind), v);
    if (!m) { status('Sorry, there’s no trailer for “' + (v.title || v.name || 'that title') + '” yet.'); setTimeout(() => status(''), 3500); return; }
    seen.add(uid);
    feed.querySelector('.empty')?.remove();
    const el = renderCard(m, active);
    status('');
    requestAnimationFrame(() => el.scrollIntoView({ behavior: 'smooth' }));
  } catch (e) {
    status("Couldn't load that trailer. Check your connection and try again."); setTimeout(() => status(''), 3500);
  }
}

// ---------- search ----------
let searchTimer = 0, searchSeq = 0;
function openSearch() {
  $('#searchSheet').classList.remove('hidden');
  setTimeout(() => $('#searchInput').focus(), 50);
}
async function runSearch() {
  const q = $('#searchInput').value.trim();
  const seq = ++searchSeq;
  if (q.length < 2) { $('#searchResults').innerHTML = '<div class="none">Type a film or TV show’s name to find its trailer.</div>'; return; }
  $('#searchResults').innerHTML = '<div class="none">Searching…</div>';
  try {
    const data = await tmdb('/search/multi', { query: q.slice(0, 100), language: 'en-US', include_adult: 'false', page: 1 });
    if (seq !== searchSeq) return; // a newer search has started
    const rs = (data.results || []).filter((x) => x.media_type === 'movie' || x.media_type === 'tv').slice(0, 20)
      .map((x) => ({ ...normalize(x, x.media_type), poster: x.poster_path })).map((x) => ({ ...x, uid: uidOf(x) }));
    $('#searchResults').innerHTML = rs.length ? rs.map((x) => `
      <div class="row" data-open="${esc(x.uid)}" role="button" tabindex="0" aria-label="Play trailer for ${esc(x.title)}">
        ${img('w92', x.poster) ? `<img src="${img('w92', x.poster)}" alt="" loading="lazy">` : '<div class="noimg"></div>'}
        <div><div class="t">${esc(x.title)}</div><div class="s">${x.kind === 'tv' ? '📺 TV series · ' : '🎬 '}${esc((x.release_date || '').slice(0, 4) || 'Year unknown')}${liked[x.uid] ? ' · ♥ In your watchlist' : ''}</div></div>
        <div class="row-btns"><span class="play">▶</span></div>
      </div>`).join('') : `<div class="none">No films found for “${esc(q)}”.</div>`;
  } catch {
    if (seq === searchSeq) $('#searchResults').innerHTML = '<div class="none">Search isn’t available right now. Try again in a moment.</div>';
  }
}
$('#btnSearch').onclick = openSearch;
$('#searchInput').oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 350); };
$('#searchInput').onkeydown = (e) => { if (e.key === 'Enter') { clearTimeout(searchTimer); runSearch(); $('#searchInput').blur(); } };
$('#searchResults').onclick = (e) => {
  const row = e.target.closest('[data-open]'); if (!row) return;
  $('#searchSheet').classList.add('hidden');
  showTitle(row.dataset.open);
};
$('#searchResults').onkeydown = (e) => { if (e.key === 'Enter' && e.target.dataset.open) e.target.click(); };

function paintList() {
  document.querySelectorAll('#listSeg button').forEach((b) => b.classList.toggle('on', b.dataset.l === listMode));
  const today = ymd(new Date());
  const when = (x) => x.calDate || (x.date > today ? x.date : null);
  let src;
  const q = ($('#listSearch').value || '').trim().toLowerCase();
  if (listMode === 'soon') src = Object.values(liked).filter((x) => when(x) && when(x) > today).sort((a, b) => when(a).localeCompare(when(b)));
  else src = Object.values(listMode === 'liked' ? liked : history).sort((a, b) => b.t - a.t);
  if (q) src = src.filter((x) => String(x.title).toLowerCase().includes(q));
  const empty = q ? 'Nothing in this list matches “' + esc(q) + '”.' : { liked: 'Tap ♥ Save on a trailer, or find a film with 🔍, to add it here.', soon: 'Saved movies that aren\'t out yet show here, soonest first.', watched: 'Trailers you watch for 15s+ show up here.' }[listMode];
  $('#listBody').innerHTML = src.length ? src.map((x) => `
    <div class="row" data-open="${esc(keyOf(x))}" role="button" tabindex="0" aria-label="Play trailer for ${esc(x.title)}">
      ${img('w92', x.poster) ? `<img src="${img('w92', x.poster)}" alt="" loading="lazy">` : '<div class="noimg"></div>'}
      <div><div class="t">${esc(x.title)}</div><div class="s">${x.kind === 'tv' ? '📺 ' : ''}${esc(x.relText || (x.date ? fmtDate(x.date) : ''))}${listMode === 'soon' ? ' · in ' + daysFrom(when(x)) + ' days' : ''}</div></div>
      <div class="row-btns">
        ${when(x) && when(x) > today ? `<button data-cal="${esc(keyOf(x))}" aria-label="Add to calendar">📅</button>` : ''}
        <span class="play">▶</span>
      </div>
    </div>`).join('') : `<div class="none">${empty}</div>`;
}
$('#listBody').onclick = (e) => {
  const b = e.target.closest('[data-cal]');
  if (b) {
    const x = liked[b.dataset.cal] || history[b.dataset.cal]; if (!x) return;
    return openCal({ id: keyOf(x), kind: x.kind, title: x.title, key: x.key, calDate: x.calDate || x.date, calKind: x.calKind || 'release' });
  }
  const row = e.target.closest('[data-open]');
  if (row) { $('#savedSheet').classList.add('hidden'); showTitle(row.dataset.open); }
};
$('#listBody').onkeydown = (e) => { if (e.key === 'Enter' && e.target.dataset.open) e.target.click(); };
$('#listSearch').oninput = () => paintList();
$('#btnSaved').onclick = () => { $('#listSearch').value = ''; paintList(); $('#savedSheet').classList.remove('hidden'); };
$('#listSeg').onclick = (e) => { const b = e.target.closest('button'); if (b) { listMode = b.dataset.l; paintList(); } };

// close buttons + tap outside
document.querySelectorAll('[data-close]').forEach((b) => (b.onclick = () => $('#' + b.dataset.close).classList.add('hidden')));
document.querySelectorAll('.sheet').forEach((s) => s.addEventListener('click', (e) => { if (e.target === s) s.classList.add('hidden'); }));

// ---------- boot ----------
(async function boot() {
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  updateFilterLabel();
  if (SHARED) $('#changeKey').classList.add('hidden');
  if (!ready()) return showSetup();
  if (!genres.length) {
    try { await loadGenres(); }
    catch (e) { if (e.status === 401 && !SHARED) return showSetup('Your TMDB key stopped working — paste it again.'); }
  }
  resetFeed();
})();
