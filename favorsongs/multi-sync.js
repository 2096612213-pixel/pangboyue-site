// 多设备同播同步引擎（针对 iOS Safari 5G 移动网络与桌面黑胶双端深度优化）：
// 1. 直接对等时钟校准（WebSocket Peer-to-Peer 最小 RTT 滤波）：直接测量本机与当前广播源设备的单跳钟差，彻底绕开跨网 HTTP 轮询抖动；
// 2. 元数据就绪实时重算目标点：消除 5G 加载原音质音频首包耗时（0.5~2s）造成的起步落后；
// 3. 单步迟滞锁相环（Hysteresis PLL）：严禁高频反复改写 iOS AVPlayer 的 playbackRate 或周期心跳强行 seek，一次平滑贴合进 20ms 后完全放手原生硬件解码。

const SYNC_CODE_VERSION = 'sync-20261231-6';
const IS_IOS_OR_MOBILE = typeof navigator !== 'undefined' && (
  /iPhone|iPad|iPod|Android|Mobile/i.test(navigator.userAgent || '') ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
);
const DEVICE_KIND = IS_IOS_OR_MOBILE ? 'mobile' : 'desktop';
const MAX_SEEK_COMP_SEC = IS_IOS_OR_MOBILE ? 0.35 : 0.15;
const SYNC_OFFSET_STORAGE_KEY = 'favorite-playlist-sync-offset-ms-v1';
const PEER_TTL_MS = 15000;
const PREP_DEBOUNCE_MS = 280;
const SYNC_ROOM_KEY = 'favorite-playlist-sync-room-v1';
const SYNC_LOG_STORAGE_KEY = 'favorite-playlist-sync-diag-log-v1';
const MAX_LOG_ENTRIES = 500;
const DEFAULT_ROOM = '1337';
const ROOM_RE = /^[A-Z0-9]{3,12}$/;
const BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker-cn.emqx.io:8084/mqtt',
  'wss://test.mosquitto.org:8081',
];

function randomId(prefix = 'dev') {
  const bytes = new Uint8Array(5);
  try { crypto.getRandomValues(bytes); } catch {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return `${prefix}_${Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')}`;
}

function encodeUTF8(str) {
  return new TextEncoder().encode(str);
}

function mqttString(str) {
  const bytes = encodeUTF8(str);
  return [bytes.length >> 8, bytes.length & 0xff, ...bytes];
}

function mqttVarLen(len) {
  const out = [];
  do {
    let digit = len % 128;
    len = Math.floor(len / 128);
    if (len > 0) digit |= 0x80;
    out.push(digit);
  } while (len > 0);
  return out;
}

function mqttPacket(typeFlags, body) {
  return new Uint8Array([typeFlags, ...mqttVarLen(body.length), ...body]);
}

// 经典 NTP 最小往返时延滤波器：排队延迟只会单向增大 RTT，因此仅取最低 RTT 的样本计算钟差，绝不被 5G 偶发抖动带偏
function createNtpFilter() {
  const samples = [];
  return {
    offset: 0,
    bestRtt: Infinity,
    count: 0,
    add(rtt, offset) {
      if (!Number.isFinite(rtt) || !Number.isFinite(offset) || rtt < 0 || rtt > 4000) return;
      samples.push({ rtt, offset, at: Date.now() });
      if (samples.length > 10) samples.shift();
      const sorted = [...samples].sort((a, b) => a.rtt - b.rtt);
      const top = sorted.slice(0, Math.min(3, sorted.length));
      this.bestRtt = sorted[0].rtt;
      // 取最低 RTT 前 1~3 个样本的中位数
      const offsets = top.map(s => s.offset).sort((a, b) => a - b);
      this.offset = offsets[Math.floor(offsets.length / 2)];
      this.count = samples.length;
    },
    reset() {
      samples.length = 0;
      this.offset = 0;
      this.bestRtt = Infinity;
      this.count = 0;
    },
  };
}

function createMqttMesh({ clientId, getTopics, onMessage, onStatus }) {
  let ws = null;
  let brokerIndex = 0;
  let pingTimer = 0;
  let reconnectTimer = 0;
  let active = false;
  let connected = false;
  let packetId = 1;

  function cleanupSocket() {
    clearInterval(pingTimer);
    pingTimer = 0;
    connected = false;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try { if (ws.readyState === WebSocket.OPEN) ws.send(new Uint8Array([0xe0, 0x00])); } catch {}
      try { ws.close(); } catch {}
      ws = null;
    }
  }

  function scheduleReconnect(delay = 1500) {
    clearTimeout(reconnectTimer);
    if (!active) return;
    reconnectTimer = setTimeout(() => {
      brokerIndex = (brokerIndex + 1) % BROKERS.length;
      connect();
    }, delay);
  }

  function subscribeCurrentTopics() {
    if (!ws || ws.readyState !== WebSocket.OPEN || !connected) return;
    for (const topic of getTopics()) {
      const id = (packetId++ & 0x7fff) || 1;
      ws.send(mqttPacket(0x82, [id >> 8, id & 0xff, ...mqttString(topic), 0]));
    }
  }

  function connect() {
    cleanupSocket();
    if (!active || typeof WebSocket === 'undefined') return;
    const url = BROKERS[brokerIndex % BROKERS.length];
    try {
      ws = new WebSocket(url, 'mqtt');
      ws.binaryType = 'arraybuffer';
    } catch {
      scheduleReconnect(2000);
      return;
    }
    const connectWatch = setTimeout(() => {
      if (!connected) {
        cleanupSocket();
        scheduleReconnect(1100);
      }
    }, 5000);

    ws.onopen = () => {
      if (!ws) return;
      const cid = `${clientId}_${Math.random().toString(36).slice(2, 6)}`;
      ws.send(mqttPacket(0x10, [...mqttString('MQTT'), 4, 0x02, 0, 25, ...mqttString(cid)]));
    };

    ws.onmessage = event => {
      const data = new Uint8Array(event.data);
      let offset = 0;
      while (offset < data.length) {
        const header = data[offset++];
        let multiplier = 1, remLen = 0, encoded;
        do {
          if (offset >= data.length) return;
          encoded = data[offset++];
          remLen += (encoded & 0x7f) * multiplier;
          multiplier *= 128;
        } while (encoded & 0x80);
        const end = offset + remLen;
        if (end > data.length) return;
        const type = header >> 4;
        if (type === 2) {
          clearTimeout(connectWatch);
          if (data[offset + 1] === 0) {
            connected = true;
            subscribeCurrentTopics();
            onStatus?.(true);
            clearInterval(pingTimer);
            pingTimer = setInterval(() => {
              try {
                if (ws?.readyState === WebSocket.OPEN) ws.send(new Uint8Array([0xc0, 0x00]));
              } catch {}
            }, 20000);
          } else {
            cleanupSocket();
            scheduleReconnect(1800);
          }
        } else if (type === 3) {
          const qos = (header >> 1) & 0x03;
          const topicLen = (data[offset] << 8) | data[offset + 1];
          let cursor = offset + 2;
          const topic = new TextDecoder().decode(data.slice(cursor, cursor + topicLen));
          cursor += topicLen;
          if (qos > 0) cursor += 2;
          const payload = new TextDecoder().decode(data.slice(cursor, end));
          if (payload) {
            try { onMessage(topic, JSON.parse(payload), Boolean(header & 0x01)); } catch {}
          }
        }
        offset = end;
      }
    };

    ws.onerror = () => clearTimeout(connectWatch);
    ws.onclose = () => {
      clearTimeout(connectWatch);
      const wasConnected = connected;
      cleanupSocket();
      if (wasConnected) onStatus?.(false);
      scheduleReconnect(1500);
    };
  }

  return {
    start() {
      if (active) return;
      active = true;
      connect();
    },
    stop() {
      active = false;
      clearTimeout(reconnectTimer);
      cleanupSocket();
      onStatus?.(false);
    },
    resubscribe() {
      if (connected) subscribeCurrentTopics();
    },
    publish(topic, value, retain = false) {
      if (!connected || !ws || ws.readyState !== WebSocket.OPEN) return false;
      try {
        const bytes = encodeUTF8(JSON.stringify(value));
        ws.send(mqttPacket(retain ? 0x31 : 0x30, [...mqttString(topic), ...bytes]));
        return true;
      } catch {
        return false;
      }
    },
    isConnected: () => connected,
  };
}

