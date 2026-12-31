// Readable module source; build:songs bundles the manifest for one startup request.
import { songs as addedSongs } from './songs.js';
import {normalizeSearch, createSongSearch} from './search.js';
import {createPlaylistPreferences} from './preferences.js';
import {createMultiDeviceSync} from './multi-sync.js';
let songs = [...addedSongs];
let preferenceStorage;
try { preferenceStorage = localStorage; } catch {}
const preferences = createPlaylistPreferences(addedSongs.map(song => song.file), preferenceStorage);
// AAC-LC copies have no large embedded artwork and their index is at the start.
const STREAM_REVISION = '19b09a220ce1'; // updated by build:songs
const qualityControl = document.querySelector('#audio-quality');
let audioQuality = preferences.get().quality;
qualityControl.value = audioQuality;
const originalAudioRevisions = new Map([['jiang-nan-dj-lin-jun-jie.m4a', 'faststart1'], ['qing-ge-dj-liang-jing-ru.m4a', 'faststart1']]);
const audioPath = song => audioQuality === 'original' ? `${song.file}${originalAudioRevisions.has(song.file) ? `?v=${originalAudioRevisions.get(song.file)}` : ''}` : `streams/${song.file.replace(/\.(?:mp3|m4a)$/i, '.m4a')}?v=${STREAM_REVISION}`;

// 同播全量 Blob 缓存：先完整下载整首歌到内存生成 ObjectURL 再播放，避免播放中途流式缓冲抖动；最多保留 2 首并自动释放旧 URL
const syncBlobCache = new Map();
const syncBlobPending = new Map();
let syncBlobStatus = 'idle';

function getCachedSyncBlobUrl(song) {
  if (!song) return null;
  const key = audioPath(song);
  return syncBlobCache.get(key) || null;
}

async function ensureSyncBlob(song) {
  if (!song) return null;
  const key = audioPath(song);
  if (syncBlobCache.has(key)) {
    syncBlobStatus = 'cached';
    return syncBlobCache.get(key);
  }
  if (syncBlobPending.has(key)) return syncBlobPending.get(key);
  const t0 = performance.now();
  syncBlobStatus = 'downloading';
  multiSync?.recordCustomEvent?.('blob_fetch_start', { file: song.file, quality: audioQuality });
  const task = fetch(key, { cache: 'force-cache' })
    .then(res => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.blob();
    })
    .then(blob => {
      const url = URL.createObjectURL(blob);
      syncBlobCache.set(key, url);
      while (syncBlobCache.size > 2) {
        const oldestKey = syncBlobCache.keys().next().value;
        const oldestUrl = syncBlobCache.get(oldestKey);
        syncBlobCache.delete(oldestKey);
        try { URL.revokeObjectURL(oldestUrl); } catch {}
      }
      syncBlobStatus = 'ready';
      multiSync?.recordCustomEvent?.('blob_fetch_done', {
        file: song.file,
        bytes: blob.size,
        ms: Math.round(performance.now() - t0),
        ok: true,
      });
      return url;
    })
    .catch(err => {
      syncBlobStatus = 'fallback';
      multiSync?.recordError?.('blob_fetch', err, { file: song.file });
      return null;
    })
    .finally(() => {
      syncBlobPending.delete(key);
    });
  syncBlobPending.set(key, task);
  return task;
}

const playbackSong = song => ({
  ...song,
  repeatOne: preferences.get().repeatOne,
  startAt: preferences.get().file === song.file ? preferences.get().position : 0,
  liveStartAt: dur => {
    const live = multiSync?.isActive() ? multiSync.getLivePosition(song.file, dur) : null;
    return Number.isFinite(live) ? live + 1.05 : null;
  },
  audioFile: (multiSync?.isActive() && getCachedSyncBlobUrl(song)) || audioPath(song),
  detailsFile: `details/${song.file.replace(/\.(?:mp3|m4a)$/i, '.json')}?v=${STREAM_REVISION}`,
});

// Manifest order records addition order, including older entries without timestamps.
const additionOrder = new Map(addedSongs.map((song, index) => [song.file, index]));
const pinyinCollator = new Intl.Collator('zh-Hans-CN-u-co-pinyin', { numeric: true, sensitivity: 'base' });

// 复用浏览器的拼音排序规则；中文以音节边界分类，英文直接取首字母。
const alphabet = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ', '#'];
const pinyinBoundaries = [
  ['A','阿'], ['B','八'], ['C','擦'], ['D','搭'], ['E','蛾'], ['F','发'],
  ['G','噶'], ['H','哈'], ['J','击'], ['K','喀'], ['L','垃'], ['M','妈'],
  ['N','拿'], ['O','哦'], ['P','啪'], ['Q','七'], ['R','然'], ['S','撒'],
  ['T','塌'], ['W','挖'], ['X','昔'], ['Y','压'], ['Z','匝'],
];
const songName = song => song.title.split('—')[0].trim();
function initialFor(song) {
  const title = songName(song).normalize('NFKC').replace(/^[\p{P}\p{S}\p{Z}]+/u, '');
  const first = [...title][0] || '';
  const latin = first.normalize('NFD').replace(/\p{M}/gu, '');
  if (/^[a-z]$/i.test(latin)) return latin.toUpperCase();
  if (/\p{Script=Han}/u.test(first)) {
    for (let index = pinyinBoundaries.length - 1; index >= 0; index--) {
      if (pinyinCollator.compare(first, pinyinBoundaries[index][1]) >= 0) return pinyinBoundaries[index][0];
    }
  }
  return '#';
}
const initials = new Map(addedSongs.map(song => [song.file, initialFor(song)]));
const groupOrder = song => alphabet.indexOf(initials.get(song.file));
let sortMode = 'added';
let alphabetNav = null;
let draggingPointer = null;
let draggedLetter = '';
let dragBounds = null;
let letterNavigation = null;
const alphabetButtons = new Map();
function markLetter(letter) {
  for (const [key, button] of alphabetButtons) button.setAttribute('aria-pressed', String(key === letter));
}
function syncAlphabet(listTop, stride) {
  if (!alphabetNav) return;
  // A gesture owns the selection. Scroll/render callbacks must not replace the
  // letter under the finger with the group currently passing the viewport edge.
  if (draggingPointer !== null) {
    if (draggedLetter) markLetter(draggedLetter);
    return;
  }
  // A programmatic scroll can be delivered after touchend in a mobile webview.
  // Retain the requested selection until that scroll has settled, or the user
  // starts a different scroll/search/sort action.
  if (letterNavigation && performance.now() < letterNavigation.until) {
    markLetter(letterNavigation.letter);
    if (Math.abs(scrollPosition().top - letterNavigation.top) < 2) letterNavigation = null;
    return;
  }
  letterNavigation = null;
  const edge = flowLayout.matches ? scrollViewport.getBoundingClientRect().top + 8 : 266;
  const position = scrollPosition();
  const atBottom = position.top + position.height >= position.scrollHeight - 2;
  let first = atBottom ? songs.length - 1 : Math.max(0, Math.min(songs.length - 1, Math.floor((edge - listTop + 1) / stride)));
  if (flowLayout.matches && !atBottom && cards.size) {
    let lo=0, hi=songs.length-1;
    while(lo<hi) {const mid=Math.floor((lo+hi+1)/2); const card=cards.get(mid); if (card && card.getBoundingClientRect().top<=edge+2) lo=mid; else hi=mid-1;}
    first=lo;
  }
  markLetter(sortMode === 'pinyin' ? initials.get(songs[first]?.file) : '');
}


const list = document.querySelector('#songs');
const cards = new Map();
const flowLayout = matchMedia('(max-width: 1000px)');
const scrollViewport = document.querySelector('#playlist-viewport');
let searchScrollFrame = 0;
let rowsNeedLayout = true;
let lastFlow = null;
let lastStride = 0;
let matchedCard = null;
let activeIndex = -1;
let scheduled = false;
let searchIndex = -1;
let previousQuery = "";
let matchCursor = -1;
let desktopPlayer = null;
let desktopModule = null;
let selectionRevision = 0;
let desktopState = 'idle';
let currentCard = null;
let mobileRepeat = preferences.get().repeatOne;
let multiSync = null;

// A round uses stable source filenames, independent of display order.
class ShuffleQueue {
  constructor(ids) { this.ids = [...ids]; this.enabled = false; this.pending = []; this.seen = new Set(); this.history = []; this.cursor = -1; }
  randomBelow(n) { const limit = Math.floor(0x100000000 / n) * n, v = new Uint32Array(1); do { crypto.getRandomValues(v); } while (v[0] >= limit); return v[0] % n; }
  round(last) { this.pending = [...this.ids]; for (let i=this.pending.length-1;i>0;i--) { const j=this.randomBelow(i+1); [this.pending[i],this.pending[j]]=[this.pending[j],this.pending[i]]; } if (this.pending.length>1 && this.pending[0]===last) { const j=1+this.randomBelow(this.pending.length-1); [this.pending[0],this.pending[j]]=[this.pending[j],this.pending[0]]; } this.seen.clear(); }
  enable(current) { this.enabled=true; this.history=[]; this.cursor=-1; this.round(null); if (current) this.choose(current); }
  choose(id, history=true) { if (!this.enabled || !this.ids.includes(id)) return; if (!this.seen.has(id)) {this.seen.add(id); this.pending=this.pending.filter(x=>x!==id);} if (history && this.history[this.cursor]!==id) {this.history=this.history.slice(0,this.cursor+1);this.history.push(id);this.cursor=this.history.length-1;} }
  peek(current) {
    if (this.cursor < this.history.length - 1) return this.history[this.cursor + 1];
    if (!this.pending.length) this.round(current);
    return this.pending[0];
  }
  next(current, restart=false) { if (!this.ids.length) return null; if(this.cursor<this.history.length-1) return this.history[++this.cursor]; if (!this.pending.length) { if(!restart) return null; this.round(current); } const id=this.pending.shift(); this.choose(id); return id; }
  previous() { return this.cursor>0 ? this.history[--this.cursor] : null; }
}
const shuffle = new ShuffleQueue(addedSongs.map(song => song.file));
let shuffleEnabled = false;
function updateShuffleButtons() { document.querySelectorAll('.shuffle-button').forEach(b=>b.setAttribute('aria-pressed', String(shuffleEnabled))); desktopPlayer?.setShuffle?.(shuffleEnabled); }
function setRepeatOneState(enabled) {
  mobileRepeat = Boolean(enabled);
  document.querySelector('#idle-btn-repeat')?.setAttribute('aria-pressed', String(mobileRepeat));
  desktopPlayer?.setRepeatOne?.(mobileRepeat);
  refreshMobileControls();
}
function toggleShuffle() {
  shuffleEnabled = !shuffleEnabled;
  const patch = {shuffle:shuffleEnabled};
  if (shuffleEnabled) {
    shuffle.enable(songs[activeIndex]?.file);
    if (mobileRepeat || preferences.get().repeatOne) {
      patch.repeatOne = false;
      setRepeatOneState(false);
    } else {
      patch.repeatOne = false;
    }
  } else shuffle.enabled = false;
  preferences.update(patch);
  updateShuffleButtons();
  refreshMobileControls();
}
function navigateTrack(direction, automatic=false) {
  const current=songs[activeIndex]?.file; let target;
  if (shuffleEnabled) target=direction<0 ? shuffle.previous() : shuffle.next(current, flowLayout.matches || !automatic);
  else if (songs.length && (!automatic || activeIndex+1<songs.length)) target=songs[(activeIndex+direction+songs.length)%songs.length]?.file;
  if (!target) return;
  const song=addedSongs.find(s=>s.file===target); if (!song) return;
  if (flowLayout.matches) selectMobileSong(song);
  else selectDesktopSong(song,{navigation:true});
}

