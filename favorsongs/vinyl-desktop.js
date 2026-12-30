// Loaded on desktop selection or restoration, with audio deferred until play.
// The iframe isolates the
// reference player's renderer and wheel gestures from the playlist controls.
export function createVinylPlayer({onState, onNavigate, onPreferences, onMultiSync, onSeeked, onMediaDiag}) {
  let frame, pending, selected, playerAPI, state = 'idle', disposed = false, latestSyncInfo = null;
  const stage = document.querySelector('#vinyl-stage');
  function ready() {
    if (pending) return pending;
    stage.classList.add('is-loading');
    pending = new Promise((resolve, reject) => {
      frame = document.createElement('iframe');
      frame.title = '黑胶播放器与同步歌词'; frame.allow = 'autoplay';
      const timer = setTimeout(() => reject(Error('播放器加载超时，请重试')), 30000);
      frame.addEventListener('load', () => {
        clearTimeout(timer);
        if (disposed) return reject(Error('播放器已关闭'));
        const win = frame.contentWindow;
        if (!win.vinylPlayer) return reject(Error('播放器未能初始化，请重试'));
        win.addEventListener('playliststate', event => {
          if (disposed || event.detail.file !== selected?.file) return;
          state = event.detail.state; onState(event.detail);
        });
        win.addEventListener('playlistnavigate', event => onNavigate(event.detail));
        win.addEventListener('playlistpreferences', event => {
          if (!disposed && (event.detail.file === null || event.detail.file === selected?.file)) onPreferences?.(event.detail);
        });
        win.addEventListener('playlistmultisync', event => {
          if (!disposed) onMultiSync?.(event.detail);
        });
        win.addEventListener('playlistseeked', event => {
          if (!disposed && event.detail?.file === selected?.file) onSeeked?.(event.detail);
        });
        win.addEventListener('playlistmediadiag', event => {
          if (!disposed) onMediaDiag?.(event.detail);
        });
        stage.classList.remove('is-loading'); stage.classList.add('is-ready');
        playerAPI = win.vinylPlayer;
        if (latestSyncInfo) playerAPI.setMultiSync?.(latestSyncInfo);
        resolve(playerAPI);
      }, {once:true});
      frame.src = new URL('./vinyl-player.html?v=05ded6a9d2af', import.meta.url).href;
      stage.append(frame);
    });
    return pending;
  }
  return {
    async select(song, {autoplay = true} = {}) {
      if (disposed) return;
      if (selected?.file === song.file && selected?.audioFile === song.audioFile && state !== 'error') {
        if (playerAPI) { if (autoplay) playerAPI.toggle(); return; }
        const player = await ready(); if (!disposed && autoplay) player.toggle(); return;
      }
      selected = song; state = autoplay ? 'loading' : 'paused';
      onState({file:song.file, state});
      try {
        const player = await ready();
        if (!disposed && selected === song) await player.select(song, {autoplay});
      } catch (error) {
        if (disposed || selected !== song) return;
        state = 'error'; onState({file:song.file,state,message:error.message,resetMedia:true});
        frame?.remove(); frame = null; pending = null; playerAPI = null;
        stage.classList.remove('is-ready','is-loading');
      }
    },
    setShuffle(value) { if (playerAPI) playerAPI.setShuffle(value); else ready().then(player => { if (!disposed) player.setShuffle(value); }).catch(() => {}); },
    setRepeatOne(value) { if (playerAPI) playerAPI.setRepeatOne(value); else ready().then(player => { if (!disposed) player.setRepeatOne(value); }).catch(() => {}); },
    setMultiSync(info) { latestSyncInfo = info; playerAPI?.setMultiSync?.(info); },
    setPlaybackRate(rate) { playerAPI?.setPlaybackRate?.(rate); },
    getSnapshot() { return playerAPI?.getSnapshot?.() || { file: selected?.file || null, playing: state === 'playing' || state === 'loading', audible: false, busy: state === 'loading', loading: state === 'loading', currentTime: 0, duration: 0, repeatOne: false }; },
    unlock() { playerAPI?.unlock?.(); },
    play() { playerAPI?.play?.(); },
    toggle() { playerAPI?.toggle?.(); },
    pause() { playerAPI?.pause?.(); },
    seekTo(seconds, opts) { playerAPI?.seekTo?.(seconds, opts); },
    seekSilent(seconds, resume) { if (playerAPI?.seekSilent) playerAPI.seekSilent(seconds, resume); else playerAPI?.seekTo?.(seconds, {fromSync: true}); },
    seekBy(delta) { playerAPI?.seekBy?.(delta); },
    save() { frame?.contentWindow?.vinylPlayer?.save(); },
    destroy() {
      disposed = true; frame?.contentWindow?.vinylPlayer?.destroy(); frame?.remove();
      stage.classList.remove('is-ready','is-loading');
    }
  };
}
