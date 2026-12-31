/* Adapter for the supplied Hi-Fi renderer. One selected file, one media element. */
(() => {
  let selected = null, loading = false, shouldPlay = false, failed = false;
  let saveCurrentPreferences = () => {};
  const notify = (state, message = '') => window.dispatchEvent(new CustomEvent('playliststate', {
    detail: { file: selected?.file, state, message }
  }));
  const statusLine = text => installLyrics(LyricTimeline.normalize([{text, source:'status'}]), false);
  const palettes = new Map(); let paletteGeneration = 0, paletteLayer = 0;
  // Evaluate the actual palette blended onto the dark stage in linear sRGB.
  function lyricContrast(palette, x, y) {
    let bg=[17,17,19];
    if(palette) {
      const spots=[[.6,0,.72,.24],[.82,.70,.64,.34],[.20,.35,.65,.46]];
      for(let i=0;i<spots.length;i++) { const [cx,cy,r,a]=spots[i], c=palette[2-i]||palette[0]; const distance=Math.hypot((x-cx)/r,(y-cy)/r); const t=Math.max(0,1-distance), alpha=a*t; bg=bg.map((v,j)=>v*(1-alpha)+c[j]*alpha); }
    }
    const linear=v=>{v/=255;return v<=.04045?v/12.92:Math.pow((v+.055)/1.055,2.4)};
    const luminance=.2126*linear(bg[0])+.7152*linear(bg[1])+.0722*linear(bg[2]);
    return (1.05/(luminance+.05)) >= ((luminance+.05)/.05) ? '#fff' : '#080808';
  }
  let activePalette=null;
  window.lyricContrastFor = y => lyricContrast(activePalette,.70,Math.max(0,Math.min(1,y)));

  const metaCache = new Map();
  async function fetchSongMeta(song, signal) {
    if (metaCache.has(song.detailsFile)) return metaCache.get(song.detailsFile);
    const response = await fetch(new URL(song.detailsFile, location.href), signal ? {signal, priority:'low'} : undefined);
    if (!response.ok) throw Error('暂未读取到歌曲信息');
    const meta = await response.json();
    metaCache.set(song.detailsFile, meta);
    return meta;
  }

  function mediaSessionHosts() {
    const hosts = [];
    if (typeof window !== 'undefined' && window.navigator?.mediaSession) hosts.push(window);
    try {
      if (typeof window !== 'undefined' && window.parent && window.parent !== window && window.parent.navigator?.mediaSession) {
        hosts.push(window.parent);
      }
    } catch {}
    return hosts;
  }

  let lastNavActionAt = 0;
  function dispatchMediaNavigate(direction) {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - lastNavActionAt < 150) return;
    lastNavActionAt = now;
    window.dispatchEvent(new CustomEvent('playlistnavigate', {detail: direction}));
  }

  function updateSystemMetadata({title = '', artist = '', album = '', cover = ''} = {}) {
    const fallbackIcon = new URL('../apple-touch-icon.png', location.href).href;
    const artwork = cover
      ? [{src: new URL(cover, location.href).href, sizes: '192x192', type: 'image/jpeg'}]
      : [{src: fallbackIcon, sizes: '180x180', type: 'image/png'}];
    for (const host of mediaSessionHosts()) {
      try {
        if (typeof host.MediaMetadata === 'function') {
          host.navigator.mediaSession.metadata = new host.MediaMetadata({
            title: title || '最爱的歌曲',
            artist: artist || '庞博约歌单',
            album: album || '',
            artwork,
          });
        }
      } catch {}
    }
  }

  function updateSystemPlaybackState() {
    if (!selected) return;
    const active = loading
      ? shouldPlay
      : Boolean(transport.intent || !audioEl.paused || ['playing','preparing','spinningUp','movingArm','loweringStylus'].includes(transport.state));
    const state = active ? 'playing' : 'paused';
    for (const host of mediaSessionHosts()) {
      try { host.navigator.mediaSession.playbackState = state; } catch {}
    }
  }

  function updateSystemPositionState() {
    if (!selected) return;
    const dur = Number.isFinite(audioEl.duration) && audioEl.duration > 0
      ? audioEl.duration
      : (typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : 0);
    if (dur <= 0) return;
    const rawPos = audioEl.ended ? 0 : (transport.busy && Number.isFinite(transport.resumeTime) ? transport.resumeTime : (audioEl.currentTime || 0));
    const position = Math.max(0, Math.min(dur, Number.isFinite(rawPos) ? rawPos : 0));
    const playbackRate = Number.isFinite(audioEl.playbackRate) && audioEl.playbackRate > 0 ? audioEl.playbackRate : 1;
    for (const host of mediaSessionHosts()) {
      try {
        host.navigator.mediaSession.setPositionState?.({duration: dur, playbackRate, position});
      } catch {}
    }
  }

  let programmaticDesktopSeek = false;
  function seekTrackTo(seconds, {fromSync = false} = {}) {
    if (!selected || !Number.isFinite(Number(seconds))) return;
    const dur = (Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : (typeof duration === 'number' && duration > 0 ? duration : 0));
    if (!audioEl.getAttribute('src')) {
      const startAt = Math.max(0, Number(seconds));
      selected = {...selected, startAt};
      select({...selected, repeatOne: audioEl.dataset.repeatOne === 'true'});
      return;
    }
    if (dur <= 0) return;
    if (fromSync) programmaticDesktopSeek = true;
    const target = Math.max(0, Math.min(dur, Number(seconds)));
    const resume = Boolean(transport.intent || !audioEl.paused);
    if (typeof seekTo === 'function') seekTo(target, resume);
    else transport.seek(target, resume);
    updateSystemPositionState();
  }

  function seekTrackSilent(seconds, resume = true) {
    if (!selected || !Number.isFinite(Number(seconds))) return;
    const dur = (Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : (typeof duration === 'number' && duration > 0 ? duration : 0));
    if (!audioEl.getAttribute('src') || dur <= 0) {
      seekTrackTo(seconds, {fromSync: true});
      return;
    }
    const target = Math.max(0, Math.min(dur - 0.05, Number(seconds)));
    if (transport.state === 'playing' && !transport.busy && resume) {
      programmaticDesktopSeek = true;
      transport.managedSeek = true;
      transport.resumeTime = target;
      try { audioEl.currentTime = target; } catch { programmaticDesktopSeek = false; }
      if (typeof syncFromMedia === 'function') syncFromMedia();
      updateSystemPositionState();
      return;
    }
    seekTrackTo(target, {fromSync: true});
  }

  function setPlaybackRate(rate = 1) {
    const clean = Number.isFinite(rate) ? Math.max(0.92, Math.min(1.08, rate)) : 1;
    try {
      if ('preservesPitch' in audioEl) audioEl.preservesPitch = true;
      if ('webkitPreservesPitch' in audioEl) audioEl.webkitPreservesPitch = true;
      if (Math.abs((audioEl.playbackRate || 1) - clean) > 0.0004) audioEl.playbackRate = clean;
    } catch {}
  }

  const mediaDiagCounts = { waiting: 0, stalled: 0, seeking: 0 };
  for (const evType of ['waiting', 'stalled', 'seeking']) {
    audioEl.addEventListener(evType, () => {
      if (selected && !transport.priming) {
        mediaDiagCounts[evType]++;
        window.dispatchEvent(new CustomEvent('playlistmediadiag', {
          detail: { type: evType, currentTime: audioEl.currentTime || 0, readyState: audioEl.readyState || 0 }
        }));
      }
    });
  }
  window.addEventListener('error', event => {
    window.dispatchEvent(new CustomEvent('playlistmediadiag', {
      detail: { type: 'js_error', message: event.message || String(event.error || ''), filename: event.filename || '', lineno: event.lineno || 0 }
    }));
  });
  window.addEventListener('unhandledrejection', event => {
    window.dispatchEvent(new CustomEvent('playlistmediadiag', {
      detail: { type: 'promise_rejection', name: event.reason?.name || '', message: event.reason?.message || String(event.reason || '') }
    }));
  });

  function getBufferedAhead(el, pos) {
    try {
      const b = el.buffered;
      if (!b || !b.length) return 0;
      for (let i = 0; i < b.length; i++) {
        if (pos >= b.start(i) - 0.5 && pos <= b.end(i) + 0.5) {
          return Math.max(0, b.end(i) - pos);
        }
      }
      return Math.max(0, b.end(b.length - 1) - pos);
    } catch { return 0; }
  }

  function getSnapshot() {
    const dur = (Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : (typeof duration === 'number' && duration > 0 ? duration : 0));
    const playing = Boolean(selected && (loading
      ? shouldPlay
      : (transport.intent || !audioEl.paused || ['playing','preparing','spinningUp','movingArm','loweringStylus'].includes(transport.state))));
    const audible = Boolean(selected && !loading && transport.state === 'playing' && !audioEl.paused && !transport.busy);
    const pos = !selected ? 0 : audioEl.ended ? 0 : (transport.busy && Number.isFinite(transport.resumeTime) ? transport.resumeTime : (audioEl.currentTime || 0));
    const cleanPos = Number.isFinite(pos) ? pos : 0;
    return {
      file: selected?.file || null,
      playing,
      audible,
      busy: Boolean(transport.busy),
      loading,
      currentTime: cleanPos,
      duration: Number.isFinite(dur) ? dur : 0,
      repeatOne: audioEl.dataset?.repeatOne === 'true',
      readyState: Number.isFinite(audioEl.readyState) ? audioEl.readyState : 0,
      networkState: Number.isFinite(audioEl.networkState) ? audioEl.networkState : 0,
      playbackRate: Number.isFinite(audioEl.playbackRate) ? audioEl.playbackRate : 1,
      bufferedAheadSec: Number(getBufferedAhead(audioEl, cleanPos).toFixed(2)),
      waitingCount: mediaDiagCounts.waiting,
      stalledCount: mediaDiagCounts.stalled,
      seekingCount: mediaDiagCounts.seeking,
    };
  }

  function seekTrackBy(deltaSeconds) {
    if (!selected || !Number.isFinite(Number(deltaSeconds))) return;
    const base = transport.busy && Number.isFinite(transport.resumeTime) ? transport.resumeTime : (audioEl.currentTime || 0);
    seekTrackTo(base + Number(deltaSeconds));
  }

  function playTrack() {
    if (!selected) return;
    if (failed) { select(selected); return; }
    if (!loading && !audioEl.getAttribute('src')) {
      select({...selected, repeatOne: audioEl.dataset.repeatOne === 'true'});
      return;
    }
    shouldPlay = true;
    if (loading) {
      notify('loading');
      updateSystemPlaybackState();
      return;
    }
    if (!transport.intent) togglePlay(true);
    updateSystemPlaybackState();
  }

  function bindSystemMediaControls() {
    const handlers = [
      ['play', () => playTrack()],
      ['pause', () => { pause(); updateSystemPlaybackState(); }],
      ['previoustrack', () => dispatchMediaNavigate(-1)],
      ['nexttrack', () => dispatchMediaNavigate(1)],
      ['seekto', details => { if (details && Number.isFinite(details.seekTime)) seekTrackTo(details.seekTime); }],
      ['seekbackward', null],
      ['seekforward', null],
    ];
    for (const host of mediaSessionHosts()) {
      for (const [action, handler] of handlers) {
        try {
          if (handler) host.navigator.mediaSession.setActionHandler(action, null);
          host.navigator.mediaSession.setActionHandler(action, handler);
        } catch {}
      }
    }
  }

  function clearSystemMediaControls() {
    const actions = ['play','pause','stop','previoustrack','nexttrack','seekto','seekbackward','seekforward'];
    for (const host of mediaSessionHosts()) {
      try { host.navigator.mediaSession.playbackState = 'none'; } catch {}
      for (const action of actions) {
        try { host.navigator.mediaSession.setActionHandler(action, null); } catch {}
      }
    }
  }

  async function setAmbient(song) {
    const generation=++paletteGeneration;
    let palette=palettes.get(song.file);
    let meta=null;
    try { meta = await fetchSongMeta(song); } catch {}
    if (generation === paletteGeneration && selected?.file === song.file && meta) {
      const [fallbackTitle, ...fallbackArtists] = song.title.split('—');
      updateSystemMetadata({
        title: meta.title || fallbackTitle.trim(),
        artist: meta.artist || fallbackArtists.join('—').trim(),
        album: meta.album || '',
        cover: meta.cover || '',
      });
    }
    if (palette === undefined) {
      palette=null;
      try {
        if (!meta?.cover) throw Error('no cover');
        const img=new Image(); img.src=new URL(meta.cover,location.href).href;
        await new Promise((resolve,reject)=>{img.onload=resolve;img.onerror=reject;});
        const canvas=document.createElement('canvas'); canvas.width=canvas.height=32; const ctx=canvas.getContext('2d',{willReadFrequently:true}); ctx.drawImage(img,0,0,32,32);
        const data=ctx.getImageData(0,0,32,32).data, buckets=new Map();
        for(let i=0;i<data.length;i+=4) {const r=data[i],g=data[i+1],b=data[i+2]; if(data[i+3]<128 || Math.max(r,g,b)<25)continue;const key=[r,g,b].map(x=>Math.floor(x/48)).join(',');const v=buckets.get(key)||[0,0,0,0];v[0]+=r;v[1]+=g;v[2]+=b;v[3]++;buckets.set(key,v);}
        palette=[...buckets.values()].sort((a,b)=>b[3]-a[3]).slice(0,3).map(v=>v.slice(0,3).map(x=>Math.round(x/v[3]))); if (!palette.length) palette=null;
      } catch {} palettes.set(song.file,palette);
    }
    if(generation!==paletteGeneration) return;
    activePalette=palette;
    const layers=document.querySelectorAll?.('.album-ambient'); if (!layers || layers.length < 2) return;
    const next=1-paletteLayer; const layer=layers[next];
    const color=(i,a)=>{const c=palette?.[i] || palette?.[0];return c ? `rgba(${c.join(',')},${a})` : 'transparent';};
    layer.style.background=palette ? `radial-gradient(ellipse at 20% 35%,${color(0,.46)},transparent 65%),radial-gradient(ellipse at 82% 70%,${color(1,.34)},transparent 64%),radial-gradient(ellipse at 60% 0%,${color(2,.24)},transparent 72%)` : 'transparent';
    layer.classList.add('visible');layers[paletteLayer].classList.remove('visible');paletteLayer=next;
  }
  function setRepeatOne(value) {
    const enabled = Boolean(value);
    if (selected) selected = {...selected, repeatOne: enabled};
    audioEl.dataset.repeatOne = String(enabled);
    document.getElementById('btn-repeat-one').setAttribute('aria-pressed', String(enabled));
  }
  async function select(song, {autoplay = true} = {}) {
    saveCurrentPreferences();
    selected = song; failed = false; setAmbient(song);
    const requestedURL = new URL(song.audioFile || song.file, location.href).href;
    const prebuffered = audioEl.dataset.prebufferSrc === requestedURL && audioEl.src === requestedURL;
    delete audioEl.dataset.prebufferSrc;
    const generation = clearCurrentTrack(prebuffered), signal = trackAbort.signal;
    const valid = () => generation === trackGeneration && !signal.aborted;
    const [title, ...artists] = song.title.split('—');
    const artist = artists.join('—').trim();
    loading = true; shouldPlay = autoplay; currentAudioFile = null; isDemoMode = false;
    setPlaybackRate(1);
    bindSystemMediaControls();
    updateTrackLabels(title.trim(), artist); updateAlbumCover(null);
    updateSystemMetadata({title: title.trim(), artist});
    updateSystemPlaybackState();
    statusLine(autoplay ? '正在加载这张唱片…' : ''); setLyricsStatus(autoplay ? '正在连接音频' : ''); notify(autoplay ? 'loading' : 'paused');
    if (!autoplay) {
      // A restored selection displays its controls immediately. Defer even
      // assigning the media URL until a real play gesture (Safari may fetch
      // metadata despite preload=none).
      setRepeatOne(song.repeatOne === true);
      saveCurrentPreferences = () => {};
      loading = false; updateSystemPlaybackState(); notify('paused'); return;
    }
    let revision = timelineRevision;
    const fail = message => {
      if (!valid() || failed) return;
      loading = false; shouldPlay = false; failed = true;
      // Stop both media buffering and optional metadata work. A retry gets a
      // fresh generation, so delayed events cannot replace the next selection.
      trackAbort.abort();
      transport.pause(); audioEl.removeAttribute('src'); audioEl.load();
      statusLine(message); setLyricsStatus(message); notify('error', message);
    };
    if (autoplay) ensureMediaConnection().catch(() => {});
    try {
      const url = new URL(requestedURL);
      const isSameOriginBlob = url.protocol === 'blob:' && url.origin === location.origin;
      const isSameOriginSong = url.origin === location.origin && url.pathname.startsWith(new URL('./', location.href).pathname);
      if (!isSameOriginBlob && !isSameOriginSong) throw Error('无效的歌曲地址');
      currentTrackMeta = {title:title.trim(), artist, album:''};
      // Let the media engine stream/range-request the original URL. Never gate
      // playback on downloading a complete MP3 or on a lyrics service response.
      setRepeatOne(song.repeatOne === true);
      let pendingPosition = Number.isFinite(song.startAt) ? Math.max(0, song.startAt) : 0;
      const applyPosition = () => {
        if (!valid()) return;
        const liveTarget = typeof song.liveStartAt === 'function' ? song.liveStartAt(audioEl.duration) : null;
        const desired = Number.isFinite(liveTarget) ? Math.max(0, liveTarget) : pendingPosition;
        if (desired > 0 && Number.isFinite(audioEl.duration)) {
          const target = Math.min(desired, Math.max(0, audioEl.duration - .1));
          programmaticDesktopSeek = true;
          transport.managedSeek = true; transport.resumeTime = target; audioEl.currentTime = target;
          syncFromMedia();
        }
        pendingPosition = 0;
      };
      audioEl.addEventListener('loadedmetadata', applyPosition, {signal});
      if (!prebuffered) {audioEl.preload = autoplay ? 'auto' : 'none';audioEl.src = url.href;audioEl.load();}
      else if (audioEl.readyState >= 1) applyPosition();
      let lastSave = 0;
      const savePosition = force => {
        if (!valid() || pendingPosition > 0 || transport.priming || audioEl.readyState < 1) return;
        if (force || performance.now() - lastSave >= 5000) {
          lastSave = performance.now();
          // WebKit can briefly report the old decoder clock while the arm
          // repositions. Save the transport's seek target until it is settled.
          const position = audioEl.ended ? 0 : transport.busy ? transport.resumeTime : audioEl.currentTime;
          window.dispatchEvent(new CustomEvent('playlistpreferences', {detail: {file: song.file,
            position, repeatOne: audioEl.dataset.repeatOne === 'true'}}));
        }
      };
      saveCurrentPreferences = () => savePosition(true);
      audioEl.addEventListener('timeupdate', () => savePosition(false), {signal});
      for (const type of ['pause','seeked','ended']) audioEl.addEventListener(type, () => savePosition(true), {signal});
      audioEl.addEventListener('seeked', () => {
        const wasProgrammatic = programmaticDesktopSeek;
        programmaticDesktopSeek = false;
        if (!wasProgrammatic && valid() && !transport.priming && pendingPosition <= 0) {
          const pos = transport.busy && Number.isFinite(transport.resumeTime) ? transport.resumeTime : (audioEl.currentTime || 0);
          window.dispatchEvent(new CustomEvent('playlistseeked', {detail: {file: song.file, position: pos}}));
        }
      }, {signal});
      for (const type of ['loadedmetadata','play','playing']) {
        audioEl.addEventListener(type, () => bindSystemMediaControls(), {signal});
      }
      for (const type of ['loadedmetadata','durationchange','timeupdate','playing','pause','seeked','ratechange','ended']) {
        audioEl.addEventListener(type, () => {
          updateSystemPositionState();
          updateSystemPlaybackState();
        }, {signal});
      }

      let lastTime = audioEl.currentTime, lastAdvance = performance.now();
      let waitingSince = null, tagsStarted = false;
      let stallRecoveries = 0, lastRecoveryAt = -Infinity;
      let lastCheck = performance.now(), foregroundAt = lastCheck;
      const resetWatchdog = () => {
        lastCheck = foregroundAt = lastAdvance = performance.now();
        lastTime = audioEl.currentTime; waitingSince = null;
      };
      const mediaError = () => fail('音频连接失败，请点击重试');
      const stateError = event => {
        if (event.detail.state === 'error') fail(transport.error || '播放失败，请点击重试');
      };
      const watchdog = setInterval(() => {
        if (!valid()) return;
        const now = performance.now();
        if (audioEl.currentTime !== lastTime) {
          lastTime = audioEl.currentTime;
          lastAdvance = now;
          stallRecoveries = 0;
        }
        // Suspended tabs and idle graphics are not audio failures. Only count
        // continuous foreground playback stalls, allowing time to resume.
        const suspended = now - lastCheck > 2500;
        lastCheck = now;
        if (document.hidden || suspended) {resetWatchdog(); return;}
        if (!transport.intent || audioEl.ended || !tonearmMetalLighting.ready || now - foregroundAt < 2000) {
          waitingSince = null; return;
        }
        const audible = transport.state === 'playing' && !audioEl.paused && now - lastAdvance < 2000;
        if (audible) {
          waitingSince = null;
          if (!tagsStarted) {
            tagsStarted = true;
            if (revision === timelineRevision) {
              statusLine('正在读取歌词，音乐继续播放'); revision = timelineRevision;
            }
            loadTrackDetails(song, {signal, valid, revision, title:title.trim(), artist});
          }
        } else {
          waitingSince ??= now;
          const stalledMs = now - waitingSince;
          if (stalledMs >= 1500) ensureMediaConnection().catch(() => {});
          if (transport.state === 'playing' && stalledMs >= 5500 && stallRecoveries < 2 && now - lastRecoveryAt >= 8000) {
            stallRecoveries++;
            lastRecoveryAt = now;
            const stuckAt = Math.max(0, Number.isFinite(audioEl.currentTime) && audioEl.currentTime > 0 ? audioEl.currentTime : (transport.resumeTime || 0));
            pendingPosition = stuckAt;
            transport.managedSeek = true;
            transport.resumeTime = stuckAt;
            const retryUrl = new URL(url.href);
            if (retryUrl.protocol !== 'blob:') retryUrl.searchParams.set('retry', String(stallRecoveries));
            transport.pauseMediaInternally?.();
            audioEl.preload = 'auto';
            audioEl.src = retryUrl.href;
            audioEl.load();
            audioEl.addEventListener('canplay', () => {
              if (valid() && transport.intent && audioEl.paused) {
                if (typeof transport.recoverActivePlayback === 'function') transport.recoverActivePlayback();
                else { try { Promise.resolve(audioEl.play?.()).catch(() => {}); } catch {} }
              }
            }, {once: true, signal});
          }
          if (stalledMs >= 30000) fail('音频连接超时，请点击重试');
        }
      }, 500);
      document.addEventListener('visibilitychange', resetWatchdog);
      window.addEventListener('pageshow', resetWatchdog);
      audioEl.addEventListener('error', mediaError);
      document.addEventListener('transportstatechange', stateError);
      signal.addEventListener('abort', () => {
        clearInterval(watchdog);
        document.removeEventListener('visibilitychange', resetWatchdog);
        window.removeEventListener('pageshow', resetWatchdog);
        audioEl.removeEventListener('error', mediaError);
        document.removeEventListener('transportstatechange', stateError);
      }, {once:true});
      loading = false;
      if (shouldPlay) transport.play(true); else notify('paused');
      updateSystemPlaybackState();
    } catch (error) {
      fail(error.message);
    }
  }
  const LYRICS_REVISION = 'af2056e53449';
  let lyricsIndexRequest;
  function readLyricsIndex() {
    if (!lyricsIndexRequest) {
      lyricsIndexRequest = fetch('lyrics/index.json?v=' + LYRICS_REVISION).then(response => {
        if (!response.ok) throw Error('未能读取本地歌词目录');
        return response.json();
      }).catch(error => { lyricsIndexRequest = null; throw error; });
    }
    return lyricsIndexRequest;
  }
  async function loadTrackDetails(song, {signal, valid, revision, title, artist}) {
    // Read a tiny build-time sidecar, never a second copy of the full song.
    const details = new AbortController();
    const abort = () => details.abort();
    signal.addEventListener('abort', abort, {once:true});
    const timer = setTimeout(abort, 15000);
    try {
      const meta = await fetchSongMeta(song, details.signal);
      if (!valid()) return;
      currentTrackMeta = {title, lookupTitle:meta.title || title, artist:meta.artist || artist, album:meta.album || ''};
      updateSystemMetadata({
        title: meta.title || title,
        artist: meta.artist || artist,
        album: meta.album || '',
        cover: meta.cover || '',
      });
      // A small thumbnail can wait until there is a playback buffer to spare.
      if (meta.cover) {
        let coverTimer;
        const showCover = () => {
          if (!valid()) {clearInterval(coverTimer); return;}
          const buffered = audioEl.buffered;
          const end = buffered.length ? buffered.end(buffered.length - 1) : 0;
          if (end - audioEl.currentTime >= 15 || end >= audioEl.duration - .1) {
            clearInterval(coverTimer); updateAlbumCover(new URL(meta.cover, location.href).href);
          }
        };
        coverTimer = setInterval(showCover, 1000);
        signal.addEventListener('abort', () => clearInterval(coverTimer), {once:true});
        showCover();
      }
      if (revision !== timelineRevision) return;
      const index = await readLyricsIndex();
      if (!valid() || revision !== timelineRevision) return;
      const entry = index[song.file];
      const local = entry?.audioHash === meta.sourceHash ? entry : null;
      let text = meta.lyrics || meta.embedded?.plain || '';
      if (local?.file) {
        const response = await fetch('lyrics/' + local.file, {signal: details.signal});
        if (!response.ok) throw Error('未能读取本地歌词文件');
        text = await response.text();
      }
      if (!valid() || revision !== timelineRevision) return;
      let rows = LyricTimeline.parse(text, duration || Infinity);
      if (!local?.file && meta.embedded?.entries) {
        rows = LyricTimeline.normalize(EmbeddedLyrics.lines(meta.embedded.entries, rows), duration || Infinity);
      }
      if (rows.length) {
        lyricSourceInfo = {type: 'local-LRC', timing: local?.status};
        installLyrics(rows, false);
        syncFromMedia();
        setLyricsStatus(local?.status === 'estimated' ? '本地歌词 · 时间为估算' : '本地歌词', local?.source || '');
      } else {
        const message = local?.status === 'instrumental' ? '纯音乐' : '暂无本地歌词';
        statusLine(message);
        setLyricsStatus(message);
      }
    } catch (error) {
      if (valid() && revision === timelineRevision) {
        statusLine('暂未加载歌词，先听听旋律。');
        setLyricsStatus('歌词暂不可用，音乐继续播放', error.message);
      }
    } finally {
      clearTimeout(timer); signal.removeEventListener('abort', abort);
    }
  }
  function toggle() {
    if (!selected) return;
    if (!loading && !failed && !audioEl.getAttribute('src')) {
      select({...selected, repeatOne:audioEl.dataset.repeatOne === 'true'}); return;
    }
    if (loading) { shouldPlay = !shouldPlay; notify(shouldPlay ? 'loading' : 'paused'); return; }
    togglePlay();
  }
  function pause() { shouldPlay = false; transport.pause(); }
  document.getElementById('btn-play').addEventListener('click', event => {
    if (!failed && !loading && !(selected && !audioEl.getAttribute('src'))) return;
    event.stopImmediatePropagation();
    if (failed) select(selected); else toggle();
  }, true);
  window.addEventListener('keydown', event => {
    if (event.target.matches('input,textarea,select,[contenteditable=true]')) return;
    if (event.key === 'MediaTrackPrevious') { event.preventDefault(); dispatchMediaNavigate(-1); return; }
    if (event.key === 'MediaTrackNext') { event.preventDefault(); dispatchMediaNavigate(1); return; }
    if (event.key === 'MediaPlayPause') { event.preventDefault(); toggle(); return; }
    if (event.key === 'MediaPlay') { event.preventDefault(); playTrack(); return; }
    if (event.key === 'MediaPause') { event.preventDefault(); pause(); updateSystemPlaybackState(); return; }
    if (event.key === 'MediaStop') { event.preventDefault(); if (typeof stopTransport === 'function') stopTransport(); else pause(); updateSystemPlaybackState(); return; }
    if (!event.metaKey && !event.ctrlKey && !event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight') && event.target.id !== 'vis-canvas') {
      event.preventDefault();
      dispatchMediaNavigate(event.key === 'ArrowLeft' ? -1 : 1);
      return;
    }
    if (event.code === 'Space' && (failed || loading || (selected && !audioEl.getAttribute('src')))) {
      event.preventDefault(); event.stopImmediatePropagation();
      if (failed) select(selected); else toggle();
    } else if (event.key === 'Escape' && loading) {shouldPlay=false;updateSystemPlaybackState();notify('paused');}
  }, true);
  document.addEventListener('transportstatechange', event => {
    updateSystemPlaybackState();
    updateSystemPositionState();
    if (!loading && !failed) notify(event.detail.state, transport.error || '');
  });
  for (const [id, direction] of [['btn-prev',-1], ['btn-next',1]]) {
    const button = document.getElementById(id);
    button.title = direction < 0 ? '上一首歌曲' : '下一首歌曲';
    button.setAttribute('aria-label', button.title);
    button.addEventListener('click', event => {
      event.stopImmediatePropagation();
      window.dispatchEvent(new CustomEvent('playlistnavigate', {detail:direction}));
    }, true);
  }
  document.getElementById('btn-shuffle').addEventListener('click', () => window.dispatchEvent(new CustomEvent('playlistnavigate', {detail:'shuffle'})));
  audioEl.addEventListener('ended', () => { if (selected && audioEl.dataset.repeatOne !== 'true') window.dispatchEvent(new CustomEvent('playlistnavigate', {detail:'ended'})); });
  for (const type of ['playing', 'seeked']) {
    audioEl.addEventListener(type, () => {
      window.dispatchEvent(new CustomEvent('playlistmediadiag', {detail: {type, currentTime: Number((audioEl.currentTime || 0).toFixed(3)), readyState: audioEl.readyState || 0}}));
    });
  }
  // The site owns track selection; standalone audio drag-and-drop is disabled.
  for (const type of ['dragover','drop']) window.addEventListener(type, event => { event.preventDefault(); event.stopImmediatePropagation(); }, true);
  document.getElementById('btn-repeat-one').addEventListener('click', () => {
    const enabled = audioEl.dataset.repeatOne === 'true';
    if (selected) selected = {...selected, repeatOne: enabled};
    window.dispatchEvent(new CustomEvent('playlistpreferences', {detail: {file:selected?.file ?? null, repeatOne:enabled}}));
  });
  const syncBtn = document.getElementById('btn-multi-sync');
  syncBtn?.addEventListener('click', () => {
    ensureMediaConnection().catch(() => {});
    window.dispatchEvent(new CustomEvent('playlistmultisync', {detail: 'toggle'}));
  });
  function setMultiSync({active = false, devices = 1} = {}) {
    syncBtn?.setAttribute('aria-pressed', String(Boolean(active)));
    if (syncBtn) syncBtn.title = active ? `多设备同播已开启（${devices} 台设备）` : '多设备同播';
    const dot = document.getElementById('deck-sync-dot');
    if (dot) dot.hidden = !(active && devices >= 2);
  }
  window.addEventListener('pagehide', () => saveCurrentPreferences());
  window.vinylPlayer = {select, play: playTrack, toggle, pause, seekTo: seekTrackTo, seekSilent: seekTrackSilent, seekBy: seekTrackBy, setPlaybackRate, getSnapshot, setMultiSync, unlock: () => ensureMediaConnection().catch(() => {}), setShuffle(value) { document.getElementById('btn-shuffle').setAttribute('aria-pressed', String(Boolean(value))); }, setRepeatOne, save: () => saveCurrentPreferences(), destroy() {selected=null; clearSystemMediaControls(); clearCurrentTrack(); currentAudioFile=null; updateAlbumCover(null);}};
  updateTrackLabels('最爱的歌曲', '选择一首，开始听');
  statusLine('从右侧选择一首歌'); setLyricsStatus('');
})();