function rememberSelection(song) {
  if (preferences.get().file !== song.file) preferences.update({file: song.file, position: 0});
}
function rememberDesktopPreferences(detail) {
  if (detail.file !== null && detail.file !== preferences.get().file) return;
  const prevRepeatOne = Boolean(preferences.get().repeatOne);
  const isPositionSave = detail.file !== null && Number.isFinite(detail.position);
  const patch = {};
  if (typeof detail.repeatOne === 'boolean') {
    patch.repeatOne = detail.repeatOne;
    if (detail.repeatOne) {
      patch.shuffle = false;
      if (shuffleEnabled) {
        shuffleEnabled = false;
        shuffle.enabled = false;
        updateShuffleButtons();
      }
    }
  }
  if (isPositionSave) patch.position = detail.position;
  preferences.update(patch);
  mobileRepeat = preferences.get().repeatOne;
  document.querySelector('#idle-btn-repeat')?.setAttribute('aria-pressed', String(mobileRepeat));
  refreshMobileControls();
  if (!isPositionSave && typeof detail.repeatOne === 'boolean' && detail.repeatOne !== prevRepeatOne) {
    multiSync?.notifyLocalAction('repeat');
  }
}
function flushPreferences() {
  preferences.update({query: document.querySelector('#song-query').value, sort: sortMode});
  if (flowLayout.matches) saveMobilePosition(true);
  else desktopPlayer?.save();
}
addEventListener('pagehide', flushPreferences);
document.addEventListener('visibilitychange', () => { if (document.hidden) flushPreferences(); });
function updateDesktopState({file, state, message, resetMedia}) {
  if (flowLayout.matches || songs[activeIndex]?.file !== file) return;
  desktopState = state;
  if (resetMedia) releaseDesktopAudio();
  const playing = ['playing','preparing','spinningUp','movingArm','loweringStylus','loading'].includes(state);
  for (const card of [cards.get(activeIndex), currentCard]) {
    const button = card?.querySelector('.load-play');
    if (!button) continue;
    button.querySelector('.play-triangle').textContent = playing ? 'Ⅱ' : '▶';
    button.querySelector('.play-time').textContent = state === 'error' ? '重试' : state === 'loading' ? '加载中' : playing ? '暂停' : '播放';
    button.setAttribute('aria-label', `${state === 'error' ? '重试播放' : playing ? '暂停' : '播放'} ${songs[activeIndex].title}`);
    button.setAttribute('aria-pressed', String(playing));
    button.title = message || button.getAttribute('aria-label');
  }
  if (state === 'playing' || state === 'paused') multiSync?.notifyLocalAction('state');
}
function releaseDesktopAudio() {
  window.__favoriteVinylAudioContext?.close().catch(() => {});
  delete window.__favoriteVinylAudioContext;
  window.__favoriteVinylAudio?.pause(); window.__favoriteVinylAudio?.remove();
  delete window.__favoriteVinylAudio;
}
function unlockDesktopAudio() {
  // WebKit needs AudioContext.resume inside the original page click, before
  // the lazy module/iframe or selected file has finished loading.
  if (!window.__favoriteVinylAudio) {
    const audio = document.createElement('audio');
    audio.hidden = true; audio.preload = 'none'; audio.dataset.vinylWarm = 'true';
    audio.src = 'data:audio/wav;base64,UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YSADAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==';
    window.__favoriteVinylAudio = audio; document.body.append(audio);
    // A short, genuinely silent local WAV unlocks this same media element.
    audio.play().then(() => {
      if (audio.dataset.vinylWarm === 'true') {audio.pause();audio.removeAttribute('src');audio.load();}
    }).catch(() => {});
  }
  const Context = window.AudioContext || window.webkitAudioContext;
  if (!Context) return;
  try {
    window.__favoriteVinylAudioContext ||= new Context();
    window.__favoriteVinylAudioContext.resume().catch(() => {});
  } catch { /* The player's controls expose a retry if audio is unavailable. */ }
}
async function selectDesktopSong(song, {restore = false, navigation = false, fromSync = false} = {}) {
  if (!restore && !navigation && !fromSync) shuffle.choose(song.file);
  rememberSelection(song);
  if (!restore && !desktopPlayer && !fromSync) unlockDesktopAudio();
  // Start buffering the selected audio while the renderer is downloading.
  if (!desktopPlayer && !restore && window.__favoriteVinylAudio) {
    const audio = window.__favoriteVinylAudio;
    delete audio.dataset.vinylWarm;
    const url = new URL(audioPath(song), location.href).href;
    if (audio.dataset.prebufferSrc !== url) {
      audio.muted = true; audio.src = url; audio.preload = 'auto';
      audio.dataset.prebufferSrc = url; audio.load();
    }
  }
  const revision = ++selectionRevision;
  const same = songs[activeIndex]?.file === song.file;
  activeIndex = songs.indexOf(song);
  if (!same || restore) desktopState = restore ? 'paused' : 'loading';
  document.body.classList.add('vinyl-selected');
  cancelAnimationFrame(searchScrollFrame); letterNavigation = null;
  render();
  if (!restore && !fromSync) multiSync?.notifyLocalAction('track-manual');
  try {
    if (desktopPlayer) { desktopPlayer.select(playbackSong(song), {autoplay: !restore}); return; }
    desktopModule ||= import('./vinyl-desktop.js?v=07a6a65cd0bf');
    let loadTimer;
    const {createVinylPlayer} = await Promise.race([desktopModule, new Promise((_, reject) => {
      loadTimer = setTimeout(() => reject(Error('播放器加载超时，请重试')), 30000);
    })]).finally(() => clearTimeout(loadTimer));
    if (revision !== selectionRevision || flowLayout.matches) return;
    desktopPlayer ||= createVinylPlayer({
      onState: updateDesktopState,
      onPreferences: rememberDesktopPreferences,
      onMultiSync: () => handleSyncBarButtonClick(),
      onSeeked: () => multiSync?.notifyLocalAction('seek'),
      onMediaDiag: detail => multiSync?.recordMediaEvent?.(detail.type, detail),
      onNavigate: direction => {
        if (direction === 'shuffle') toggleShuffle();
        else if (direction === 'ended') navigateTrack(1, true);
        else navigateTrack(direction);
      },
    });
    desktopPlayer.setShuffle(shuffleEnabled);
    desktopPlayer.setRepeatOne(mobileRepeat);
    if (multiSync) desktopPlayer.setMultiSync({active: multiSync.isActive(), devices: 1});
    desktopPlayer.select(playbackSong(song), {autoplay: !restore});
  } catch (error) {
    desktopModule = null;
    if (revision === selectionRevision) updateDesktopState({file:song.file,state:'error',message:'播放器加载失败，请重试',resetMedia:true});
  }
}
flowLayout.addEventListener('change', () => {
  stopMobileWatchdog();
  saveMobilePosition(true);
  if (mobileSong && 'mediaSession' in navigator) {
    try { navigator.mediaSession.playbackState = 'none'; } catch {}
    for (const action of ['play','pause','stop','nexttrack','previoustrack','seekto','seekbackward','seekforward']) {
      try { navigator.mediaSession.setActionHandler(action, null); } catch {}
    }
  }
  mobileSong = null;
  ++mobileRequest;
  pendingSeek = 0;
  media.pause(); media.removeAttribute('src'); media.load();
  nowLabel.textContent = '未选择歌曲';
  nextLabel.textContent = '点选歌曲或开启多设备同播';
  desktopPlayer?.save();
  selectionRevision++;
  desktopPlayer?.destroy(); desktopPlayer = null;
  releaseDesktopAudio();
  for (const card of cards.values()) card.remove();
  cards.clear(); activeIndex = -1; rowsNeedLayout = true;
  currentCard?.remove(); currentCard = null;
  document.body.classList.remove('vinyl-selected');
  render(); restoreSavedSelection();
});

function scrollPosition() {
  return flowLayout.matches
    ? { top: scrollViewport.scrollTop, height: scrollViewport.clientHeight, scrollHeight: scrollViewport.scrollHeight }
    : { top: scrollY, height: innerHeight, scrollHeight: document.documentElement.scrollHeight };
}
function scrollPlaylist(top, behavior = 'auto') {
  (flowLayout.matches ? scrollViewport : window).scrollTo({ top, behavior });
}
function listContentTop() {
  let top = 0;
  for (let node = list; node && node !== scrollViewport; node = node.offsetParent) top += node.offsetTop;
  return top;
}

function dimensions() {
  const styles = getComputedStyle(list);
  return {
    height: parseFloat(styles.getPropertyValue('--card-height')),
    gap: parseFloat(styles.getPropertyValue('--card-gap')),
  };
}

const dock = document.querySelector('#mobile-deck');
const media = dock.querySelector('audio');
const nowLabel = dock.querySelector('.mobile-now');
const nextLabel = dock.querySelector('.mobile-up-next');
const repeatButton = dock.querySelector('[data-mode="repeat"]');
const volumeControl = dock.querySelector('.mobile-volume');
const retryButton = dock.querySelector('.mobile-retry');
let mobileSong = null;
let pendingSeek = 0;
let lastPositionSave = 0;
let mobileRequest = 0;
let volumeContext, gain, connectingVolume;
const isiOS = /iP(ad|hone|od)/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function refreshMobileControls() {
  repeatButton.setAttribute('aria-pressed', String(mobileRepeat));
  document.querySelector('#idle-btn-repeat')?.setAttribute('aria-pressed', String(mobileRepeat));
  if (!mobileSong) return;
  media.loop = mobileRepeat;
  const id = shuffleEnabled ? shuffle.peek(mobileSong.file) : null;
  const next = mobileRepeat ? mobileSong : shuffleEnabled
    ? addedSongs[additionOrder.get(id)] : songs[activeIndex + 1];
  nextLabel.textContent = mobileRepeat ? '单曲循环 · ' + mobileSong.title
    : next ? '下一首 · ' + next.title : '已是最后一首';
}