export function createMultiDeviceSync(adapter) {
  const clientId = randomId('pby');
  let storage;
  try { storage = localStorage; } catch {}

  function normalizeRoom(code) {
    const cleaned = String(code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
    return ROOM_RE.test(cleaned) ? cleaned : DEFAULT_ROOM;
  }

  const urlParams = new URLSearchParams(typeof location !== 'undefined' ? location.search : '');
  const urlSyncRoom = urlParams.get('sync') ? normalizeRoom(urlParams.get('sync')) : '';

  let room = urlSyncRoom || DEFAULT_ROOM;
  if (!urlSyncRoom && adapter.hasStorageConsent?.()) {
    try {
      const savedRoom = storage?.getItem(SYNC_ROOM_KEY);
      if (savedRoom) room = normalizeRoom(savedRoom);
    } catch {}
  }

  let active = false;
  let wsConnected = false;
  let needsAudioUnlock = false;
  let roomState = null;
  let localSeq = 0;

  const serverClock = createNtpFilter();
  let serverAnchorMs = 0;
  let serverAnchorPerf = 0;
  let hasServerAnchor = false;
  const peers = new Map(); // peerId -> { seenAt, driftMs, deviceKind }
  let apiPeerCount = 0;

  let suppressUntil = 0;
  let suppressStateUntil = 0;
  let pllTimer = 0;
  let pollTimer = 0;
  let heartbeatTimer = 0;
  let serverClockTimer = 0;
  let joinDecisionTimer = 0;
  const burstTimers = [];

  // 纠偏状态：iOS/手机端当播放基准且完全不变速，桌面端用平滑微变速+seek去对齐手机
  let appliedRate = 1;
  let lastRateChangeAt = -Infinity;
  let lastHardSeekAt = -Infinity;
  let lastTrackSwitchAt = -Infinity;
  let seekCompSec = IS_IOS_OR_MOBILE ? 0.12 : 0.025;
  let awaitingPlayingAfterSeek = false;
  let seekPlayingAtPerf = 0;
  let pendingSeekEval = null;
  let consecutiveSeekFailures = 0;
  let correctionHalted = false;
  let haltReason = '';
  let noCorrectMode = typeof location !== 'undefined' && new URLSearchParams(location.search).get('nocorrect') === '1';
  const driftSamples = [];

  // 按设备本地保存的手动延迟微调（-300 ~ +300ms，步进 10ms，用于补偿扬声器/蓝牙输出延迟）
  let manualOffsetMs = 0;
  try {
    const savedOff = Number(storage?.getItem(SYNC_OFFSET_STORAGE_KEY));
    if (Number.isFinite(savedOff)) {
      manualOffsetMs = Math.max(-300, Math.min(300, Math.round(savedOff / 10) * 10));
    }
  } catch {}

  // 显式状态机：idle | preparing | scheduled | playing | paused
  let fsmState = 'idle';
  let activePrepId = '';
  let activePrepMeta = null;
  const prepReadyPeers = new Set();
  let prepDebounceTimer = 0;
  let prepTimeoutTimer = 0;
  let scheduledStartTimer = 0;
  let scheduledStartAtMs = 0;
  let mobileClaimTimer = 0;
  let lastMobileClaimSeq = -1;

  let lastBroadcastTrack = '';
  let lastBroadcastPlaying = null;
  let latestDriftMs = 0;
  let broadcastChannel = null;
  let lastSampleLogAt = 0;
  let logSaveTimer = 0;
  const eventLog = [];

  // 启动时从 localStorage 恢复最近 500 条日志（刷新页面后不丢失）
  try {
    const rawSaved = storage?.getItem(SYNC_LOG_STORAGE_KEY);
    if (rawSaved) {
      const parsed = JSON.parse(rawSaved);
      if (Array.isArray(parsed)) {
        eventLog.push(...parsed.slice(-MAX_LOG_ENTRIES));
      }
    }
  } catch {}

  function flushLogToStorage() {
    clearTimeout(logSaveTimer);
    logSaveTimer = 0;
    if (!storage) return;
    try {
      storage.setItem(SYNC_LOG_STORAGE_KEY, JSON.stringify(eventLog.slice(-MAX_LOG_ENTRIES)));
    } catch {
      // 空间不足时保留最新一半再写一次
      try {
        const trimmed = eventLog.slice(-Math.floor(MAX_LOG_ENTRIES / 2));
        eventLog.length = 0;
        eventLog.push(...trimmed);
        storage.setItem(SYNC_LOG_STORAGE_KEY, JSON.stringify(eventLog));
      } catch {}
    }
  }

  function scheduleLogFlush() {
    if (logSaveTimer) return;
    logSaveTimer = setTimeout(flushLogToStorage, 1000);
  }

  function pushLog(event, detail = {}, immediate = false) {
    eventLog.push({
      t: new Date().toISOString(),
      wall: Date.now(),
      perf: Math.round(performance.now()),
      event,
      ...detail,
    });
    while (eventLog.length > MAX_LOG_ENTRIES) eventLog.shift();
    if (immediate) flushLogToStorage();
    else scheduleLogFlush();
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', flushLogToStorage);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) flushLogToStorage();
    });
  }

  const stateTopic = () => `pby-favorsongs-v1/${room}/state`;
  const ctlTopic = () => `pby-favorsongs-v1/${room}/ctl`;

  function setFsmState(next, reason, detail = {}) {
    if (fsmState === next) return;
    const from = fsmState;
    fsmState = next;
    pushLog('fsm_transition', { from, to: next, reason, ...detail }, true);
  }

  function logDropped(reason, detail = {}) {
    pushLog('cmd_dropped', { reason, fsmState, ...detail });
  }

  function getOrCreatePeer(peerId) {
    let p = peers.get(peerId);
    if (!p) {
      p = { seenAt: Date.now(), driftMs: null, deviceKind: 'unknown' };
      peers.set(peerId, p);
    }
    return p;
  }

  // 所有设备统一使用服务器单调时间（performance.now() 步进），彻底隔离本机系统时钟偏差与离线旧客户端污染
  function updateServerClock(rtt, serverNowMs, t0Wall, t1Wall) {
    const prevBest = serverClock.bestRtt;
    serverClock.add(rtt, serverNowMs - (t0Wall + t1Wall) / 2);
    if (!hasServerAnchor || rtt <= prevBest + 20) {
      serverAnchorMs = serverNowMs + rtt / 2;
      serverAnchorPerf = performance.now();
      hasServerAnchor = true;
    }
  }

  function utcNow() {
    if (hasServerAnchor) {
      return serverAnchorMs + (performance.now() - serverAnchorPerf);
    }
    return Date.now() + serverClock.offset;
  }

  function elapsedSinceState(state) {
    if (!state || !state.playing) return 0;
    const anchorMs = Number.isFinite(state.anchorTimeMs) ? state.anchorTimeMs : (state.updatedAt || utcNow());
    return Math.max(0, (utcNow() - anchorMs) / 1000);
  }

  function computeTargetPos(state, duration) {
    if (!state) return 0;
    if (!state.playing) return Math.max(0, state.anchorPos || 0);
    // 跟随端叠加按设备保存的手动延迟微调（正值=本机提前，补偿扬声器/蓝牙延迟）
    const offsetSec = state.senderId !== clientId ? (manualOffsetMs / 1000) : 0;
    const raw = Math.max(0, (state.anchorPos || 0) + elapsedSinceState(state) + offsetSec);
    if (state.repeatOne && Number.isFinite(duration) && duration > 0.5) {
      return raw % duration;
    }
    if (Number.isFinite(duration) && duration > 0.5) {
      return Math.min(raw, Math.max(0, duration - 0.05));
    }
    return raw;
  }

  function prunePeers() {
    const now = Date.now();
    let pruned = false;
    for (const [pid, info] of peers) {
      if (now - info.seenAt > PEER_TTL_MS) {
        peers.delete(pid);
        pruned = true;
        pushLog('peer_pruned', { peerId: pid, idleMs: now - info.seenAt });
      }
    }
    if (pruned && fsmState === 'preparing') maybeFirePrepStart();
  }

  function onlineDeviceCount() {
    if (!active) return 0;
    prunePeers();
    return Math.max(1 + peers.size, apiPeerCount || 1);
  }

  function displayedDriftMs() {
    if (!active || !roomState || !roomState.playing) return 0;
    if (roomState.senderId !== clientId) return latestDriftMs;
    let maxFollowerDrift = null;
    const now = Date.now();
    for (const info of peers.values()) {
      if (now - info.seenAt < PEER_TTL_MS && Number.isFinite(info.driftMs)) {
        if (maxFollowerDrift === null || Math.abs(info.driftMs) > Math.abs(maxFollowerDrift)) {
          maxFollowerDrift = info.driftMs;
        }
      }
    }
    return maxFollowerDrift !== null ? maxFollowerDrift : latestDriftMs;
  }

  function getClockDiag() {
    return {
      source: hasServerAnchor ? 'server-http-ntp' : 'uncalibrated',
      offsetMs: serverClock.count > 0 ? Math.round(serverClock.offset) : 0,
      rttMs: serverClock.bestRtt < Infinity ? Math.round(serverClock.bestRtt) : null,
      peerBestRttMs: null,
      serverBestRttMs: serverClock.bestRtt < Infinity ? Math.round(serverClock.bestRtt) : null,
      serverOffsetMs: serverClock.count > 0 ? Math.round(serverClock.offset) : null,
    };
  }

  function getDiagnostics() {
    const snap = adapter.getSnapshot();
    const clk = getClockDiag();
    const targetPos = roomState ? computeTargetPos(roomState, snap.duration) : null;
    const actualPos = Number.isFinite(snap.currentTime) ? snap.currentTime : 0;
    const anchorAgeSec = roomState
      ? Number(elapsedSinceState(roomState).toFixed(2))
      : null;
    return {
      codeVersion: SYNC_CODE_VERSION,
      clientId,
      room,
      active,
      wsConnected,
      devices: onlineDeviceCount(),
      clockSource: clk.source,
      clockOffsetMs: clk.offsetMs,
      rttMs: clk.rttMs,
      peerBestRttMs: clk.peerBestRttMs,
      serverBestRttMs: clk.serverBestRttMs,
      serverOffsetMs: clk.serverOffsetMs,
      anchor: roomState ? {
        seq: roomState.seq,
        action: roomState.action || '',
        senderId: roomState.senderId,
        senderKind: roomState.senderKind || 'unknown',
        isSelf: roomState.senderId === clientId,
        file: roomState.file,
        playing: roomState.playing,
        anchorPos: Number((roomState.anchorPos || 0).toFixed(3)),
        anchorTimeMs: roomState.anchorTimeMs,
        anchorAgeSec,
      } : null,
      fsmState,
      deviceKind: DEVICE_KIND,
      manualOffsetMs,
      targetPos: targetPos !== null ? Number(targetPos.toFixed(3)) : null,
      actualPos: Number(actualPos.toFixed(3)),
      driftMs: targetPos !== null ? Math.round((targetPos - actualPos) * 1000) : 0,
      reportedDriftMs: displayedDriftMs(),
      playbackRate: Number((snap.playbackRate ?? appliedRate ?? 1).toFixed(3)),
      appliedRate,
      rateDisabled: IS_IOS_OR_MOBILE,
      noCorrectMode,
      seekCompMs: Math.round(seekCompSec * 1000),
      consecutiveSeekFailures,
      correctionHalted,
      haltReason,
      blobState: adapter.getBlobState?.() || 'stream',
      readyState: snap.readyState ?? -1,
      networkState: snap.networkState ?? -1,
      bufferedAheadSec: snap.bufferedAheadSec ?? 0,
      waitingCount: snap.waitingCount ?? 0,
      stalledCount: snap.stalledCount ?? 0,
      seekingCount: snap.seekingCount ?? 0,
      logEntries: eventLog.length,
    };
  }

  function median3(samples) {
    if (!samples.length) return 0;
    const arr = samples.slice(-3).sort((a, b) => a - b);
    return arr[Math.floor(arr.length / 2)];
  }

  function resetCorrectionState(reason = '') {
    awaitingPlayingAfterSeek = false;
    seekPlayingAtPerf = 0;
    pendingSeekEval = null;
    consecutiveSeekFailures = 0;
    correctionHalted = false;
    haltReason = '';
    driftSamples.length = 0;
    setRateOnce(1);
    if (reason) pushLog('corr_reset', { reason });
  }

  function clearScheduledStart(reason = '') {
    const had = Boolean(scheduledStartTimer);
    clearTimeout(scheduledStartTimer);
    scheduledStartTimer = 0;
    scheduledStartAtMs = 0;
    if (had && reason) pushLog('scheduled_start_cancelled', { reason });
  }

  function clearPrepBarrier(reason = '') {
    const had = Boolean(activePrepId || prepDebounceTimer || prepTimeoutTimer);
    clearTimeout(prepDebounceTimer);
    prepDebounceTimer = 0;
    clearTimeout(prepTimeoutTimer);
    prepTimeoutTimer = 0;
    const prevPrepId = activePrepId;
    activePrepId = '';
    activePrepMeta = null;
    prepReadyPeers.clear();
    if (had && reason) pushLog('prep_cancelled', { reason, prepId: prevPrepId });
  }

  function cancelMobileClaim() {
    clearTimeout(mobileClaimTimer);
    mobileClaimTimer = 0;
  }

  function cancelAllPending(reason) {
    clearPrepBarrier(reason);
    clearScheduledStart(reason);
    cancelMobileClaim();
  }

  // iPhone/手机作为播放基准：手机开播稳定后主动发布 master_anchor，由电脑用平滑微变速对齐手机
  function scheduleMobileMasterClaim(triggerSeq) {
    if (!IS_IOS_OR_MOBILE || !active || !roomState || !roomState.playing) return;
    if (roomState.senderId === clientId || roomState.senderKind === 'mobile') return;
    if (lastMobileClaimSeq === triggerSeq) return;
    cancelMobileClaim();
    mobileClaimTimer = setTimeout(() => {
      mobileClaimTimer = 0;
      if (!active || !roomState || !roomState.playing) return;
      if (roomState.senderId === clientId || roomState.senderKind === 'mobile') return;
      if (fsmState !== 'playing') return;
      const snap = adapter.getSnapshot();
      if (!snap.playing || !snap.audible || snap.file !== roomState.file) return;
      lastMobileClaimSeq = triggerSeq;
      pushLog('mobile_claim_master', { prevSender: roomState.senderId, pos: Number((snap.currentTime || 0).toFixed(3)), seq: roomState.seq }, true);
      broadcastLocalSnapshot({ force: true, action: 'master_anchor' });
    }, 1000);
  }

  function scheduleCoordinatedStart(state) {
    clearScheduledStart('reschedule');
    if (!active || !state || !state.playing) return;
    const targetStartMs = Number(state.startAtMs || state.anchorTimeMs || 0);
    const delayMs = Math.max(0, Math.round(targetStartMs - utcNow()));
    scheduledStartAtMs = targetStartMs;
    setFsmState('scheduled', 'rx_or_tx_start', { prepId: state.prepId || '', delayMs });
    pushLog('scheduled_start', {
      file: state.file,
      anchorPos: Number((state.anchorPos || 0).toFixed(3)),
      delayMs,
      prepId: state.prepId || '',
    }, true);
    const fire = () => {
      scheduledStartTimer = 0;
      scheduledStartAtMs = 0;
      if (!active || fsmState !== 'scheduled' || !roomState || roomState.file !== state.file || !roomState.playing) {
        logDropped('scheduled_fire_stale', { prepId: state.prepId || '', file: state.file });
        return;
      }
      setFsmState('playing', 'scheduled_start_fire', { prepId: state.prepId || '' });
      const snap = adapter.getSnapshot();
      const targetPos = computeTargetPos(roomState, snap.duration);
      suppressLocalEcho(1500, 500);
      lastHardSeekAt = performance.now();
      awaitingPlayingAfterSeek = true;
      seekPlayingAtPerf = 0;
      driftSamples.length = 0;
      pendingSeekEval = null;
      pushLog('scheduled_start_fire', {
        file: state.file,
        targetPos: Number(targetPos.toFixed(3)),
        actualPos: Number((snap.currentTime || 0).toFixed(3)),
      }, true);
      const res = adapter.applyRemote({
        file: state.file,
        playing: true,
        position: Math.max(0, targetPos + seekCompSec),
        repeatOne: state.repeatOne === true,
        forceSeek: true,
      });
      if (res && typeof res.then === 'function') {
        res.then(ok => {
          if (ok === false && roomState?.playing) {
            needsAudioUnlock = true;
            emitUI();
          }
        }).catch(() => {});
      }
      if (IS_IOS_OR_MOBILE) scheduleMobileMasterClaim(roomState.seq);
      emitUI();
    };
    if (delayMs <= 15) fire();
    else scheduledStartTimer = setTimeout(fire, delayMs);
  }

  function maybeFirePrepStart() {
    if (!active || fsmState !== 'preparing' || !activePrepMeta || activePrepMeta.senderId !== clientId) {
      if (activePrepMeta && fsmState !== 'preparing') {
        logDropped('prep_fire_aborted_wrong_fsm', { prepId: activePrepMeta.prepId });
      }
      return;
    }
    prunePeers();
    const peerIds = [...peers.keys()].filter(pid => Date.now() - (peers.get(pid)?.seenAt || 0) < PEER_TTL_MS);
    const allReady = prepReadyPeers.has(clientId) && peerIds.every(pid => prepReadyPeers.has(pid));
    if (!allReady) return;
    const meta = activePrepMeta;
    const readyCount = prepReadyPeers.size;
    clearPrepBarrier();
    const leadMs = 1200;
    const sharedNow = utcNow();
    localSeq = Math.max(localSeq, roomState?.seq || 0) + 1;
    const startState = {
      v: 1,
      room,
      seq: localSeq,
      action: 'start',
      prepId: meta.prepId,
      updatedAt: Math.round(sharedNow),
      senderId: clientId,
      senderKind: DEVICE_KIND,
      file: meta.file,
      playing: true,
      anchorPos: meta.anchorPos,
      anchorTimeMs: Math.round(sharedNow + leadMs),
      startAtMs: Math.round(sharedNow + leadMs),
      repeatOne: meta.repeatOne,
    };
    roomState = startState;
    lastBroadcastTrack = startState.file;
    lastBroadcastPlaying = true;
    resetCorrectionState('coordinated_start');
    mesh.publish(stateTopic(), startState, true);
    pushLog('tx_state', { action: 'start', seq: startState.seq, prepId: meta.prepId, file: startState.file, anchorPos: Number(startState.anchorPos.toFixed(3)), leadMs, readyCount }, true);
    try { broadcastChannel?.postMessage({ type: 'state', state: startState }); } catch {}
    syncWithApi(startState, { force: true });
    scheduleCoordinatedStart(startState);
    emitUI();
  }

  function startLocalPrep(prepId, file, anchorPos, isSender, repeatOne = false) {
    clearPrepBarrier('new_prep');
    clearScheduledStart('new_prep');
    cancelMobileClaim();
    activePrepId = prepId;
    setFsmState('preparing', isSender ? 'local_prepare' : 'remote_prepare', { prepId, file });
    if (isSender) {
      activePrepMeta = { prepId, file, anchorPos, senderId: clientId, repeatOne };
      prepReadyPeers.clear();
      prepTimeoutTimer = setTimeout(() => {
        if (active && fsmState === 'preparing' && activePrepId === prepId && activePrepMeta) {
          pushLog('prep_timeout', { prepId, readyPeers: prepReadyPeers.size, totalPeers: peers.size }, true);
          prepReadyPeers.add(clientId);
          for (const pid of peers.keys()) prepReadyPeers.add(pid);
          maybeFirePrepStart();
        }
      }, 4000);
    }
    const prepPromise = adapter.prepareTrackBlob
      ? adapter.prepareTrackBlob(file, anchorPos)
      : Promise.resolve(true);
    Promise.resolve(prepPromise).finally(() => {
      if (!active || fsmState !== 'preparing' || activePrepId !== prepId) {
        logDropped('prep_ready_stale', { prepId, activePrepId });
        return;
      }
      prepReadyPeers.add(clientId);
      pushLog('prep_ready_local', { prepId, file }, true);
      mesh.publish(ctlTopic(), { type: 'ready', from: clientId, deviceKind: DEVICE_KIND, prepId, file }, false);
      if (isSender) maybeFirePrepStart();
    });
  }

  function emitUI() {
    adapter.onStatusChange?.({
      active,
      room,
      wsConnected,
      devices: onlineDeviceCount(),
      driftMs: displayedDriftMs(),
      gliding: appliedRate !== 1,
      needsAudioUnlock,
      roomState,
      diagnostics: getDiagnostics(),
    });
  }

  function setRateOnce(nextRate) {
    const clean = IS_IOS_OR_MOBILE || noCorrectMode
      ? 1
      : (Number.isFinite(nextRate) ? Number(nextRate.toFixed(3)) : 1);
    if (Math.abs(appliedRate - clean) < 0.001) return;
    pushLog('pll_rate', { from: appliedRate, to: clean, driftMs: latestDriftMs });
    appliedRate = clean;
    lastRateChangeAt = performance.now();
    adapter.setPlaybackRate(clean);
  }

  function isNewerState(incoming, current) {
    if (!incoming || incoming.room !== room || !adapter.hasSong(incoming.file)) return false;
    if (Math.abs(utcNow() - (incoming.updatedAt || incoming.anchorTimeMs || 0)) > 12 * 3600 * 1000) return false;
    if (!current) return true;
    if (incoming.seq !== current.seq) return incoming.seq > current.seq;
    return (incoming.updatedAt || 0) > (current.updatedAt || 0) + 40;
  }

  function suppressLocalEcho(ms = 750, stateMs = 250) {
    const now = performance.now();
    suppressUntil = Math.max(suppressUntil, now + ms);
    suppressStateUntil = Math.max(suppressStateUntil, now + stateMs);
  }

  function clearBurstTimers() {
    while (burstTimers.length) clearTimeout(burstTimers.pop());
  }

  function triggerPeerPingBurst() {
    clearBurstTimers();
    for (const delay of [80, 260, 550, 1050, 1850]) {
      burstTimers.push(setTimeout(() => {
        if (active && wsConnected) sendPeerPing();
      }, delay));
    }
  }

  function applyRoomStateImmediate(incoming, { forceSeek = false } = {}) {
    if (!active || !incoming) return;
    const now = performance.now();
    const prevState = roomState;
    const prevFile = prevState?.file;
    localSeq = Math.max(localSeq, incoming.seq || 0);
    roomState = incoming;
    clearTimeout(joinDecisionTimer);
    joinDecisionTimer = 0;

    // 协同预缓冲阶段：全量下载 Blob 并暂停在起点等待全员就绪
    if (incoming.action === 'prepare' && incoming.prepId) {
      cancelAllPending('rx_prepare');
      resetCorrectionState('rx_prepare');
      suppressLocalEcho(2500, 1500);
      adapter.pause();
      startLocalPrep(incoming.prepId, incoming.file, Math.max(0, incoming.anchorPos || 0), false, incoming.repeatOne === true);
      emitUI();
      return;
    }

    // 协同定时起播阶段：仅在约定起播时间未过期时定时起播；若收到历史残留的 start（已过期 >500ms），直接按实时进度进入 playing
    if (incoming.action === 'start' && Number.isFinite(incoming.startAtMs) && incoming.playing) {
      clearPrepBarrier('rx_start');
      resetCorrectionState('rx_start');
      lastBroadcastTrack = incoming.file;
      lastBroadcastPlaying = true;
      lastTrackSwitchAt = now;
      if (incoming.startAtMs > utcNow() - 500) {
        scheduleCoordinatedStart(incoming);
        emitUI();
        return;
      }
      logDropped('stale_start_fallback_live', { prepId: incoming.prepId || '', overdueMs: Math.round(utcNow() - incoming.startAtMs) });
    }

    // 仅在周期心跳或手机基准锚点到来且本机已在播放同一首歌时：只刷新时间锚点供平滑对齐，绝不强行打断音频流重做 seek
    const snap = adapter.getSnapshot();
    const sameTrackAndPlaying = snap.file === incoming.file && Boolean(snap.playing) === Boolean(incoming.playing);
    if ((incoming.action === 'heartbeat' || incoming.action === 'master_anchor') && sameTrackAndPlaying) {
      if (fsmState !== 'playing') {
        cancelAllPending(`rx_${incoming.action}`);
        setFsmState('playing', `rx_${incoming.action}`);
      }
      emitUI();
      return;
    }

    // 重复或无实质变化的远端指令（非显式 seek/push，且曲目、播放状态与时间线均未变化，或仅为 repeat 切换）：
    // 不得重置 playbackRate 或强制 seek，仅在 repeatOne 有变化时同步开关状态。
    const isExplicitSeek = incoming.action === 'seek' || incoming.action === 'push';
    if (!isExplicitSeek && sameTrackAndPlaying && prevState && prevState.file === incoming.file && Boolean(prevState.playing) === Boolean(incoming.playing)) {
      const prevTarget = computeTargetPos(prevState, snap.duration);
      const nextTarget = computeTargetPos(incoming, snap.duration);
      const timelineUnchanged = Math.abs(nextTarget - prevTarget) < 0.35;
      if (incoming.action === 'repeat' || timelineUnchanged) {
        logDropped('noop_remote_state', { action: incoming.action, seq: incoming.seq });
        if (typeof incoming.repeatOne === 'boolean' && incoming.repeatOne !== Boolean(prevState.repeatOne)) {
          adapter.applyRemote({
            file: incoming.file,
            playing: incoming.playing,
            position: snap.position,
            repeatOne: incoming.repeatOne,
            forceSeek: false,
          });
        }
        emitUI();
        return;
      }
    }

    // 任何状态收到 play / pause / seek / push 都必须立刻取消旧的 prepare/scheduled 任务并切到目标状态
    cancelAllPending(`rx_${incoming.action || 'state'}`);
    setFsmState(incoming.playing ? 'playing' : 'paused', `rx_${incoming.action || 'state'}`, { seq: incoming.seq });

    const targetPos = computeTargetPos(incoming, snap.file === incoming.file ? snap.duration : 0);
    lastBroadcastTrack = incoming.file;
    lastBroadcastPlaying = incoming.playing;
    if (snap.file !== incoming.file || prevFile !== incoming.file) {
      lastTrackSwitchAt = now;
      resetCorrectionState('track_switch');
    } else if (!incoming.playing) {
      resetCorrectionState('remote_pause');
    } else if (incoming.action === 'seek' || incoming.action === 'push') {
      resetCorrectionState(`remote_${incoming.action}`);
    } else {
      setRateOnce(1);
      driftSamples.length = 0;
    }
    if (forceSeek && incoming.playing) {
      lastHardSeekAt = now;
      awaitingPlayingAfterSeek = true;
      seekPlayingAtPerf = 0;
      if (snap.playing && snap.file === incoming.file) {
        pendingSeekEval = { startedAtPerf: now, appliedCompSec: seekCompSec };
      } else {
        pendingSeekEval = null;
      }
    }

    suppressLocalEcho(1200, 350);
    const result = adapter.applyRemote({
      file: incoming.file,
      playing: incoming.playing,
      position: incoming.playing && forceSeek ? targetPos + seekCompSec : targetPos,
      repeatOne: incoming.repeatOne === true,
      forceSeek,
    });
    if (IS_IOS_OR_MOBILE && incoming.playing) scheduleMobileMasterClaim(incoming.seq);
    if (result && typeof result.then === 'function') {
      result.then(ok => {
        if (ok === false && incoming.playing) {
          needsAudioUnlock = true;
          emitUI();
        }
      }).catch(() => {});
    }
    if (now - lastSampleLogAt >= 1000) {
      lastSampleLogAt = now;
      const d = getDiagnostics();
      pushLog('tick', {
        clk: `${d.clockSource}:${d.clockOffsetMs}ms`,
        rtt: d.rttMs,
        seq: d.anchor?.seq ?? null,
        tgt: d.targetPos,
        act: d.actualPos,
        drift: d.driftMs,
        rate: d.playbackRate,
        rs: d.readyState,
        buf: d.bufferedAheadSec,
        w: d.waitingCount,
        s: d.stalledCount,
        k: d.seekingCount,
      });
    }
    emitUI();
  }

  const mesh = createMqttMesh({
    clientId,
    getTopics: () => [stateTopic(), ctlTopic()],
    onStatus(isUp) {
      wsConnected = isUp;
      pushLog('ws_status', { connected: isUp, room });
      if (isUp && active) {
        mesh.publish(ctlTopic(), { type: 'hello', from: clientId, t0: Date.now() }, false);
        triggerPeerPingBurst();
        // 若本机在 WebSocket 握手完成前已作为主控端生成了初始状态，连接就绪后立即补推一次保留快照
        if (roomState && roomState.senderId === clientId) {
          broadcastLocalSnapshot({ action: 'heartbeat' });
        }
      }
      emitUI();
    },
    onMessage(topic, msg, retained) {
      if (!active || !msg || typeof msg !== 'object') return;
      if (topic === stateTopic()) {
        if (msg.senderId === clientId && !retained) return;
        if (msg.senderId && msg.senderId !== clientId && !retained) {
          const p = getOrCreatePeer(msg.senderId);
          p.seenAt = Date.now();
          if (msg.senderKind) p.deviceKind = msg.senderKind;
        }
        if (isNewerState(msg, roomState)) {
          pushLog('rx_state', { src: 'mqtt', retained, accepted: true, seq: msg.seq, action: msg.action, senderId: msg.senderId, senderKind: msg.senderKind || 'unknown', file: msg.file, playing: msg.playing, anchorPos: Number((msg.anchorPos || 0).toFixed(3)) });
          applyRoomStateImmediate(msg, { forceSeek: msg.action !== 'heartbeat' && msg.action !== 'master_anchor' });
        } else {
          logDropped('stale_or_invalid_state', { src: 'mqtt', retained, seq: msg.seq, curSeq: roomState?.seq ?? null, action: msg.action, senderId: msg.senderId });
        }
        return;
      }
      if (topic === ctlTopic()) {
        if (!msg.from || msg.from === clientId) return;
        const peer = getOrCreatePeer(msg.from);
        peer.seenAt = Date.now();
        if (msg.deviceKind) peer.deviceKind = msg.deviceKind;
        if (Number.isFinite(msg.driftMs)) peer.driftMs = msg.driftMs;

        if (msg.type === 'ping') {
          mesh.publish(ctlTopic(), {
            type: 'pong',
            from: clientId,
            to: msg.from,
            deviceKind: DEVICE_KIND,
            t0: msg.t0,
            driftMs: roomState?.senderId !== clientId ? latestDriftMs : undefined,
          }, false);
          emitUI();
        } else if (msg.type === 'pong' && msg.to === clientId) {
          emitUI();
        } else if (msg.type === 'bye') {
          peers.delete(msg.from);
          pushLog('peer_bye', { peerId: msg.from });
          maybeFirePrepStart();
          emitUI();
        } else if (msg.type === 'hello') {
          sendPeerPing();
          emitUI();
        } else if (msg.type === 'ready' && msg.prepId) {
          if (msg.prepId === activePrepId && fsmState === 'preparing') {
            prepReadyPeers.add(msg.from);
            pushLog('prep_ready_peer', { from: msg.from, prepId: msg.prepId, readyCount: prepReadyPeers.size });
            maybeFirePrepStart();
          } else {
            logDropped('stale_prep_ready', { from: msg.from, prepId: msg.prepId, activePrepId });
          }
        }
      }
    },
  });

  function sendPeerPing() {
    if (!active) return;
    mesh.publish(ctlTopic(), {
      type: 'ping',
      from: clientId,
      deviceKind: DEVICE_KIND,
      t0: Date.now(),
      driftMs: roomState && roomState.senderId !== clientId ? latestDriftMs : undefined,
    }, false);
  }

  async function syncWithApi(postState = null, { force = false, leave = false } = {}) {
    const t0 = Date.now();
    try {
      const res = postState || leave
        ? await fetch('/api/sync', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ room, clientId, state: postState, force, leave }),
            cache: 'no-store',
          })
        : await fetch(`/api/sync?room=${encodeURIComponent(room)}&client=${encodeURIComponent(clientId)}`, {
            cache: 'no-store',
          });
      const t1 = Date.now();
      if (!res.ok) return null;
      const data = await res.json();
      const rtt = Math.max(0, t1 - t0);
      if (Number.isFinite(data?.serverNow)) {
        updateServerClock(rtt, data.serverNow, t0, t1);
      }
      pushLog('api_sync', { method: postState || leave ? 'POST' : 'GET', rtt, serverOffset: Math.round(serverClock.offset), bestRtt: Math.round(serverClock.bestRtt), peerCount: data?.peerCount ?? null, stateSeq: data?.state?.seq ?? null });
      if (Number.isFinite(data?.peerCount)) apiPeerCount = data.peerCount;
      if (active && !leave && data?.state && isNewerState(data.state, roomState)) {
        pushLog('rx_state', { src: 'api', accepted: true, seq: data.state.seq, action: data.state.action, senderId: data.state.senderId, senderKind: data.state.senderKind || 'unknown', file: data.state.file, playing: data.state.playing, anchorPos: Number((data.state.anchorPos || 0).toFixed(3)) });
        applyRoomStateImmediate(data.state, { forceSeek: data.state.action !== 'heartbeat' && data.state.action !== 'master_anchor' });
      }
      emitUI();
      return data;
    } catch {
      return null;
    }
  }

  async function initialApiBootstrap() {
    for (let i = 0; i < 3; i++) {
      if (!active) return;
      await syncWithApi();
      if (serverClock.bestRtt <= 90) break;
      await new Promise(r => setTimeout(r, 150));
    }
  }

  function broadcastLocalSnapshot({ force = false, action = 'change' } = {}) {
    if (!active) return false;
    const snap = adapter.getSnapshot();
    if (!snap.file) return false;
    if (action !== 'heartbeat' && action !== 'master_anchor') {
      cancelAllPending(`tx_${action}`);
    }
    const sharedNow = utcNow();
    localSeq = Math.max(localSeq, roomState?.seq || 0) + 1;
    const nextState = {
      v: 1,
      room,
      seq: localSeq,
      action,
      updatedAt: Math.round(sharedNow),
      senderId: clientId,
      senderKind: DEVICE_KIND,
      file: snap.file,
      playing: Boolean(snap.playing),
      anchorPos: Math.max(0, Number.isFinite(snap.currentTime) ? snap.currentTime : 0),
      anchorTimeMs: Math.round(sharedNow),
      repeatOne: Boolean(snap.repeatOne),
    };
    roomState = nextState;
    lastBroadcastTrack = nextState.file;
    lastBroadcastPlaying = nextState.playing;
    latestDriftMs = 0;
    setRateOnce(1);
    setFsmState(nextState.playing ? 'playing' : 'paused', `tx_${action}`, { seq: nextState.seq });

    const wsPub = mesh.publish(stateTopic(), nextState, true);
    pushLog('tx_state', { action, seq: nextState.seq, file: nextState.file, playing: nextState.playing, anchorPos: Number(nextState.anchorPos.toFixed(3)), wsPublished: wsPub });
    try { broadcastChannel?.postMessage({ type: 'state', state: nextState }); } catch {}
    if (!wsConnected || (action !== 'heartbeat' && action !== 'master_anchor')) {
      syncWithApi(nextState, { force });
    }
    emitUI();
    return true;
  }

  function runPllTick() {
    if (!active || !roomState) return;
    if (roomState.action === 'prepare' || scheduledStartTimer) return;
    const snap = adapter.getSnapshot();

    if (snap.file !== roomState.file) {
      applyRoomStateImmediate(roomState, { forceSeek: true });
      return;
    }

    if (snap.repeatOne !== roomState.repeatOne) {
      suppressLocalEcho(500, 220);
      adapter.setRepeatOne?.(roomState.repeatOne);
    }

    const targetPos = computeTargetPos(roomState, snap.duration);

    if (!roomState.playing) {
      latestDriftMs = 0;
      setRateOnce(1);
      if (snap.playing) {
        suppressLocalEcho(800, 260);
        adapter.pause();
      }
      if (!snap.busy && !snap.loading && Math.abs((snap.currentTime || 0) - targetPos) > 0.35) {
        suppressLocalEcho(800, 260);
        adapter.seek(targetPos, false, true);
      }
      emitUI();
      return;
    }

    if (!snap.playing) {
      if (!needsAudioUnlock && !snap.loading && !snap.busy) {
        suppressLocalEcho(1200, 320);
        lastHardSeekAt = performance.now();
        awaitingPlayingAfterSeek = true;
        seekPlayingAtPerf = 0;
        driftSamples.length = 0;
        const res = adapter.playAt(Math.max(0, targetPos + seekCompSec));
        if (res && typeof res.then === 'function') {
          res.then(ok => {
            if (ok === false) {
              needsAudioUnlock = true;
              emitUI();
            }
          }).catch(() => {});
        }
      }
      return;
    }

    // 本机就是当前广播源：本机硬件时钟即权威基准，绝不自己追自己
    if (roomState.senderId === clientId) {
      latestDriftMs = 0;
      setRateOnce(1);
      emitUI();
      return;
    }

    if (!snap.audible || snap.busy || snap.loading) return;

    let drift = targetPos - (snap.currentTime || 0);
    if (roomState.repeatOne && Number.isFinite(snap.duration) && snap.duration > 4) {
      if (drift > snap.duration / 2) drift -= snap.duration;
      else if (drift < -snap.duration / 2) drift += snap.duration;
    }
    latestDriftMs = Math.round(drift * 1000);
    const now = performance.now();

    const maybeLogTick = (extra = {}) => {
      if (now - lastSampleLogAt >= 1000) {
        lastSampleLogAt = now;
        const d = getDiagnostics();
        pushLog('tick', {
          clk: `${d.clockSource}:${d.clockOffsetMs}ms`,
          rtt: d.rttMs,
          seq: d.anchor?.seq ?? null,
          tgt: d.targetPos,
          act: d.actualPos,
          drift: d.driftMs,
          rate: d.playbackRate,
          comp: d.seekCompMs,
          rs: d.readyState,
          buf: d.bufferedAheadSec,
          w: d.waitingCount,
          s: d.stalledCount,
          k: d.seekingCount,
          ...extra,
        });
      }
    };

    // 独立测试模式：固定 1.0x 且不做任何 seek/变速纠偏，只记日志验证底层解码是否还卡
    if (noCorrectMode) {
      setRateOnce(1);
      maybeLogTick({ mode: 'nocorrect' });
      emitUI();
      return;
    }

    // 连续 3 次 seek 失败熔断：停止一切纠偏，避免死循环卡顿
    if (correctionHalted) {
      setRateOnce(1);
      maybeLogTick({ halted: true });
      emitUI();
      return;
    }

    // seek 后先等 playing 事件触发（超时 3.5s 兜底），再稳定 1 秒才开始采样量误差
    if (awaitingPlayingAfterSeek) {
      if (now - lastHardSeekAt >= 3500 && snap.audible) {
        awaitingPlayingAfterSeek = false;
        seekPlayingAtPerf = now;
        driftSamples.length = 0;
      } else {
        maybeLogTick({ wait: 'playing' });
        emitUI();
        return;
      }
    }
    if (seekPlayingAtPerf > 0 && now - seekPlayingAtPerf < 1000) {
      maybeLogTick({ wait: 'settle' });
      emitUI();
      return;
    }

    // 连续 3 次采样取中位数，避免单次 currentTime 抖动误触发
    driftSamples.push(drift);
    if (driftSamples.length > 3) driftSamples.shift();
    if (driftSamples.length < 3) {
      maybeLogTick({ wait: `sample${driftSamples.length}` });
      emitUI();
      return;
    }

    const medDrift = median3(driftSamples);
    const absMed = Math.abs(medDrift);
    latestDriftMs = Math.round(medDrift * 1000);

    // 若刚完成一次 seek 且已稳定满 1 秒 + 取够 3 次中位数：根据实测落后值自动修正 seek 补偿量
    if (pendingSeekEval) {
      const oldComp = seekCompSec;
      seekCompSec = Math.max(0, Math.min(MAX_SEEK_COMP_SEC, seekCompSec + medDrift * 0.9));
      const ok = absMed <= 0.15;
      if (ok) consecutiveSeekFailures = 0;
      else consecutiveSeekFailures++;
      pushLog('seek_calib', {
        residualMs: Math.round(medDrift * 1000),
        oldCompMs: Math.round(oldComp * 1000),
        newCompMs: Math.round(seekCompSec * 1000),
        ok,
        failures: consecutiveSeekFailures,
      }, true);
      pendingSeekEval = null;
      if (consecutiveSeekFailures >= 3) {
        correctionHalted = true;
        haltReason = `连续3次seek后误差仍超150ms（最近实测 ${Math.round(medDrift * 1000)}ms）`;
        setRateOnce(1);
        pushLog('correction_halted', {
          reason: haltReason,
          seekCompMs: Math.round(seekCompSec * 1000),
        }, true);
        maybeLogTick({ halted: true });
        emitUI();
        return;
      }
    }

    // 规则 3 & 6：手机端 >150ms 直接 seek；桌面端无变速卡顿，>350ms 才 seek，50–350ms 平滑微变速收口
    const seekThresholdSec = IS_IOS_OR_MOBILE ? 0.15 : 0.35;
    if (absMed > seekThresholdSec) {
      if (now - lastHardSeekAt >= 5000 && now - lastTrackSwitchAt >= 2000) {
        lastHardSeekAt = now;
        awaitingPlayingAfterSeek = true;
        seekPlayingAtPerf = 0;
        driftSamples.length = 0;
        pendingSeekEval = { startedAtPerf: now, appliedCompSec: seekCompSec };
        setRateOnce(1);
        suppressLocalEcho(1500, 500);
        const seekTarget = Math.max(0, targetPos + seekCompSec);
        pushLog('pll_seek', {
          medDriftMs: Math.round(medDrift * 1000),
          targetPos: Number(targetPos.toFixed(3)),
          seekCompMs: Math.round(seekCompSec * 1000),
          seekTarget: Number(seekTarget.toFixed(3)),
          actualPos: Number((snap.currentTime || 0).toFixed(3)),
        }, true);
        adapter.seek(seekTarget, true, absMed <= 6.0);
      }
      maybeLogTick();
      emitUI();
      return;
    }

    // 规则 5 & 6：桌面端无变速卡顿，>=35ms 即平顺微变速收口至 <=12ms，彻底消掉听得出的固定偏差；
    // iOS/手机端永不变速，且在开播稳定后自动接管播放基准，由电脑去对齐手机！
    if (IS_IOS_OR_MOBILE && roomState.senderId !== clientId && roomState.senderKind !== 'mobile') {
      scheduleMobileMasterClaim(roomState.seq);
    }
    const deadbandSec = IS_IOS_OR_MOBILE ? 0.05 : 0.035;
    if (absMed < deadbandSec) {
      if (appliedRate !== 1) {
        setRateOnce(1);
        driftSamples.length = 0;
      }
    } else if (!IS_IOS_OR_MOBILE) {
      if (appliedRate === 1) {
        setRateOnce(medDrift > 0 ? 1.025 : 0.975);
        driftSamples.length = 0;
      } else {
        const crossedZero = (appliedRate > 1 && medDrift <= 0.012) || (appliedRate < 1 && medDrift >= -0.012);
        if (crossedZero) {
          setRateOnce(1);
          driftSamples.length = 0;
        }
      }
    }

    maybeLogTick();
    emitUI();
  }

  function openChannels() {
    if (typeof BroadcastChannel !== 'undefined' && !broadcastChannel) {
      try {
        broadcastChannel = new BroadcastChannel('pby-favorsongs-sync-v1');
        broadcastChannel.onmessage = event => {
          if (!active) return;
          const st = event.data?.state;
          if (st && st.senderId !== clientId && isNewerState(st, roomState)) {
            applyRoomStateImmediate(st, { forceSeek: st.action !== 'heartbeat' });
          }
        };
      } catch {}
    }
    mesh.start();
    initialApiBootstrap();

    clearInterval(pllTimer);
    pllTimer = setInterval(runPllTick, 300);

    clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (!active) return;
      prunePeers();
      if (wsConnected) {
        sendPeerPing();
      } else {
        syncWithApi();
      }
    }, 5000);

    clearInterval(serverClockTimer);
    serverClockTimer = setInterval(() => {
      if (active) syncWithApi();
    }, 20000);

    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (!active || !roomState || fsmState !== 'playing') return;
      if (roomState.senderId === clientId && roomState.playing) {
        const snap = adapter.getSnapshot();
        if (snap.file === roomState.file && snap.playing && snap.audible) {
          broadcastLocalSnapshot({ action: 'heartbeat' });
        }
      }
    }, 12000);

    clearTimeout(joinDecisionTimer);
    joinDecisionTimer = setTimeout(() => {
      if (!active || roomState) return;
      const snap = adapter.getSnapshot();
      if (snap.file) broadcastLocalSnapshot({ action: 'init' });
    }, 450);
  }

  function closeChannels() {
    clearBurstTimers();
    cancelAllPending('close_channels');
    resetCorrectionState();
    setFsmState('idle', 'close_channels');
    clearTimeout(joinDecisionTimer);
    clearInterval(pllTimer);
    clearInterval(pollTimer);
    clearInterval(heartbeatTimer);
    clearInterval(serverClockTimer);
    joinDecisionTimer = pllTimer = pollTimer = heartbeatTimer = serverClockTimer = 0;
    mesh.publish(ctlTopic(), { type: 'bye', from: clientId }, false);
    mesh.stop();
    syncWithApi(null, { leave: true });
    try { broadcastChannel?.close(); } catch {}
    broadcastChannel = null;
    setRateOnce(1);
    wsConnected = false;
    needsAudioUnlock = false;
    latestDriftMs = 0;
    peers.clear();
    serverClock.reset();
    hasServerAnchor = false;
    apiPeerCount = 0;
  }

  function executeCoordinatedPlay(snap, reason = 'prepare') {
    if (!active || !snap?.file) return false;
    cancelAllPending(`tx_${reason}`);
    resetCorrectionState(reason);
    const prepId = randomId('prep');
    const anchorPos = Math.max(0, Number.isFinite(snap.currentTime) ? snap.currentTime : 0);
    const sharedNow = utcNow();
    localSeq = Math.max(localSeq, roomState?.seq || 0) + 1;
    const prepState = {
      v: 1,
      room,
      seq: localSeq,
      action: 'prepare',
      prepId,
      updatedAt: Math.round(sharedNow),
      senderId: clientId,
      senderKind: DEVICE_KIND,
      file: snap.file,
      playing: true,
      anchorPos,
      anchorTimeMs: Math.round(sharedNow),
      repeatOne: Boolean(snap.repeatOne),
    };
    roomState = prepState;
    lastBroadcastTrack = prepState.file;
    lastBroadcastPlaying = true;
    suppressLocalEcho(2500, 1500);
    adapter.pause();
    mesh.publish(stateTopic(), prepState, true);
    pushLog('tx_state', { action: 'prepare', seq: prepState.seq, prepId, file: prepState.file, anchorPos: Number(anchorPos.toFixed(3)) }, true);
    try { broadcastChannel?.postMessage({ type: 'state', state: prepState }); } catch {}
    syncWithApi(prepState, { force: true });
    startLocalPrep(prepId, prepState.file, anchorPos, true, prepState.repeatOne);
    emitUI();
    return true;
  }

  // 快速连点防抖（280ms）：短时间内多次切歌/连点只保留最后一次 prepare，彻底消除 1 秒发 6 次 prepare
  function startCoordinatedPlay(snap, reason = 'prepare', { immediate = false } = {}) {
    if (!active || !snap?.file) return false;
    if (prepDebounceTimer) {
      clearTimeout(prepDebounceTimer);
      prepDebounceTimer = 0;
      logDropped('rapid_click_superseded', { reason, file: snap.file });
    }
    if (immediate) {
      return executeCoordinatedPlay(snap, reason);
    }
    const pendingFile = snap.file;
    prepDebounceTimer = setTimeout(() => {
      prepDebounceTimer = 0;
      if (!active) return;
      const latestSnap = adapter.getSnapshot();
      if (!latestSnap.file) return;
      if (latestSnap.file === pendingFile && !latestSnap.playing && reason === 'state') {
        logDropped('debounced_play_cancelled_by_pause', { file: pendingFile });
        return;
      }
      executeCoordinatedPlay(latestSnap, reason);
    }, PREP_DEBOUNCE_MS);
    return true;
  }

  return {
    isActive: () => active,
    getRoom: () => room,
    getCodeVersion: () => SYNC_CODE_VERSION,
    getDiagnostics,
    getManualOffsetMs: () => manualOffsetMs,
    setManualOffsetMs(ms) {
      const clamped = Math.max(-300, Math.min(300, Math.round(Number(ms || 0) / 10) * 10));
      if (clamped === manualOffsetMs) return manualOffsetMs;
      manualOffsetMs = clamped;
      try { storage?.setItem(SYNC_OFFSET_STORAGE_KEY, String(clamped)); } catch {}
      driftSamples.length = 0;
      pushLog('manual_offset_change', { offsetMs: manualOffsetMs }, true);
      emitUI();
      return manualOffsetMs;
    },
    isNoCorrectMode: () => noCorrectMode,
    setNoCorrectMode(enabled) {
      noCorrectMode = Boolean(enabled);
      if (noCorrectMode) {
        setRateOnce(1);
        driftSamples.length = 0;
      } else {
        resetCorrectionState('resume_correct');
      }
      pushLog('nocorrect_toggle', { enabled: noCorrectMode }, true);
      emitUI();
      return noCorrectMode;
    },
    recordCustomEvent(name, detail = {}, immediate = false) {
      pushLog(name, detail, immediate);
    },
    recordMediaEvent(type, detail = {}) {
      const settledByEvent = type === 'playing' || (!IS_IOS_OR_MOBILE && type === 'seeked');
      if (settledByEvent && awaitingPlayingAfterSeek) {
        awaitingPlayingAfterSeek = false;
        seekPlayingAtPerf = performance.now();
        driftSamples.length = 0;
        pushLog('seek_playing_settled', { via: type, ...detail });
      }
      pushLog('media_' + type, detail);
      emitUI();
    },
    recordError(source, error, detail = {}) {
      const name = error?.name || '';
      const message = error?.message || String(error || '');
      pushLog('error', { source, name, message, ...detail }, true);
      emitUI();
    },
    clearLogs() {
      eventLog.length = 0;
      clearTimeout(logSaveTimer);
      logSaveTimer = 0;
      try { storage?.removeItem(SYNC_LOG_STORAGE_KEY); } catch {}
      emitUI();
    },
    flushLogs: flushLogToStorage,
    getLogCount: () => eventLog.length,
    exportLogText(extraMeta = {}) {
      return JSON.stringify({
        exportedAt: new Date().toISOString(),
        codeVersion: SYNC_CODE_VERSION,
        userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
        url: typeof location !== 'undefined' ? location.href : '',
        ...extraMeta,
        current: getDiagnostics(),
        events: eventLog,
      }, null, 2);
    },
    // 供手机/电脑在音频流首包下载完成（loadedmetadata / canplay）那一刻实时获取最新目标秒数，抵消 5G 首包加载耗时
    getLivePosition(file, duration = 0) {
      if (!active || !roomState || roomState.file !== file) return null;
      return computeTargetPos(roomState, duration);
    },
    enable({ userGesture = false } = {}) {
      if (userGesture) {
        needsAudioUnlock = false;
        adapter.unlockAudio?.();
      }
      if (active) {
        emitUI();
        return;
      }
      active = true;
      roomState = null;
      openChannels();
      emitUI();
    },
    disable() {
      if (!active) return;
      active = false;
      roomState = null;
      closeChannels();
      emitUI();
    },
    toggle({ userGesture = false } = {}) {
      if (active) this.disable();
      else this.enable({ userGesture });
      return active;
    },
    setRoom(nextCode, { userGesture = false } = {}) {
      const normalized = normalizeRoom(nextCode);
      const changed = normalized !== room;
      room = normalized;
      if (adapter.hasStorageConsent?.()) {
        try { storage?.setItem(SYNC_ROOM_KEY, room); } catch {}
      }
      if (userGesture) {
        needsAudioUnlock = false;
        adapter.unlockAudio?.();
      }
      if (!active) {
        this.enable({ userGesture });
        return room;
      }
      if (changed) {
        cancelAllPending('room_changed');
        setFsmState('idle', 'room_changed');
        mesh.publish(ctlTopic(), { type: 'bye', from: clientId }, false);
        roomState = null;
        peers.clear();
        apiPeerCount = 0;
        setRateOnce(1);
        mesh.resubscribe();
        syncWithApi();
        mesh.publish(ctlTopic(), { type: 'hello', from: clientId, deviceKind: DEVICE_KIND, t0: Date.now() }, false);
        triggerPeerPingBurst();
        clearTimeout(joinDecisionTimer);
        joinDecisionTimer = setTimeout(() => {
          if (active && !roomState && adapter.getSnapshot().file) broadcastLocalSnapshot({ action: 'init' });
        }, 450);
      }
      emitUI();
      return room;
    },
    pushLocalNow({ userGesture = false } = {}) {
      if (userGesture) {
        needsAudioUnlock = false;
        adapter.unlockAudio?.();
      }
      if (!active) this.enable({ userGesture });
      const snap = adapter.getSnapshot();
      if (snap.file && snap.playing && onlineDeviceCount() >= 2 && wsConnected) {
        return startCoordinatedPlay(snap, 'push', { immediate: true });
      }
      return broadcastLocalSnapshot({ force: true, action: 'push' });
    },
    unlockAndJoin() {
      needsAudioUnlock = false;
      adapter.unlockAudio?.();
      if (!roomState) {
        emitUI();
        return;
      }
      // 严禁复用旧 prepId 重新调度：若正在 prepare 或未来 scheduled，或已在播正确曲目，直接忽略
      if (fsmState === 'preparing' || (fsmState === 'scheduled' && scheduledStartAtMs > utcNow())) {
        logDropped('unlock_join_keep_active_fsm', { prepId: activePrepId || roomState.prepId || '' });
        emitUI();
        return;
      }
      const snap = adapter.getSnapshot();
      if (roomState.playing && snap.file === roomState.file && snap.playing) {
        logDropped('unlock_join_already_playing', { file: snap.file });
        emitUI();
        return;
      }
      resetCorrectionState('unlock_join');
      if (roomState.playing) {
        setFsmState('playing', 'unlock_join_recover');
        const targetPos = computeTargetPos(roomState, snap.duration);
        suppressLocalEcho(1200, 350);
        lastHardSeekAt = performance.now();
        awaitingPlayingAfterSeek = true;
        seekPlayingAtPerf = 0;
        pendingSeekEval = null;
        adapter.applyRemote({
          file: roomState.file,
          playing: true,
          position: Math.max(0, targetPos + seekCompSec),
          repeatOne: roomState.repeatOne === true,
          forceSeek: true,
        });
      } else {
        setFsmState('paused', 'unlock_join_paused');
        adapter.pause();
      }
      emitUI();
    },
    persistRoomIfConsented() {
      if (adapter.hasStorageConsent?.()) {
        try { storage?.setItem(SYNC_ROOM_KEY, room); } catch {}
      }
    },
    notifyLocalAction(reason = 'change') {
      if (!active) return;
      const now = performance.now();
      const snap = adapter.getSnapshot();
      if (!snap.file) {
        logDropped('local_action_no_file', { reason });
        return;
      }

      if (reason === 'state') {
        if (now < suppressStateUntil || snap.loading) {
          logDropped('local_state_suppressed', { loading: snap.loading, remainMs: Math.round(suppressStateUntil - now) });
          return;
        }
        if (snap.file === lastBroadcastTrack && Boolean(snap.playing) === lastBroadcastPlaying && fsmState !== 'preparing' && fsmState !== 'scheduled') {
          logDropped('local_state_unchanged', { file: snap.file, playing: snap.playing });
          return;
        }
      } else if (reason !== 'track-manual' && now < suppressUntil) {
        logDropped('local_action_suppressed', { reason, remainMs: Math.round(suppressUntil - now) });
        return;
      }

      // 任何暂停操作立即取消所有挂起的 prepare / scheduled 任务并广播暂停
      if (reason === 'state' && !snap.playing) {
        cancelAllPending('local_pause');
        setRateOnce(1);
        broadcastLocalSnapshot({ force: true, action: 'state' });
        return;
      }

      if (onlineDeviceCount() >= 2 && wsConnected && (reason === 'track-manual' || (reason === 'state' && snap.playing && !lastBroadcastPlaying))) {
        startCoordinatedPlay(snap, reason);
        return;
      }

      setRateOnce(1);
      broadcastLocalSnapshot({ action: reason });
    },
    shareUrl() {
      const u = new URL(location.href);
      u.search = '';
      u.hash = '';
      u.searchParams.set('sync', room);
      return u.href;
    },
    hasAutoUrlRoom: () => Boolean(urlSyncRoom),
  };
}