function saveMobilePosition(force) {
  if (!mobileSong || preferences.get().file !== mobileSong.file || pendingSeek || media.readyState < 1) return;
  if (force || performance.now() - lastPositionSave >= 5000) {
    lastPositionSave = performance.now();
    preferences.update({position: media.ended ? 0 : media.currentTime});
  }
}
function syncMobileRow() {
  if (!mobileSong) return;
  const button = cards.get(activeIndex)?.querySelector('.load-play');
  if (!button) return;
  const playing = !media.paused && !media.ended;
  button.querySelector('.play-triangle').textContent = playing ? 'Ⅱ' : '▶';
  button.querySelector('.play-time').textContent = playing ? '暂停' : '播放';
  button.setAttribute('aria-label', (playing ? '暂停 ' : '播放 ') + mobileSong.title);
  button.setAttribute('aria-pressed', String(playing));
}
function bindMobileMediaSession() {
  if (!mobileSong || !('mediaSession' in navigator)) return;
  const actions = [
    ['play', playMobile],
    ['pause', () => media.pause()],
    ['previoustrack', () => navigateTrack(-1)],
    ['nexttrack', () => navigateTrack(1)],
    ['seekto', details => { if (details && Number.isFinite(details.seekTime)) seekMobileTo(details.seekTime); }],
    ['seekbackward', null],
    ['seekforward', null],
  ];
  for (const [action, handler] of actions) {
    try {
      if (handler) navigator.mediaSession.setActionHandler(action, null);
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {}
  }
}
let mobileWatchdogTimer = 0;
let mobileLastTime = 0;
let mobileLastAdvance = 0;
let mobileLastTick = 0;
let mobileStallRetries = 0;
let mobileLastRetryAt = -Infinity;

function stopMobileWatchdog() {
  if (mobileWatchdogTimer) { clearInterval(mobileWatchdogTimer); mobileWatchdogTimer = 0; }
}
function startMobileWatchdog() {
  if (mobileWatchdogTimer) return;
  mobileLastTime = media.currentTime || 0;
  mobileLastAdvance = mobileLastTick = performance.now();
  mobileWatchdogTimer = setInterval(() => {
    if (!flowLayout.matches || !mobileSong || media.paused || media.ended) {
      stopMobileWatchdog();
      return;
    }
    const now = performance.now();
    const suspended = now - mobileLastTick > 3000;
    mobileLastTick = now;
    if (document.hidden || suspended) {
      mobileLastAdvance = now;
      mobileLastTime = media.currentTime || 0;
      return;
    }
    if (media.currentTime !== mobileLastTime) {
      mobileLastTime = media.currentTime;
      mobileLastAdvance = now;
      mobileStallRetries = 0;
      return;
    }
    const stalledMs = now - mobileLastAdvance;
    if (stalledMs >= 1500 && volumeContext && volumeContext.state !== 'running' && volumeContext.state !== 'closed') {
      volumeContext.resume().catch(() => {});
    }
    if (stalledMs >= 5500 && mobileStallRetries < 2 && now - mobileLastRetryAt >= 8000) {
      mobileStallRetries++;
      mobileLastRetryAt = now;
      mobileLastAdvance = now;
      const stuckAt = Math.max(0, pendingSeek || media.currentTime || 0);
      loadMobileSource(stuckAt, true, mobileStallRetries);
    } else if (stalledMs >= 20000) {
      retryButton.hidden = false;
    }
  }, 1000);
}

function playMobile() {
  if (!mobileSong) return Promise.resolve(false);
  const request = ++mobileRequest;
  delete media.dataset.syncWarm;
  if (volumeContext && volumeContext.state !== 'running' && volumeContext.state !== 'closed') volumeContext.resume().catch(() => {});
  let playing;
  try { playing = media.play(); } catch (err) { playing = Promise.reject(err); }
  bindMobileMediaSession();
  startMobileWatchdog();
  return Promise.resolve(playing).then(() => {
    if (request === mobileRequest) bindMobileMediaSession();
    return true;
  }).catch(error => {
    multiSync?.recordError?.('mobile_play', error, {
      file: mobileSong?.file || null,
      readyState: media.readyState || 0,
      currentTime: Number((media.currentTime || 0).toFixed(3)),
    });
    if (request === mobileRequest && error?.name !== 'AbortError') retryButton.hidden = false;
    return error?.name === 'AbortError';
  });
}
function loadMobileSource(position, autoplay, retry = 0) {
  const reqId = ++mobileRequest;
  delete media.dataset.syncWarm;
  if (!retry) mobileStallRetries = 0;
  pendingSeek = position;
  retryButton.hidden = true;
  try { media.playbackRate = 1; } catch {}
  media.preload = autoplay ? 'auto' : 'none';
  const expectedSong = mobileSong;
  if (multiSync?.isActive() && expectedSong) {
    return ensureSyncBlob(expectedSong).then(blobUrl => {
      if (reqId !== mobileRequest || mobileSong !== expectedSong) return false;
      const base = audioPath(expectedSong);
      const src = blobUrl || (retry ? `${base}${base.includes('?') ? '&' : '?'}retry=${retry}` : base);
      if (media.src !== src) {
        media.src = src;
        media.load();
      }
      if (!autoplay) return true;
      return playMobile();
    });
  }
  const base = audioPath(mobileSong);
  media.src = retry ? `${base}${base.includes('?') ? '&' : '?'}retry=${retry}` : base;
  if (autoplay) return playMobile();
  return Promise.resolve(true);
}
let mobileLastPositionSync = 0;
let programmaticMobileSeek = false;
function updateMobilePositionState(force = false) {
  if (!mobileSong || !('mediaSession' in navigator)) return;
  if (!Number.isFinite(media.duration) || media.duration <= 0) return;
  const now = performance.now();
  if (!force && now - mobileLastPositionSync < 5000) return;
  mobileLastPositionSync = now;
  const pos = Math.max(0, Math.min(media.duration, Number.isFinite(media.currentTime) ? media.currentTime : 0));
  const rate = Number.isFinite(media.playbackRate) && media.playbackRate > 0 ? media.playbackRate : 1;
  try {
    navigator.mediaSession.setPositionState?.({duration: media.duration, playbackRate: rate, position: pos});
    if (multiSync?.isActive()) {
      multiSync.recordCustomEvent?.('lockscreen_pos', { pos: Number(pos.toFixed(3)), rate: Number(rate.toFixed(3)), force });
    }
  } catch {}
}
function seekMobileTo(seconds, {fromSync = false} = {}) {
  if (!mobileSong || !Number.isFinite(Number(seconds))) return;
  if (!media.getAttribute('src')) {
    loadMobileSource(Math.max(0, Number(seconds)), true);
    return;
  }
  if (!Number.isFinite(media.duration) || media.duration <= 0) return;
  if (fromSync) programmaticMobileSeek = true;
  media.currentTime = Math.max(0, Math.min(media.duration - 0.05, Number(seconds)));
  updateMobilePositionState(true);
}
function selectMobileSong(song, autoplay = true, {fromSync = false, startPosition = null} = {}) {
  if (mobileSong === song) {
    if (Number.isFinite(startPosition) && startPosition >= 0) {
      if (!media.getAttribute('src') || media.error) return loadMobileSource(startPosition, autoplay);
      seekMobileTo(startPosition, {fromSync});
    }
    if (autoplay && media.error) return loadMobileSource(pendingSeek || media.currentTime || 0, true);
    if (autoplay) return playMobile();
    return Promise.resolve(true);
  }
  saveMobilePosition(true);
  const old = mobileSong && cards.get(activeIndex);
  old?.classList.remove('is-playing-row');
  const previous = old?.querySelector('.load-play');
  if (previous) {
    previous.querySelector('.play-triangle').textContent = '▶';
    previous.querySelector('.play-time').textContent = '播放';
    previous.setAttribute('aria-label', '播放 ' + mobileSong?.title);
    previous.setAttribute('aria-pressed', 'false');
  }
  mobileSong = song;
  rememberSelection(song);
  if (Number.isFinite(startPosition) && startPosition >= 0) preferences.update({position: startPosition});
  if (!fromSync) shuffle.choose(song.file);
  activeIndex = songs.indexOf(song);
  cards.get(activeIndex)?.classList.add('is-playing-row');
  nowLabel.textContent = song.title;
  media.setAttribute('aria-label', song.title);
  dock.hidden = false;
  if (shuffleEnabled && mobileRepeat) {
    mobileRepeat = false;
    preferences.update({repeatOne:false});
  }
  refreshMobileControls();
  const initialPos = Number.isFinite(startPosition) && startPosition >= 0 ? startPosition : preferences.get().position;
  const playResult = loadMobileSource(initialPos, autoplay);
  if (autoplay && !fromSync) multiSync?.notifyLocalAction('track-manual');
  bindMobileMediaSession();
  if ('mediaSession' in navigator && typeof MediaMetadata !== 'undefined') {
    const [title, ...artist] = song.title.split('—');
    const cleanTitle = title.trim(), cleanArtist = artist.join('—').trim();
    const fallbackArtwork = [{src: new URL('../apple-touch-icon.png', location.href).href, sizes: '180x180', type: 'image/png'}];
    navigator.mediaSession.metadata = new MediaMetadata({title: cleanTitle, artist: cleanArtist, artwork: fallbackArtwork});
    const expectedSong = song;
    fetch(`details/${song.file.replace(/\.(?:mp3|m4a)$/i, '.json')}?v=${STREAM_REVISION}`)
      .then(r => (r.ok ? r.json() : null))
      .then(meta => {
        if (!meta || mobileSong !== expectedSong) return;
        const artwork = meta.cover
          ? [{src: new URL(meta.cover, location.href).href, sizes: '192x192', type: 'image/jpeg'}]
          : fallbackArtwork;
        navigator.mediaSession.metadata = new MediaMetadata({
          title: meta.title || cleanTitle,
          artist: meta.artist || cleanArtist,
          album: meta.album || '',
          artwork,
        });
      })
      .catch(() => {});
  }
  return playResult;
}
media.addEventListener('loadedmetadata', () => {
  if (!mobileSong || media.dataset.syncWarm === 'true') return;
  // 5G 网络下音频首包到达可能已耗时 0.5~2s：在元数据就绪瞬间实时重取当前最新同播秒数，一步贴合免重跳
  const livePos = multiSync?.isActive() ? multiSync.getLivePosition(mobileSong.file, media.duration) : null;
  const target = Number.isFinite(livePos) ? livePos + 0.06 : pendingSeek;
  if (target > 0 && Number.isFinite(media.duration)) {
    programmaticMobileSeek = true;
    media.currentTime = Math.min(target, Math.max(0, media.duration - .1));
  }
  pendingSeek = 0;
  bindMobileMediaSession();
  updateMobilePositionState(true);
});
media.addEventListener('durationchange', () => updateMobilePositionState(true));
media.addEventListener('timeupdate', () => {
  if (!mobileSong || media.dataset.syncWarm === 'true') return;
  saveMobilePosition(false); updateMobilePositionState(false);
});
media.addEventListener('seeked', () => {
  if (!mobileSong || media.dataset.syncWarm === 'true') return;
  const wasProgrammatic = programmaticMobileSeek;
  programmaticMobileSeek = false;
  saveMobilePosition(true); updateMobilePositionState(true);
  multiSync?.recordMediaEvent?.('seeked', {
    currentTime: Number((media.currentTime || 0).toFixed(3)),
    readyState: media.readyState || 0,
    programmatic: wasProgrammatic,
  });
  if (!wasProgrammatic && !pendingSeek) multiSync?.notifyLocalAction('seek');
});
media.addEventListener('pause', () => {
  if (!mobileSong || media.dataset.syncWarm === 'true') return;
  stopMobileWatchdog();
  saveMobilePosition(true); syncMobileRow(); updateMobilePositionState(true);
  if ('mediaSession' in navigator) try { navigator.mediaSession.playbackState = 'paused'; } catch {}
  if (!media.ended) multiSync?.notifyLocalAction('state');
});
media.addEventListener('play', () => {
  if (!mobileSong || media.dataset.syncWarm === 'true') return;
  if (volumeContext && volumeContext.state !== 'running' && volumeContext.state !== 'closed') volumeContext.resume().catch(() => {});
  startMobileWatchdog();
  syncMobileRow();
  bindMobileMediaSession();
  if ('mediaSession' in navigator) try { navigator.mediaSession.playbackState = 'playing'; } catch {}
});
media.addEventListener('playing', () => {
  if (!mobileSong || media.dataset.syncWarm === 'true') return;
  retryButton.hidden = true;
  mobileLastAdvance = performance.now();
  startMobileWatchdog();
  syncMobileRow();
  bindMobileMediaSession();
  updateMobilePositionState(true);
  if ('mediaSession' in navigator) try { navigator.mediaSession.playbackState = 'playing'; } catch {}
  multiSync?.recordMediaEvent?.('playing', {
    currentTime: Number((media.currentTime || 0).toFixed(3)),
    readyState: media.readyState || 0,
    bufferedAheadSec: Number(getMobileBufferedAhead(media.currentTime || 0).toFixed(2)),
  });
  multiSync?.notifyLocalAction('state');
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && mobileSong && !media.paused && volumeContext && volumeContext.state !== 'running' && volumeContext.state !== 'closed') {
    volumeContext.resume().catch(() => {});
  }
});
media.addEventListener('ended', () => {
  if (!mobileSong || !media.ended) return;
  saveMobilePosition(true);
  syncMobileRow();
  if (!mobileRepeat) navigateTrack(1, true);
});
media.addEventListener('error', () => { if (mobileSong) retryButton.hidden = false; });
retryButton.addEventListener('click', () => loadMobileSource(pendingSeek || media.currentTime || 0, true));
repeatButton.addEventListener('click', () => {
  mobileRepeat = !mobileRepeat;
  if (mobileRepeat && shuffleEnabled) toggleShuffle();
  preferences.update(mobileRepeat ? {repeatOne: true, shuffle: false} : {repeatOne: false});
  desktopPlayer?.setRepeatOne?.(mobileRepeat);
  refreshMobileControls();
  multiSync?.notifyLocalAction('repeat');
});
dock.querySelector('.shuffle-button').addEventListener('click', toggleShuffle);
dock.querySelector('[data-step="previous"]').addEventListener('click', () => {
  if (!mobileSong && songs.length) selectMobileSong(songs[0]);
  else navigateTrack(-1);
});
dock.querySelector('[data-step="next"]').addEventListener('click', () => {
  if (!mobileSong && songs.length) selectMobileSong(songs[0]);
  else navigateTrack(1);
});
document.querySelector('#idle-btn-shuffle')?.addEventListener('click', toggleShuffle);
document.querySelector('#idle-btn-repeat')?.addEventListener('click', () => repeatButton.click());
for (const [id, dir] of [['#idle-btn-prev', -1], ['#idle-btn-play', 0], ['#idle-btn-next', 1]]) {
  document.querySelector(id)?.addEventListener('click', () => {
    if (activeIndex >= 0) {
      if (dir === 0) selectDesktopSong(songs[activeIndex]);
      else navigateTrack(dir);
    } else if (songs.length) {
      selectDesktopSong(songs[0]);
    }
  });
}

function applyMobileVolume() {
  const level = Number(volumeControl.value);
  volumeControl.style.setProperty('--volume-fill', level * 100 + '%');
  if (!isiOS && !gain) {
    media.volume = level;
    if (Math.abs(media.volume - level) < .001) return;
  }
  // iOS reserves the media element's volume for hardware. Apply gain to this
  // element's output only after the listener actually uses the volume control.
  try {
    if (gain) {
      gain.gain.value = level;
      if (volumeContext.state !== 'running') volumeContext.resume().catch(() => {});
      return;
    }
    if (connectingVolume) return;
    const Context = window.AudioContext || window.webkitAudioContext;
    volumeContext ||= new Context();
    if (!volumeContext.__autoResumeBound) {
      volumeContext.__autoResumeBound = true;
      volumeContext.addEventListener?.('statechange', () => {
        if (mobileSong && !media.paused && volumeContext.state !== 'running' && volumeContext.state !== 'closed') {
          volumeContext.resume().catch(() => {});
        }
      });
    }
    // Keep the native output connected until WebKit grants the audio session.
    connectingVolume = volumeContext.resume().then(() => {
      const output = volumeContext.createGain();
      output.gain.value = Number(volumeControl.value);
      output.connect(volumeContext.destination);
      volumeContext.createMediaElementSource(media).connect(output);
      gain = output;
    }).catch(showSystemVolume).finally(() => { connectingVolume = null; });
  } catch { showSystemVolume(); }
}
function showSystemVolume() {
  if (gain) gain.gain.value = 1;
  volumeControl.hidden = true;
  dock.querySelector('.system-volume').hidden = false;
}
// Start anywhere within the full-height slider and keep tracking outside it.
function setVolumeFromPointer(event) {
  const rect = volumeControl.getBoundingClientRect();
  const radius = parseFloat(getComputedStyle(volumeControl).getPropertyValue('--thumb-size')) / 2;
  const fraction = (event.clientX - rect.left - radius) / (rect.width - 2 * radius);
  volumeControl.value = String(Math.max(0, Math.min(1, fraction)));
  applyMobileVolume();
}
volumeControl.addEventListener('pointerdown', event => {
  if (!event.isPrimary || event.button !== 0) return;
  event.preventDefault();
  volumeControl.focus({preventScroll:true});
  volumeControl.setPointerCapture(event.pointerId);
  setVolumeFromPointer(event);
});
volumeControl.addEventListener('pointermove', event => {
  if (volumeControl.hasPointerCapture(event.pointerId)) setVolumeFromPointer(event);
});
volumeControl.addEventListener('input', applyMobileVolume);
media.addEventListener('volumechange', () => {
  if (!gain && !isiOS) {
    volumeControl.value = String(media.volume);
    volumeControl.style.setProperty('--volume-fill', media.volume * 100 + '%');
  }
});

// Keep scrolling and range drags native, while suppressing Safari's page zoom.
for (const type of ['gesturestart','gesturechange','dblclick']) {
  document.addEventListener(type, event => {
    if (flowLayout.matches && event.cancelable) event.preventDefault();
  }, {passive:false});
}

function makeCard(song, index) {
  const card = document.createElement('div');
  card.className = 'song';
  card.dataset.file = song.file;
  card.tabIndex = -1;
  card.setAttribute('role', 'listitem');
  card.setAttribute('aria-posinset', String(index + 1));
  card.setAttribute('aria-setsize', String(songs.length));

  const name = document.createElement('span');
  name.className = 'song-name';
  name.textContent = song.title;

  const player = document.createElement('div');
  player.className = 'player';
  // Keep unplayed rows lightweight: no native media element or source until play.
  const playButton = document.createElement('button');
  playButton.type = 'button';
  playButton.className = 'load-play';
  playButton.setAttribute('aria-label', `播放 ${song.title}`);
  playButton.innerHTML = '<span class="play-triangle">▶</span><span class="play-time">0:00 / 0:00</span><span class="play-progress"></span><span class="play-volume">◖</span><span class="play-more">⋮</span>';
  playButton.addEventListener('click', () => {
    if (!flowLayout.matches) selectDesktopSong(song);
    else if (mobileSong === song && !media.paused) media.pause();
    else selectMobileSong(song);
  });
  card.addEventListener('click', event => {
    if (!flowLayout.matches && !event.target.closest('button,audio')) selectDesktopSong(song);
  });

  player.append(playButton);
  card.append(name, player);
  return card;
}

function render() {
  const { height, gap } = dimensions();
  const stride = height + gap;
  // iOS scrolling/compositing must not depend on recycling absolute rows in a
  // 100,000px layer. Phone/tablet rows stay in normal flow; desktop stays virtual.
  const flow = flowLayout.matches;
  if (flow && lastFlow === flow && lastStride === stride && !rowsNeedLayout) {
    const nextMatch = cards.get(searchIndex);
    if (matchedCard !== nextMatch) {
      matchedCard?.classList.remove('search-match');
      nextMatch?.classList.add('search-match'); matchedCard = nextMatch;
    }
    syncAlphabet(list.getBoundingClientRect().top, stride);
    return;
  }
  lastFlow = flow; lastStride = stride; rowsNeedLayout = false;
  list.classList.toggle('is-flow-list', flow);
  list.style.height = flow ? 'auto' : `${songs.length * stride - gap}px`;

  const listTop = list.getBoundingClientRect().top;
  const start = flow ? 0 : Math.max(0, Math.floor(-listTop / stride) - 2);
  const end = flow ? songs.length : Math.min(songs.length, Math.max(0, Math.ceil((innerHeight - listTop) / stride) + 2));
  const wanted = new Set();
  for (let row = start; row < end; row++) {
    const index = row;
    if (index < songs.length) wanted.add(index);
  }
  if (activeIndex !== -1) wanted.add(activeIndex);
  if (searchIndex !== -1) wanted.add(searchIndex);

  for (const [index, card] of cards) {
    if (!wanted.has(index)) {
      card.remove();
      cards.delete(index);
    }
  }
  let previousCard = null;
  for (const index of wanted) {
    let card = cards.get(index);
    if (!card) {
      card = makeCard(songs[index], index);
      cards.set(index, card);
      list.append(card);
    }
    if (flow) {
      const next = previousCard ? previousCard.nextElementSibling : list.firstElementChild;
      if (next !== card) list.insertBefore(card, next);
      previousCard = card;
    }
    card.setAttribute('aria-posinset', String(index + 1));
    card.style.top = `${index * stride}px`;
    if (!flow) {
      const button = card.querySelector('.load-play');
      if (button && index !== activeIndex) {
        button.querySelector('.play-time').textContent = '播放';
        button.querySelector('.play-triangle').textContent = '▶';
        button.setAttribute('aria-label', `播放 ${songs[index].title}`);
        button.setAttribute('aria-pressed','false');
      }
    }
    card.classList.toggle("search-match", index === searchIndex);
    card.classList.toggle("is-playing-row", index === activeIndex);
  }
  if (!flow && activeIndex >= 0) {
    // The fixed now-playing card is separate: queue rows and scroll stay put.
    if (currentCard?.dataset.file !== songs[activeIndex].file) {
      currentCard?.remove();
      currentCard = makeCard(songs[activeIndex], activeIndex);
      currentCard.classList.add('is-current');
      currentCard.setAttribute('role', 'group');
      currentCard.setAttribute('aria-label', '当前播放');
      currentCard.removeAttribute('aria-posinset');
      currentCard.removeAttribute('aria-setsize');
      document.body.append(currentCard);
    }
    updateDesktopState({file:songs[activeIndex].file,state:desktopState});
  }
  matchedCard = cards.get(searchIndex);
  syncAlphabet(listTop, stride);
}

function scheduleRender() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    render();
  });
}

addEventListener('scroll', scheduleRender, { passive: true });
scrollViewport.addEventListener('scroll', scheduleRender, { passive: true });
addEventListener('resize', scheduleRender);
window.visualViewport?.addEventListener('resize', scheduleRender);
render();

// Search navigates the virtual list without loading, starting, or pausing audio.
const searchForm = document.querySelector('#song-search');
const searchInput = document.querySelector('#song-query');
const searchStatus = document.querySelector('#search-status');
// Mobile browsers can retarget a tap in toolbar padding to the nearest button
// in the list. Use the physical touch point before the synthetic click is sent.
document.addEventListener('touchstart', event => {
  if (!flowLayout.matches || event.touches.length !== 1) return;
  const {clientX, clientY} = event.touches[0];
  const hit = document.elementFromPoint(clientX, clientY);
  if (!searchForm.contains(hit)) return;
  if (!hit.closest('label,input,select,button') || !searchForm.contains(event.target)) {
    if (event.cancelable) event.preventDefault();
  }
}, {capture:true, passive:false});

const SONG_SEARCH_DATA = {}; // generated at build
let searchSongs = createSongSearch(songs, SONG_SEARCH_DATA);
let searchGeneration = 0;
let queryDictionaryPromise, queryDictionary;
function loadQueryDictionary() {
  if (!queryDictionaryPromise) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    queryDictionaryPromise = fetch('./pinyin-han.json?v=generated', {signal: controller.signal})
      .then(response => { if (!response.ok) throw new Error('pinyin dictionary'); return response.json(); })
      .then(dictionary => (queryDictionary = dictionary))
      .catch(() => { queryDictionaryPromise = null; return null; })
      .finally(() => clearTimeout(timer));
  }
  return queryDictionaryPromise;
}
let composing = false;
searchInput.addEventListener('compositionstart', () => { composing = true; });
searchInput.addEventListener('compositionend', () => { composing = false; });
searchInput.addEventListener('keydown', event => {
  if (event.key === 'Enter' && (event.isComposing || composing || event.keyCode === 229)) event.preventDefault();
});
searchInput.addEventListener('input', () => {
  searchGeneration++;
  preferences.update({query: searchInput.value});
  letterNavigation = null;
  if (/\p{Script=Han}/u.test(searchInput.value)) loadQueryDictionary();
  previousQuery = ''; matchCursor = -1; searchIndex = -1;
  searchStatus.textContent = '搜索只定位歌曲，点击播放按钮开始听。';
  render();
});
searchForm.addEventListener('submit', async event => {
  event.preventDefault();
  cancelAnimationFrame(searchScrollFrame);
  letterNavigation = null;
  if (composing) return;
  const generation = searchGeneration;
  const query = normalizeSearch(searchInput.value);
  if (!query) {
    searchStatus.textContent = '请输入歌名或歌手。';
    searchInput.focus();
    return;
  }
  // Literal/Latin searches are immediate. Chinese typo matching additionally
  // uses the lazy pronunciation dictionary, without blocking normal matches.
  let matches = searchSongs(query);
  if (/\p{Script=Han}/u.test(query) && (queryDictionary || !matches.length || matches[0].score < .88)) {
    if (!matches.length) searchStatus.textContent = '正在搜索…';
    const dictionary = await loadQueryDictionary();
    if (generation !== searchGeneration || normalizeSearch(searchInput.value) !== query || composing) return;
    if (dictionary) matches = searchSongs(query, dictionary);
  }
  if (!matches.length) {
    searchIndex = -1; previousQuery = ''; matchCursor = -1;
    searchStatus.textContent = `没有找到“${searchInput.value.trim()}”，试试部分歌名或歌手名。`;
    render();
    return;
  }
  matchCursor = query === previousQuery ? (matchCursor + 1) % matches.length : 0;
  previousQuery = query;
  searchIndex = songs.findIndex(song => song.file === matches[matchCursor].file);
  searchStatus.textContent = `已定位：${songs[searchIndex].title}` +
    (matches.length > 1 ? `（${matchCursor + 1}/${matches.length}，再次按 Enter 定位下一首）` : '');
  render(); // Materialize even a far-off card before scrolling to it.
  searchScrollFrame = requestAnimationFrame(() => {
    const { height, gap } = dimensions();
    const target = cards.get(searchIndex);
    const top = flowLayout.matches && target ? listContentTop() + target.offsetTop - (scrollPosition().height - target.offsetHeight) / 2 : listContentTop() + searchIndex * (height + gap) - (scrollPosition().height - height) / 2;
    scrollPlaylist(Math.max(0, top), matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');
  });
});


function sortPlaylist(mode, resetScroll = true) {
  searchGeneration++;
  cancelAnimationFrame(searchScrollFrame);
  letterNavigation = null;
  rowsNeedLayout = true;
  sortMode = mode;
  preferences.update({sort: mode});
  const activeFile = songs[activeIndex]?.file;
  const matchedFile = songs[searchIndex]?.file;
  const retained = new Map([...cards.values()].map(card => [card.dataset.file, card]));
  songs = [...addedSongs];
  if (mode === 'pinyin') {
    songs.sort((a, b) => groupOrder(a) - groupOrder(b) || pinyinCollator.compare(songName(a), songName(b))
      || pinyinCollator.compare(a.title, b.title)
      || additionOrder.get(a.file) - additionOrder.get(b.file));
  }
  searchSongs = createSongSearch(songs, SONG_SEARCH_DATA);
  // Keep the playing card and audio element so sorting never restarts playback.
  cards.clear();
  songs.forEach((song, index) => {
    const card = retained.get(song.file);
    if (card) cards.set(index, card);
  });
  activeIndex = songs.findIndex(song => song.file === activeFile);
  searchIndex = songs.findIndex(song => song.file === matchedFile);
  previousQuery = ''; matchCursor = -1;
  document.querySelector('#sort-pinyin').setAttribute('aria-pressed', String(mode === 'pinyin'));
  document.querySelector('#sort-added').setAttribute('aria-pressed', String(mode === 'added'));
  searchStatus.textContent = mode === 'pinyin' ? '已按歌名拼音 A–Z 排序。' : '已按添加时间排序（最早 → 最新）。';
  render();
  refreshMobileControls();
  if (resetScroll) scrollPlaylist(0);
}
document.querySelector('#sort-pinyin').addEventListener('click', () => sortPlaylist('pinyin'));
document.querySelector('#sort-added').addEventListener('click', () => sortPlaylist('added'));


// 微信式索引：点选、连续拖动与键盘定位都不触发音频加载。
alphabetNav = document.querySelector('#song-alphabet');
const preview = alphabetNav.querySelector('.alphabet-preview');
let previewTimer = 0;
let lastPointerTime = -Infinity;
for (const letter of alphabet) {
  const button = document.createElement('button');
  button.type = 'button'; button.dataset.letter = letter;
  button.setAttribute('aria-label', letter === '#' ? '定位数字或其他字符开头的歌曲' : `定位到 ${letter} 开头的歌曲`);
  button.setAttribute('aria-pressed', 'false');
  button.disabled = !addedSongs.some(song => initials.get(song.file) === letter);
  const label = document.createElement('span'); label.textContent = letter;
  button.append(label); alphabetNav.insertBefore(button, preview);
  alphabetButtons.set(letter, button);
}
function showPreview(letter) {
  clearTimeout(previewTimer);
  const rect = alphabetButtons.get(letter).getBoundingClientRect();
  const margin = matchMedia('(max-width: 1000px)').matches ? 30 : 44;
  const center = Math.max(margin, Math.min(innerHeight - margin, rect.top + rect.height / 2));
  preview.style.top = `${center - alphabetNav.getBoundingClientRect().top}px`;
  preview.textContent = letter; preview.hidden = false;
}
function hidePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => { preview.hidden = true; }, 450);
}
function jumpToLetter(letter) {
  cancelAnimationFrame(searchScrollFrame);
  if (alphabetButtons.get(letter)?.disabled) return;
  if (sortMode !== 'pinyin') sortPlaylist('pinyin', false);
  const index = songs.findIndex(song => initials.get(song.file) === letter);
  if (index < 0) return;
  searchIndex = index; previousQuery = ''; matchCursor = -1;
  searchStatus.textContent = `已定位 ${letter}：${songs[index].title}`;
  render();
  // Use the virtual row's layout position, not a card's animated hover transform.
  const { height, gap } = dimensions();
  const listOrigin = dragBounds?.listOrigin ?? listContentTop();
  const top = listOrigin + (flowLayout.matches && cards.get(index) ? cards.get(index).offsetTop : index * (height + gap));
  const edge = flowLayout.matches ? 8 : 266;
  const position = scrollPosition();
  const target = Math.max(0, Math.min(top - edge, position.scrollHeight - position.height));
  letterNavigation = { letter, top: target, until: performance.now() + 800 };
  scrollPlaylist(target);
  // Materialize/reconcile the destination now, without waiting for a Safari
  // scroll event or animation frame during the active touch gesture.
  render(); markLetter(letter); showPreview(letter);
}
// Touch Events own phone gestures; Pointer Events are only used for mouse/pen
// or browsers without Touch Events. Never let both streams drive one gesture.
const nativeTouch = 'ontouchstart' in window;
let touchId = null;
let pendingLetter = '';
let navigationFrame = 0;
let committedLetter = '';
function letterAtPoint(point) {
  const rect = dragBounds || alphabetNav.getBoundingClientRect();
  // Both coordinates use the same viewport. Never combine screen/page deltas
  // with client coordinates: programmatic scrolling can magnify those deltas.
  const y = point.clientY;
  if (!Number.isFinite(y) || y <= 0 || y > innerHeight) return null;
  const row = rect.height / alphabet.length;
  const index = Math.max(0, Math.min(alphabet.length - 1, Math.floor((y - rect.top) / row)));
  const previous = alphabet.indexOf(draggedLetter);
  // A small deadband prevents one-pixel finger jitter at a letter boundary.
  const slop = Math.min(2, row * .15);
  if (previous >= 0 && index > previous && y < rect.top + (previous + 1) * row + slop) return draggedLetter;
  if (previous >= 0 && index < previous && y > rect.top + previous * row - slop) return draggedLetter;
  return alphabet[index];
}
function flushNavigation() {
  cancelAnimationFrame(navigationFrame); navigationFrame = 0;
  const letter = pendingLetter; pendingLetter = '';
  if (letter && letter !== committedLetter) {
    committedLetter = letter; jumpToLetter(letter);
  }
}
function dragToPoint(point) {
  const letter = letterAtPoint(point);
  if (!letter || letter === draggedLetter || alphabetButtons.get(letter).disabled) return;
  draggedLetter = letter;
  // Feedback follows the finger immediately; scroll at most once per frame,
  // using only the latest sample. Intermediate jumps must not queue up.
  markLetter(letter); showPreview(letter); pendingLetter = letter;
  if (!navigationFrame) navigationFrame = requestAnimationFrame(flushNavigation);
}
function beginDrag(point, owner) {
  lastPointerTime = performance.now();
  cancelAnimationFrame(searchScrollFrame);
  const rect = alphabetNav.getBoundingClientRect();
  dragBounds = {
    top: rect.top, height: rect.height,
    listOrigin: listContentTop(),
  };
  for (const key of ['left', 'top', 'width', 'height']) alphabetNav.style.setProperty(`--drag-${key}`, `${rect[key]}px`);
  alphabetNav.classList.add('is-dragging');
  draggingPointer = owner; draggedLetter = ''; committedLetter = '';
  if (document.activeElement === searchInput) searchInput.blur();
  dragToPoint(point);
}
function finishDrag(event) {
  if (draggingPointer === null || (event && event.pointerId !== draggingPointer)) return;
  // Commit the last move, not a potentially stale/missing coordinate on release.
  flushNavigation(); lastPointerTime = performance.now();
  if (letterNavigation && Math.abs(scrollPosition().top - letterNavigation.top) < 2) letterNavigation = null;
  const pointer = draggingPointer;
  draggingPointer = null; touchId = null; draggedLetter = ''; dragBounds = null;
  alphabetNav.classList.remove('is-dragging');
  for (const key of ['left', 'top', 'width', 'height']) alphabetNav.style.removeProperty(`--drag-${key}`);
  if (typeof pointer === 'number' && alphabetNav.hasPointerCapture(pointer)) alphabetNav.releasePointerCapture(pointer);
  hidePreview();
}
alphabetNav.addEventListener('touchstart', event => {
  if (draggingPointer !== null || event.touches.length !== 1) return;
  if (event.cancelable) event.preventDefault();
  const touch = event.changedTouches[0];
  touchId = touch.identifier;
  beginDrag(touch, `touch:${touchId}`);
}, { passive: false });
alphabetNav.addEventListener('touchmove', event => {
  if (touchId === null) return;
  if (event.cancelable) event.preventDefault();
  const touch = [...event.changedTouches].find(t => t.identifier === touchId);
  if (touch) dragToPoint(touch);
}, { passive: false });
for (const type of ['touchend', 'touchcancel']) alphabetNav.addEventListener(type, event => {
  if (touchId === null || ![...event.changedTouches].some(t => t.identifier === touchId)) return;
  if (event.cancelable) event.preventDefault();
  finishDrag();
}, { passive: false });
alphabetNav.addEventListener('pointerdown', event => {
  if (nativeTouch && event.pointerType === 'touch') return;
  if (event.button !== 0 || event.isPrimary === false || draggingPointer !== null) return;
  event.preventDefault();
  beginDrag(event, event.pointerId);
  alphabetNav.setPointerCapture(event.pointerId);
});
alphabetNav.addEventListener('pointermove', event => {
  if (event.pointerId !== draggingPointer) return;
  event.preventDefault(); dragToPoint(event);
});
for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) alphabetNav.addEventListener(event, finishDrag);
addEventListener('blur', () => finishDrag());
addEventListener('pagehide', () => finishDrag());
// Ordinary scrolling takes ownership back immediately.
addEventListener('wheel', () => { letterNavigation = null; }, { passive: true });
addEventListener('touchstart', event => {
  if (!alphabetNav.contains(event.target)) letterNavigation = null;
}, { passive: true });
addEventListener('keydown', event => {
  if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key) && !alphabetNav.contains(event.target)) letterNavigation = null;
});
alphabetNav.addEventListener('keydown', event => {
  const button = event.target.closest('button[data-letter]');
  if (button && !button.disabled && ['Enter', ' '].includes(event.key)) {
    event.preventDefault(); jumpToLetter(button.dataset.letter); hidePreview();
  }
});
alphabetNav.addEventListener('click', event => {
  // 鼠标和触摸已由 pointerdown 处理；detail=0 是键盘触发。
  // WebKit may emit a compatibility click after the touch, including detail=0.
  if (event.detail !== 0 || performance.now() - lastPointerTime < 800) return;
  const button = event.target.closest('button[data-letter]');
  if (button && !button.disabled) { jumpToLetter(button.dataset.letter); hidePreview(); }
});
render();

qualityControl.addEventListener('change', () => {
  audioQuality = qualityControl.value;
  preferences.update({quality: audioQuality});
  if (activeIndex < 0) return;
  if (!flowLayout.matches) {
    if (['playing','preparing','spinningUp','movingArm','loweringStylus','loading'].includes(desktopState)) { desktopPlayer?.save(); selectDesktopSong(songs[activeIndex], {navigation:true}); }
  } else {
    if (mobileSong) loadMobileSource(pendingSeek || media.currentTime || 0, !media.paused);
  }
});

// Restore a selected track without requesting autoplay permission or loading
// audio bytes. The next play gesture resumes the saved position and repeat mode.
function restoreSavedSelection() {
  const saved = preferences.get();
  const index = songs.findIndex(song => song.file === saved.file);
  if (index < 0) return;
  activeIndex = index; searchIndex = index;
  if (flowLayout.matches) { render(); selectMobileSong(songs[index], false); }
  else selectDesktopSong(songs[index], {restore: true});
  if (flowLayout.matches) requestAnimationFrame(() => {
    const target = cards.get(index);
    if (!target) return;
    const top = listContentTop() + target.offsetTop - (scrollPosition().height - target.offsetHeight) / 2;
    scrollPlaylist(Math.max(0, top));
  });
}
function applyStoredPreferences() {
  const saved = preferences.get();
  if (shuffleEnabled !== saved.shuffle) {
    shuffleEnabled = saved.shuffle;
    if (shuffleEnabled) shuffle.enable(songs[activeIndex]?.file || saved.file);
    else shuffle.enabled = false;
  }
  updateShuffleButtons();
  const nextRepeat = saved.repeatOne && !shuffleEnabled;
  mobileRepeat = nextRepeat;
  if (saved.repeatOne !== nextRepeat) preferences.update({repeatOne:nextRepeat});
  desktopPlayer?.setRepeatOne?.(mobileRepeat);
  refreshMobileControls();
  audioQuality = saved.quality; qualityControl.value = audioQuality;
  if (sortMode !== saved.sort) sortPlaylist(saved.sort, false);
  searchInput.value = saved.query;
  if (activeIndex < 0) restoreSavedSelection();
}
const consentPanel = document.querySelector('#playlist-storage-consent');
consentPanel.hidden = preferences.hasConsent();
document.querySelector('#allow-playlist-storage').addEventListener('click', () => {
  if (activeIndex >= 0) flushPreferences();
  preferences.allowStorage();
  multiSync?.persistRoomIfConsented?.();
  consentPanel.hidden = true;
  applyStoredPreferences();
});
document.querySelector('#dismiss-playlist-storage').addEventListener('click', () => {
  // Dismiss for this visit only. Never write a refusal or infer permission.
  consentPanel.hidden = true;
});
addEventListener('pageshow', event => {
  if (event.persisted && !preferences.hasConsent()) consentPanel.hidden = false;
});
let lastHardwareKeyAt = 0;
addEventListener('keydown', event => {
  const inInteractive = event.target?.matches?.('input, textarea, select, [contenteditable=true]');
  const now = performance.now();
  if (['MediaTrackPrevious', 'MediaTrackNext', 'MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop'].includes(event.key)) {
    if (now - lastHardwareKeyAt < 150) return;
    lastHardwareKeyAt = now;
    event.preventDefault();
    if (event.key === 'MediaTrackPrevious') { navigateTrack(-1); return; }
    if (event.key === 'MediaTrackNext') { navigateTrack(1); return; }
    if (flowLayout.matches) {
      if (!mobileSong && songs.length) { selectMobileSong(songs[Math.max(0, activeIndex)]); return; }
      if (event.key === 'MediaPlay') playMobile();
      else if (event.key === 'MediaPause' || event.key === 'MediaStop') media.pause();
      else if (media.paused) playMobile(); else media.pause();
    } else {
      if (activeIndex < 0 && songs.length) { selectDesktopSong(songs[0]); return; }
      if (event.key === 'MediaPlay') desktopPlayer?.play?.();
      else if (event.key === 'MediaPause' || event.key === 'MediaStop') desktopPlayer?.pause?.();
      else if (desktopPlayer) desktopPlayer.toggle();
      else if (activeIndex >= 0) selectDesktopSong(songs[activeIndex]);
    }
    return;
  }
  if (inInteractive || event.metaKey || event.ctrlKey || event.altKey) return;
  const onControl = event.target?.closest?.('button, a, audio, #song-alphabet');
  if (event.code === 'Space' && !onControl) {
    if (flowLayout.matches && mobileSong) {
      event.preventDefault();
      if (media.paused) playMobile(); else media.pause();
    } else if (!flowLayout.matches && activeIndex >= 0) {
      event.preventDefault();
      if (desktopPlayer) desktopPlayer.toggle();
      else selectDesktopSong(songs[activeIndex]);
    }
    return;
  }
  if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !onControl) {
    if ((flowLayout.matches && mobileSong) || (!flowLayout.matches && songs.length)) {
      event.preventDefault();
      navigateTrack(event.key === 'ArrowLeft' ? -1 : 1);
    }
  }
});

applyStoredPreferences();

// ================= 多设备同播接入与浮层交互 =================
const SILENT_UNLOCK_WAV = 'data:audio/wav;base64,UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YSADAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==';

function unlockActiveDeviceAudio() {
  if (flowLayout.matches) {
    if (volumeContext && volumeContext.state !== 'running' && volumeContext.state !== 'closed') {
      volumeContext.resume().catch(() => {});
    }
    if (!mobileSong && !media.getAttribute('src')) {
      media.dataset.syncWarm = 'true';
      media.src = SILENT_UNLOCK_WAV;
      Promise.resolve(media.play()).then(() => {
        if (media.dataset.syncWarm === 'true') {
          delete media.dataset.syncWarm;
          media.pause();
          media.removeAttribute('src');
          media.load();
        }
      }).catch(() => {
        delete media.dataset.syncWarm;
      });
    }
  } else {
    unlockDesktopAudio();
    desktopPlayer?.unlock?.();
  }
}

const mobileDiagCounts = { waiting: 0, stalled: 0, seeking: 0 };
function getMobileBufferedAhead(pos) {
  try {
    const b = media.buffered;
    if (!b || !b.length) return 0;
    for (let i = 0; i < b.length; i++) {
      if (pos >= b.start(i) - 0.5 && pos <= b.end(i) + 0.5) return Math.max(0, b.end(i) - pos);
    }
    return Math.max(0, b.end(b.length - 1) - pos);
  } catch { return 0; }
}
for (const evType of ['waiting', 'stalled', 'seeking']) {
  media.addEventListener(evType, () => {
    if (!mobileSong || media.dataset.syncWarm === 'true') return;
    mobileDiagCounts[evType]++;
    multiSync?.recordMediaEvent?.(evType, {
      currentTime: Number((media.currentTime || 0).toFixed(3)),
      readyState: media.readyState || 0,
      bufferedAheadSec: Number(getMobileBufferedAhead(media.currentTime || 0).toFixed(2)),
    });
  });
}

const syncPopover = document.querySelector('#multi-sync-popover');
const syncStatusEl = document.querySelector('#multi-sync-status');
const syncUnlockBtn = document.querySelector('#multi-sync-unlock');
const syncRoomInput = document.querySelector('#multi-sync-room');
const syncCopyBtn = document.querySelector('#multi-sync-copy');
const syncPushBtn = document.querySelector('#multi-sync-push');
const syncToggleBtn = document.querySelector('#multi-sync-toggle');
const syncCloseBtn = document.querySelector('#multi-sync-close');
const syncDiagEl = document.querySelector('#multi-sync-diag');
const syncVerEl = document.querySelector('#multi-sync-ver');
const syncCopyLogBtn = document.querySelector('#multi-sync-copy-log');
const syncClearLogBtn = document.querySelector('#multi-sync-clear-log');
const syncFallbackText = document.querySelector('#multi-sync-fallback-text');
const syncOffsetSlider = document.querySelector('#multi-sync-offset');
const syncOffsetVal = document.querySelector('#multi-sync-offset-val');
const syncOffsetResetBtn = document.querySelector('#multi-sync-offset-reset');

const debugMode = new URLSearchParams(location.search).get('debug') === '1';
const debugTriggerBtn = document.querySelector('#debug-log-trigger');
const debugPanel = document.querySelector('#debug-log-panel');
const debugCloseBtn = document.querySelector('#debug-log-close');
const debugVerEl = document.querySelector('#debug-log-ver');
const debugSummaryEl = document.querySelector('#debug-log-summary');
const debugCopyBtn = document.querySelector('#debug-log-copy');
const debugDlBtn = document.querySelector('#debug-log-dl');
const debugClearBtn = document.querySelector('#debug-log-clear');
const debugNoCorrectBtn = document.querySelector('#debug-log-nocorrect');
const debugFallbackText = document.querySelector('#debug-log-fallback');

function formatDiagReadout(d) {
  if (!d) return '等待开启同播…';
  const a = d.anchor;
  const anchorLine = a
    ? `v${a.seq} (${a.action || '-'}) ${a.anchorPos}s ${a.playing ? '播' : '停'} age=${a.anchorAgeSec}s src=${a.isSelf ? '本机' : `${a.senderId}(${a.senderKind || '?'})`}`
    : '无锚点';
  const rttLine = `服务器RTT=${d.serverBestRttMs ?? '-'}ms | 偏移=${d.serverOffsetMs ?? '-'}ms`;
  const modeTag = d.noCorrectMode
    ? '1.0不纠偏测试'
    : d.correctionHalted
      ? `已熔断(${d.haltReason})`
      : d.rateDisabled
        ? `手机基准/仅seek(补偿${d.seekCompMs}ms)`
        : `桌面微变速对齐(补偿${d.seekCompMs}ms)`;
  const offSign = d.manualOffsetMs > 0 ? `+${d.manualOffsetMs}` : `${d.manualOffsetMs ?? 0}`;
  return (
    `版本: ${d.codeVersion} (${flowLayout.matches ? '手机' : '电脑'}/${audioQuality}/${d.clientId})\n` +
    `状态: ${d.fsmState || '-'} | ${modeTag} | 微调=${offSign}ms | Blob=${d.blobState}\n` +
    `时钟: ${d.clockSource} (${rttLine})\n` +
    `锚点: ${anchorLine}\n` +
    `进度: 目标=${d.targetPos ?? '-'}s / 实际=${d.actualPos}s (差=${d.driftMs}ms, ${d.playbackRate}x)\n` +
    `缓冲: readyState=${d.readyState} | 余量=${d.bufferedAheadSec}s\n` +
    `事件: waiting=${d.waitingCount} stalled=${d.stalledCount} seeking=${d.seekingCount} (已存日志${d.logEntries}条)`
  );
}

function refreshDebugWidgets(diagnostics) {
  const d = diagnostics || multiSync?.getDiagnostics?.();
  if (!d) return;
  const text = formatDiagReadout(d);
  if (syncVerEl) syncVerEl.textContent = `${d.codeVersion} · ${audioQuality}`;
  if (syncDiagEl) syncDiagEl.textContent = text;
  if (debugVerEl) debugVerEl.textContent = `${d.codeVersion} · ${audioQuality}`;
  if (debugSummaryEl) debugSummaryEl.textContent = text;
  if (syncOffsetSlider && document.activeElement !== syncOffsetSlider) {
    syncOffsetSlider.value = String(d.manualOffsetMs ?? 0);
  }
  if (syncOffsetVal) {
    const v = d.manualOffsetMs ?? 0;
    syncOffsetVal.textContent = `${v > 0 ? '+' : ''}${v}ms`;
  }
  if (debugNoCorrectBtn) {
    debugNoCorrectBtn.textContent = d.noCorrectMode ? '1.0不纠偏: 开' : '1.0不纠偏: 关';
  }
  if (debugTriggerBtn && debugMode) {
    debugTriggerBtn.hidden = false;
    debugTriggerBtn.textContent = `日志 (${d.logEntries})`;
  }
}

window.addEventListener('desktopmediaevent', event => {
  const detail = event.detail || {};
  if (detail.type) multiSync?.recordMediaEvent?.(detail.type, detail);
});

multiSync = createMultiDeviceSync({
  hasSong: file => additionOrder.has(file),
  hasStorageConsent: () => preferences.hasConsent(),
  unlockAudio: unlockActiveDeviceAudio,
  getBlobState: () => syncBlobStatus,
  async prepareTrackBlob(file, position = 0) {
    const songIndex = additionOrder.get(file);
    const song = songIndex !== undefined ? addedSongs[songIndex] : null;
    if (!song) return false;
    const blobUrl = await ensureSyncBlob(song);
    if (flowLayout.matches) {
      if (mobileSong !== song) {
        await selectMobileSong(song, false, {fromSync: true, startPosition: Math.max(0, position)});
      } else if (blobUrl && media.src !== blobUrl) {
        pendingSeek = Math.max(0, position);
        media.src = blobUrl;
        media.load();
      } else {
        seekMobileTo(Math.max(0, position), {fromSync: true});
      }
      if (media.readyState < 3) {
        await new Promise(resolve => {
          let done = false;
          const finish = () => { if (!done) { done = true; clearTimeout(t); media.removeEventListener('canplaythrough', finish); media.removeEventListener('canplay', finish); media.removeEventListener('loadeddata', finish); resolve(); } };
          const t = setTimeout(finish, 4000);
          media.addEventListener('canplaythrough', finish, {once: true});
          media.addEventListener('canplay', finish, {once: true});
          media.addEventListener('loadeddata', finish, {once: true});
        });
      }
      return true;
    }
    if (!desktopPlayer || songs[activeIndex]?.file !== song.file) {
      preferences.update({file: song.file, position: Math.max(0, position)});
      await selectDesktopSong(song, {restore: true, navigation: true, fromSync: true});
    }
    return true;
  },
  getSnapshot() {
    if (flowLayout.matches) {
      const playing = Boolean(mobileSong && !media.paused && !media.ended && media.dataset.syncWarm !== 'true');
      const audible = Boolean(playing && !media.seeking && media.readyState >= 2);
      const pos = !mobileSong ? 0 : pendingSeek > 0 ? pendingSeek : media.ended ? 0 : (media.currentTime || 0);
      const cleanPos = Number.isFinite(pos) ? pos : 0;
      const dur = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
      return {
        file: mobileSong?.file || null,
        playing,
        audible,
        busy: Boolean(media.seeking || pendingSeek > 0),
        loading: Boolean(playing && media.readyState < 2),
        currentTime: cleanPos,
        duration: dur,
        repeatOne: mobileRepeat,
        readyState: Number.isFinite(media.readyState) ? media.readyState : 0,
        networkState: Number.isFinite(media.networkState) ? media.networkState : 0,
        playbackRate: Number.isFinite(media.playbackRate) ? media.playbackRate : 1,
        bufferedAheadSec: Number(getMobileBufferedAhead(cleanPos).toFixed(2)),
        waitingCount: mobileDiagCounts.waiting,
        stalledCount: mobileDiagCounts.stalled,
        seekingCount: mobileDiagCounts.seeking,
      };
    }
    if (desktopPlayer) return desktopPlayer.getSnapshot();
    return {
      file: songs[activeIndex]?.file || null,
      playing: false,
      audible: false,
      busy: false,
      loading: desktopState === 'loading',
      currentTime: preferences.get().position || 0,
      duration: 0,
      repeatOne: mobileRepeat,
      readyState: 0,
      networkState: 0,
      playbackRate: 1,
      bufferedAheadSec: 0,
      waitingCount: 0,
      stalledCount: 0,
      seekingCount: 0,
    };
  },
  setPlaybackRate(rate) {
    if (flowLayout.matches) {
      try {
        if ('preservesPitch' in media) media.preservesPitch = true;
        if ('webkitPreservesPitch' in media) media.webkitPreservesPitch = true;
        const clean = Number.isFinite(rate) ? Math.max(0.92, Math.min(1.08, rate)) : 1;
        if (Math.abs((media.playbackRate || 1) - clean) > 0.0004) media.playbackRate = clean;
      } catch {}
    } else {
      desktopPlayer?.setPlaybackRate?.(rate);
    }
  },
  setRepeatOne(enabled) {
    const next = Boolean(enabled);
    if (mobileRepeat === next) return;
    mobileRepeat = next;
    if (mobileRepeat && shuffleEnabled) {
      shuffleEnabled = false;
      shuffle.enabled = false;
      updateShuffleButtons();
    }
    preferences.update(mobileRepeat ? {repeatOne: true, shuffle: false} : {repeatOne: false});
    setRepeatOneState(mobileRepeat);
  },
  pause() {
    if (flowLayout.matches) {
      if (mobileSong && !media.paused) media.pause();
    } else {
      desktopPlayer?.pause?.();
    }
  },
  seek(seconds, resume = true, silent = true) {
    if (flowLayout.matches) {
      seekMobileTo(seconds, {fromSync: true});
      if (resume && media.paused) playMobile();
    } else if (desktopPlayer) {
      if (silent) desktopPlayer.seekSilent(seconds, resume);
      else desktopPlayer.seekTo(seconds, {fromSync: true});
    }
  },
  playAt(seconds) {
    if (flowLayout.matches) {
      if (!mobileSong) return Promise.resolve(false);
      if (!media.getAttribute('src')) return loadMobileSource(Math.max(0, seconds), true);
      if (Math.abs((media.currentTime || 0) - seconds) > 0.35) seekMobileTo(seconds, {fromSync: true});
      return playMobile();
    }
    if (desktopPlayer) {
      const snap = desktopPlayer.getSnapshot();
      if (Math.abs((snap.currentTime || 0) - seconds) > 0.45) desktopPlayer.seekTo(seconds + 0.9, {fromSync: true});
      desktopPlayer.play();
      return Promise.resolve(true);
    }
    if (activeIndex >= 0) {
      preferences.update({position: Math.max(0, seconds + 1.1)});
      selectDesktopSong(songs[activeIndex], {navigation: true, fromSync: true});
    }
    return Promise.resolve(true);
  },
  applyRemote({file, playing, position, repeatOne, forceSeek}) {
    const songIndex = additionOrder.get(file);
    const song = songIndex !== undefined ? addedSongs[songIndex] : null;
    if (!song) return Promise.resolve(true);

    if (Boolean(repeatOne) !== mobileRepeat) {
      mobileRepeat = Boolean(repeatOne);
      if (mobileRepeat && shuffleEnabled) {
        shuffleEnabled = false;
        shuffle.enabled = false;
        updateShuffleButtons();
      }
      preferences.update(mobileRepeat ? {repeatOne: true, shuffle: false} : {repeatOne: false});
      setRepeatOneState(mobileRepeat);
    }

    if (flowLayout.matches) {
      if (mobileSong?.file !== song.file) {
        return selectMobileSong(song, playing, {fromSync: true, startPosition: Math.max(0, position)});
      }
      if (forceSeek && Math.abs((pendingSeek || media.currentTime || 0) - position) > 1.8) {
        if (!media.getAttribute('src')) return loadMobileSource(Math.max(0, position), playing);
        seekMobileTo(position, {fromSync: true});
      }
      if (playing && media.paused) return playMobile();
      if (!playing && !media.paused) media.pause();
      return Promise.resolve(true);
    }

    // 桌面黑胶模式：首次落针在 loadedmetadata 实时补偿 1.05s 唱臂下降时间，落针后由纠偏器收口
    const coldStart = !desktopPlayer || songs[activeIndex]?.file !== song.file;
    const leadPos = Math.max(0, playing && coldStart ? position + 1.05 : position);
    if (coldStart) {
      preferences.update({file: song.file, position: leadPos});
      return ensureSyncBlob(song).then(() => {
        selectDesktopSong(song, {restore: !playing, navigation: true, fromSync: true});
        return true;
      });
    }
    const snap = desktopPlayer.getSnapshot();
    if (forceSeek && Math.abs((snap.currentTime || 0) - position) > 1.8) {
      const delta = Math.abs((snap.currentTime || 0) - position);
      if (playing && snap.audible && delta <= 5.5) desktopPlayer.seekSilent(position, true);
      else desktopPlayer.seekTo(playing ? position + 0.85 : position, {fromSync: true});
    }
    if (playing && !snap.playing) desktopPlayer.play();
    else if (!playing && snap.playing) desktopPlayer.pause();
    return Promise.resolve(true);
  },
  onStatusChange({active, room, wsConnected, devices, driftMs, gliding, needsAudioUnlock, roomState, diagnostics}) {
    document.querySelectorAll('.sync-button').forEach(btn => {
      btn.setAttribute('aria-pressed', String(active));
      const dot = btn.querySelector('.sync-live-dot');
      if (dot) dot.hidden = !(active && devices >= 2);
    });
    desktopPlayer?.setMultiSync?.({active, devices});
    if (syncRoomInput && document.activeElement !== syncRoomInput) syncRoomInput.value = room;
    if (syncToggleBtn) {
      syncToggleBtn.dataset.active = String(active);
      syncToggleBtn.textContent = active ? '停止同播' : '开启同播';
    }
    if (syncUnlockBtn) syncUnlockBtn.hidden = !(active && needsAudioUnlock);
    if (syncStatusEl) {
      syncStatusEl.dataset.active = String(active);
      if (!active) {
        syncStatusEl.textContent = '未开启 · 开启后手机与电脑同步播放同一首歌与同一秒';
      } else {
        const songTitle = roomState?.file && additionOrder.has(roomState.file)
          ? addedSongs[additionOrder.get(roomState.file)].title.split('—')[0].trim()
          : '';
        const linkTag = wsConnected ? '实时通道已连' : '局域/同源同步中';
        const peerTag = devices >= 2 ? `${devices} 台设备在线` : '等待另一台设备点开同播…';
        const absErr = Math.abs(driftMs);
        const driftTag = devices >= 2 && roomState?.playing
          ? (gliding || absErr > 55 ? ` · 微调贴合中 ${absErr}ms` : ` · 已对齐 ${absErr}ms`)
          : '';
        const trackTag = songTitle ? ` · 《${songTitle}》` : '';
        syncStatusEl.textContent = `${peerTag}（${linkTag}${driftTag}）${trackTag}`;
      }
    }
    refreshDebugWidgets(diagnostics);
  },
});

window.addEventListener('error', event => {
  multiSync?.recordError?.('window_error', event.error || event.message, {
    filename: event.filename || '',
    lineno: event.lineno || 0,
  });
});
window.addEventListener('unhandledrejection', event => {
  multiSync?.recordError?.('unhandled_rejection', event.reason);
});

function handleSyncBarButtonClick() {
  if (!multiSync.isActive()) {
    try { multiSync.enable({userGesture: true}); } catch (err) { multiSync.recordError('enable', err); }
    if (syncPopover) syncPopover.hidden = false;
    refreshDebugWidgets();
    return;
  }
  if (!syncPopover || syncPopover.hidden) {
    try { multiSync.unlockAndJoin(); } catch (err) { multiSync.recordError('unlockAndJoin', err); }
    if (syncPopover) syncPopover.hidden = false;
    refreshDebugWidgets();
  } else {
    syncPopover.hidden = true;
  }
}

document.querySelector('#mobile-sync-btn')?.addEventListener('click', handleSyncBarButtonClick);
document.querySelector('#idle-sync-btn')?.addEventListener('click', handleSyncBarButtonClick);
syncCloseBtn?.addEventListener('click', () => { syncPopover.hidden = true; });
syncUnlockBtn?.addEventListener('click', () => {
  try { multiSync.unlockAndJoin(); } catch (err) { multiSync.recordError('unlockBtn', err); }
});
syncToggleBtn?.addEventListener('click', () => {
  const nowActive = multiSync.toggle({userGesture: true});
  if (!nowActive && syncPopover) syncPopover.hidden = true;
});
syncPushBtn?.addEventListener('click', () => {
  const pushed = multiSync.pushLocalNow({userGesture: true});
  if (!pushed && syncStatusEl) {
    syncStatusEl.textContent = '请先在本机点选一首歌曲，再推送到其他设备';
  }
});
syncRoomInput?.addEventListener('change', () => {
  syncRoomInput.value = multiSync.setRoom(syncRoomInput.value, {userGesture: true});
});
syncRoomInput?.addEventListener('keydown', event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    syncRoomInput.value = multiSync.setRoom(syncRoomInput.value, {userGesture: true});
    syncRoomInput.blur();
  }
});
syncCopyBtn?.addEventListener('click', async () => {
  multiSync.setRoom(syncRoomInput.value, {userGesture: true});
  const link = multiSync.shareUrl();
  try {
    await navigator.clipboard.writeText(link);
    syncCopyBtn.textContent = '已复制';
    setTimeout(() => { syncCopyBtn.textContent = '复制链接'; }, 1600);
  } catch {
    syncRoomInput.value = multiSync.getRoom();
    syncCopyBtn.textContent = '频道 ' + multiSync.getRoom();
    setTimeout(() => { syncCopyBtn.textContent = '复制链接'; }, 1600);
  }
});
function buildSyncDiagPayload() {
  multiSync.flushLogs?.();
  return multiSync.exportLogText({
    deviceKind: flowLayout.matches ? 'mobile' : 'desktop',
    audioQuality,
    streamRevision: STREAM_REVISION,
  });
}
async function copyDiagLog(button, fallbackEl) {
  const text = buildSyncDiagPayload();
  let copied = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {}
  if (!copied) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
      document.body.append(ta);
      ta.focus();
      ta.select();
      copied = document.execCommand('copy');
      ta.remove();
    } catch {}
  }
  if (copied) {
    button.textContent = '已复制';
    if (fallbackEl) fallbackEl.hidden = true;
  } else {
    button.textContent = '请在下方长按复制';
    if (fallbackEl) {
      fallbackEl.value = text;
      fallbackEl.hidden = false;
      fallbackEl.focus();
      fallbackEl.select();
    }
  }
  setTimeout(() => { button.textContent = '复制全部日志'; }, 2000);
}
function downloadDiagLog() {
  const text = buildSyncDiagPayload();
  const blob = new Blob([text], {type: 'application/json;charset=utf-8'});
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = `sync-diag-${flowLayout.matches ? 'mobile' : 'desktop'}-${multiSync.getRoom()}-${Date.now()}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 5000);
}
function clearAllDiagLogs() {
  multiSync.clearLogs();
  if (syncFallbackText) { syncFallbackText.value = ''; syncFallbackText.hidden = true; }
  if (debugFallbackText) { debugFallbackText.value = ''; debugFallbackText.hidden = true; }
  refreshDebugWidgets();
}

syncCopyLogBtn?.addEventListener('click', () => copyDiagLog(syncCopyLogBtn, syncFallbackText));
syncClearLogBtn?.addEventListener('click', clearAllDiagLogs);
syncOffsetSlider?.addEventListener('input', () => {
  const v = multiSync.setManualOffsetMs(Number(syncOffsetSlider.value));
  if (syncOffsetVal) syncOffsetVal.textContent = `${v > 0 ? '+' : ''}${v}ms`;
});
syncOffsetResetBtn?.addEventListener('click', () => {
  const v = multiSync.setManualOffsetMs(0);
  if (syncOffsetSlider) syncOffsetSlider.value = String(v);
  if (syncOffsetVal) syncOffsetVal.textContent = '0ms';
});
if (syncOffsetSlider && syncOffsetVal) {
  const initOff = multiSync.getManualOffsetMs();
  syncOffsetSlider.value = String(initOff);
  syncOffsetVal.textContent = `${initOff > 0 ? '+' : ''}${initOff}ms`;
}
debugCopyBtn?.addEventListener('click', () => copyDiagLog(debugCopyBtn, debugFallbackText));
debugDlBtn?.addEventListener('click', downloadDiagLog);
debugClearBtn?.addEventListener('click', clearAllDiagLogs);
debugNoCorrectBtn?.addEventListener('click', () => {
  multiSync.setNoCorrectMode(!multiSync.isNoCorrectMode());
  refreshDebugWidgets();
});

// ?debug=1 顶部常驻日志按钮：面板只能手动点 × 关闭，点播放、切歌或点空白处都不会关闭
if (debugMode && debugTriggerBtn && debugPanel) {
  debugTriggerBtn.hidden = false;
  refreshDebugWidgets();
  debugTriggerBtn.addEventListener('click', () => {
    debugPanel.hidden = false;
    refreshDebugWidgets();
  });
  debugCloseBtn?.addEventListener('click', () => {
    debugPanel.hidden = true;
  });
  setInterval(() => {
    if (!debugPanel.hidden) refreshDebugWidgets();
  }, 500);
}

document.addEventListener('pointerdown', event => {
  if (!syncPopover || syncPopover.hidden) return;
  if (syncPopover.contains(event.target) || event.target.closest?.('.sync-button') || debugPanel?.contains(event.target) || event.target === debugTriggerBtn) return;
  syncPopover.hidden = true;
});
if (multiSync.hasAutoUrlRoom()) {
  multiSync.enable({userGesture: false});
  if (syncPopover) syncPopover.hidden = false;
}
