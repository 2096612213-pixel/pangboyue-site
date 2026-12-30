// 多设备同播同步引擎（针对 iOS Safari 5G 移动网络与桌面黑胶双端深度优化）：
// 1. 直接对等时钟校准（WebSocket Peer-to-Peer 最小 RTT 滤波）：直接测量本机与当前广播源设备的单跳钟差，彻底绕开跨网 HTTP 轮询抖动；
// 2. 元数据就绪实时重算目标点：消除 5G 加载原音质音频首包耗时（0.5~2s）造成的起步落后；
// 3. 单步迟滞锁相环（Hysteresis PLL）：严禁高频反复改写 iOS AVPlayer 的 playbackRate 或周期心跳强行 seek，一次平滑贴合进 20ms 后完全放手原生硬件解码。

const SYNC_CODE_VERSION = 'diag-20261230-3';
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
  const peers = new Map(); // peerId -> { ntp, seenAt, driftMs }
  let apiPeerCount = 0;

  let suppressUntil = 0;
  let suppressStateUntil = 0;
  let pllTimer = 0;
  let pollTimer = 0;
  let heartbeatTimer = 0;
  let joinDecisionTimer = 0;
  const burstTimers = [];

  // 单步迟滞锁相状态：杜绝高频改写 iOS playbackRate 和重复 seek
  let appliedRate = 1;
  let lastRateChangeAt = -Infinity;
  let lastHardSeekAt = -Infinity;
  let lastTrackSwitchAt = -Infinity;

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

  function getOrCreatePeer(peerId) {
    let p = peers.get(peerId);
    if (!p) {
      p = { ntp: createNtpFilter(), seenAt: Date.now(), driftMs: null };
      peers.set(peerId, p);
    }
    return p;
  }

  function utcNow() {
    return Date.now() + serverClock.offset;
  }

  // 计算相对于广播源设备时钟的精确经过秒数：优先使用双端直连 WebSocket 的低延迟对等钟差（通常 RTT 仅 40~80ms），彻底免疫 5G 跨境 HTTP 抖动
  function elapsedSinceState(state) {
    if (!state || !state.playing) return 0;
    if (state.senderId === clientId && Number.isFinite(state.senderAnchorMs)) {
      return Math.max(0, (Date.now() - state.senderAnchorMs) / 1000);
    }
    const peer = state.senderId ? peers.get(state.senderId) : null;
    if (peer && peer.ntp.count > 0 && Number.isFinite(state.senderAnchorMs)) {
      const estimatedSenderNow = Date.now() + peer.ntp.offset;
      return Math.max(0, (estimatedSenderNow - state.senderAnchorMs) / 1000);
    }
    return Math.max(0, (utcNow() - state.anchorTimeMs) / 1000);
  }

  function computeTargetPos(state, duration) {
    if (!state) return 0;
    if (!state.playing) return Math.max(0, state.anchorPos || 0);
    const raw = (state.anchorPos || 0) + elapsedSinceState(state);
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
    for (const [pid, info] of peers) {
      if (now - info.seenAt > 40000) peers.delete(pid);
    }
  }

  function onlineDeviceCount() {
    if (!active) return 0;
    prunePeers();
    return Math.max(1 + peers.size, apiPeerCount || 1);
  }

  function displayedDriftMs() {
    if (!active || !roomState || !roomState.playing) return 0;
    if (roomState.senderId !== clientId) return latestDriftMs;
    // 如果本机是广播主控端，展示跟随端上报的真实对齐误差
    let maxFollowerDrift = null;
    const now = Date.now();
    for (const info of peers.values()) {
      if (now - info.seenAt < 25000 && Number.isFinite(info.driftMs)) {
        if (maxFollowerDrift === null || Math.abs(info.driftMs) > Math.abs(maxFollowerDrift)) {
          maxFollowerDrift = info.driftMs;
        }
      }
    }
    return maxFollowerDrift !== null ? maxFollowerDrift : latestDriftMs;
  }

  function getClockDiag() {
    const senderPeer = roomState?.senderId && roomState.senderId !== clientId ? peers.get(roomState.senderId) : null;
    if (roomState?.senderId === clientId) {
      return {
        source: 'self-master',
        offsetMs: 0,
        rttMs: senderPeer?.ntp.bestRtt ?? (serverClock.bestRtt < Infinity ? serverClock.bestRtt : null),
        peerBestRttMs: null,
        serverBestRttMs: serverClock.bestRtt < Infinity ? Math.round(serverClock.bestRtt) : null,
        serverOffsetMs: serverClock.count > 0 ? Math.round(serverClock.offset) : null,
      };
    }
    if (senderPeer && senderPeer.ntp.count > 0 && Number.isFinite(roomState?.senderAnchorMs)) {
      return {
        source: 'peer-ws-ntp',
        offsetMs: Math.round(senderPeer.ntp.offset),
        rttMs: Math.round(senderPeer.ntp.bestRtt),
        peerBestRttMs: Math.round(senderPeer.ntp.bestRtt),
        serverBestRttMs: serverClock.bestRtt < Infinity ? Math.round(serverClock.bestRtt) : null,
        serverOffsetMs: serverClock.count > 0 ? Math.round(serverClock.offset) : null,
      };
    }
    return {
      source: serverClock.count > 0 ? 'server-http-ntp' : 'uncalibrated',
      offsetMs: serverClock.count > 0 ? Math.round(serverClock.offset) : 0,
      rttMs: serverClock.bestRtt < Infinity ? Math.round(serverClock.bestRtt) : null,
      peerBestRttMs: senderPeer?.ntp.bestRtt < Infinity ? Math.round(senderPeer.ntp.bestRtt) : null,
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
        isSelf: roomState.senderId === clientId,
        file: roomState.file,
        playing: roomState.playing,
        anchorPos: Number((roomState.anchorPos || 0).toFixed(3)),
        anchorTimeMs: roomState.anchorTimeMs,
        senderAnchorMs: roomState.senderAnchorMs ?? null,
        anchorAgeSec,
      } : null,
      targetPos: targetPos !== null ? Number(targetPos.toFixed(3)) : null,
      actualPos: Number(actualPos.toFixed(3)),
      driftMs: targetPos !== null ? Math.round((targetPos - actualPos) * 1000) : 0,
      reportedDriftMs: displayedDriftMs(),
      playbackRate: Number((snap.playbackRate ?? appliedRate ?? 1).toFixed(3)),
      appliedRate,
      readyState: snap.readyState ?? -1,
      networkState: snap.networkState ?? -1,
      bufferedAheadSec: snap.bufferedAheadSec ?? 0,
      waitingCount: snap.waitingCount ?? 0,
      stalledCount: snap.stalledCount ?? 0,
      seekingCount: snap.seekingCount ?? 0,
      logEntries: eventLog.length,
    };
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
    const clean = Number.isFinite(nextRate) ? Number(nextRate.toFixed(3)) : 1;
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

    // 仅在周期心跳到来且本机已在播放同一首歌时：只刷新时间锚点供 PLL 平滑参考，绝不强行打断音频流重做 seek！
    const snap = adapter.getSnapshot();
    const sameTrackAndPlaying = snap.file === incoming.file && Boolean(snap.playing) === Boolean(incoming.playing);
    if (incoming.action === 'heartbeat' && sameTrackAndPlaying) {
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

    const targetPos = computeTargetPos(incoming, snap.file === incoming.file ? snap.duration : 0);
    lastBroadcastTrack = incoming.file;
    lastBroadcastPlaying = incoming.playing;
    setRateOnce(1);

    if (snap.file !== incoming.file || prevFile !== incoming.file) {
      lastTrackSwitchAt = performance.now();
    }
    if (forceSeek) {
      lastHardSeekAt = performance.now();
    }

    suppressLocalEcho(900, 260);
    const result = adapter.applyRemote({
      file: incoming.file,
      playing: incoming.playing,
      position: targetPos,
      repeatOne: incoming.repeatOne === true,
      forceSeek,
    });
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
        if (msg.senderId && msg.senderId !== clientId) {
          const p = getOrCreatePeer(msg.senderId);
          p.seenAt = Date.now();
          if (p.ntp.count < 3) triggerPeerPingBurst();
        }
        if (isNewerState(msg, roomState)) {
          pushLog('rx_state', { src: 'mqtt', retained, accepted: true, seq: msg.seq, action: msg.action, senderId: msg.senderId, file: msg.file, playing: msg.playing, anchorPos: Number((msg.anchorPos || 0).toFixed(3)), hasSenderAnchor: Number.isFinite(msg.senderAnchorMs) });
          applyRoomStateImmediate(msg, { forceSeek: msg.action !== 'heartbeat' });
        } else {
          pushLog('rx_state', { src: 'mqtt', retained, accepted: false, seq: msg.seq, curSeq: roomState?.seq ?? null, senderId: msg.senderId });
        }
        return;
      }
      if (topic === ctlTopic()) {
        if (!msg.from || msg.from === clientId) return;
        const peer = getOrCreatePeer(msg.from);
        peer.seenAt = Date.now();
        if (Number.isFinite(msg.driftMs)) peer.driftMs = msg.driftMs;

        if (msg.type === 'ping') {
          mesh.publish(ctlTopic(), {
            type: 'pong',
            from: clientId,
            to: msg.from,
            t0: msg.t0,
            tPeer: Date.now(),
            driftMs: roomState?.senderId !== clientId ? latestDriftMs : undefined,
          }, false);
          emitUI();
        } else if (msg.type === 'pong' && msg.to === clientId && Number.isFinite(msg.t0) && Number.isFinite(msg.tPeer)) {
          const t1 = Date.now();
          const rtt = Math.max(0, t1 - msg.t0);
          peer.ntp.add(rtt, msg.tPeer - (msg.t0 + t1) / 2);
          pushLog('peer_pong', { from: msg.from, rtt, offset: Math.round(peer.ntp.offset), bestRtt: Math.round(peer.ntp.bestRtt) });
          emitUI();
        } else if (msg.type === 'bye') {
          peers.delete(msg.from);
          emitUI();
        } else if (msg.type === 'hello') {
          triggerPeerPingBurst();
          emitUI();
        }
      }
    },
  });

  function sendPeerPing() {
    if (!active) return;
    mesh.publish(ctlTopic(), {
      type: 'ping',
      from: clientId,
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
      const rtt = t1 - t0;
      if (Number.isFinite(data?.serverNow)) {
        serverClock.add(rtt, data.serverNow - (t0 + t1) / 2);
      }
      pushLog('api_sync', { method: postState || leave ? 'POST' : 'GET', rtt, serverOffset: Math.round(serverClock.offset), bestRtt: Math.round(serverClock.bestRtt), peerCount: data?.peerCount ?? null, stateSeq: data?.state?.seq ?? null });
      if (Number.isFinite(data?.peerCount)) apiPeerCount = data.peerCount;
      if (active && !leave && data?.state && isNewerState(data.state, roomState)) {
        pushLog('rx_state', { src: 'api', accepted: true, seq: data.state.seq, action: data.state.action, senderId: data.state.senderId, file: data.state.file, playing: data.state.playing, anchorPos: Number((data.state.anchorPos || 0).toFixed(3)) });
        applyRoomStateImmediate(data.state, { forceSeek: data.state.action !== 'heartbeat' });
      }
      emitUI();
      return data;
    } catch {
      return null;
    }
  }

  async function initialApiBootstrap() {
    for (let i = 0; i < 2; i++) {
      if (!active) return;
      await syncWithApi();
      if (serverClock.bestRtt <= 120 || wsConnected) break;
      await new Promise(r => setTimeout(r, 150));
    }
  }

  function broadcastLocalSnapshot({ force = false, action = 'change' } = {}) {
    if (!active) return false;
    const snap = adapter.getSnapshot();
    if (!snap.file) return false;
    const localNow = Date.now();
    const sharedNow = utcNow();
    localSeq = Math.max(localSeq, roomState?.seq || 0) + 1;
    const nextState = {
      v: 1,
      room,
      seq: localSeq,
      action,
      updatedAt: Math.round(sharedNow),
      senderId: clientId,
      file: snap.file,
      playing: Boolean(snap.playing),
      anchorPos: Math.max(0, Number.isFinite(snap.currentTime) ? snap.currentTime : 0),
      anchorTimeMs: Math.round(sharedNow),
      senderAnchorMs: localNow,
      repeatOne: Boolean(snap.repeatOne),
    };
    roomState = nextState;
    lastBroadcastTrack = nextState.file;
    lastBroadcastPlaying = nextState.playing;
    latestDriftMs = 0;
    setRateOnce(1);

    const wsPub = mesh.publish(stateTopic(), nextState, true);
    pushLog('tx_state', { action, seq: nextState.seq, file: nextState.file, playing: nextState.playing, anchorPos: Number(nextState.anchorPos.toFixed(3)), wsPublished: wsPub });
    try { broadcastChannel?.postMessage({ type: 'state', state: nextState }); } catch {}
    // WebSocket 已连上时仅在显式操作（非心跳）时异步备份一次 /api/sync，避免高频跨境 HTTP 请求抢占 5G 音频带宽
    if (!wsConnected || action !== 'heartbeat') {
      syncWithApi(nextState, { force });
    }
    emitUI();
    return true;
  }

  function runPllTick() {
    if (!active || !roomState) return;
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
        const res = adapter.playAt(targetPos);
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

    // 如果本机本身就是当前这次播放状态的广播源，本机硬件时钟即权威基准，绝不自己追自己！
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
    const absDrift = Math.abs(drift);
    const now = performance.now();

    // 1. 超过 2.6 秒的大偏差：仅在距离上次切歌/硬跳超过 3.5 秒冷却期后才执行一次硬校准（彻底杜绝 5G 缓冲死循环重跳！）
    if (absDrift > 2.6) {
      if (now - lastHardSeekAt > 3500 && now - lastTrackSwitchAt > 2800) {
        lastHardSeekAt = now;
        setRateOnce(1);
        suppressLocalEcho(1100, 300);
        pushLog('pll_hard_seek', { driftMs: latestDriftMs, targetPos: Number(targetPos.toFixed(3)), actualPos: Number((snap.currentTime || 0).toFixed(3)) });
        // 预留 70ms 解码缓冲提前量，跳跃完成后一步到位
        adapter.seek(targetPos + 0.07, true, absDrift <= 6.0);
      }
      emitUI();
      return;
    }

    // 2. 单步迟滞变速锁相（iOS AVPlayer 零卡顿核心）：
    // - 原速 1.0x 下：误差 <= 55ms 完全不动；超出 55ms 时一次性挂入固定档位（±2% 或 ±4%），中途绝不反复改写 playbackRate
    // - 追帧档位下：一路平滑滑行直到误差收窄进 <= 18ms（或越过 0 点），一次性切回 1.0x 原速锁死！
    if (appliedRate === 1) {
      if (absDrift > 0.055) {
        const step = absDrift > 0.18 ? 0.04 : 0.022;
        setRateOnce(drift > 0 ? 1 + step : 1 - step);
      }
    } else {
      const crossedZero = (appliedRate > 1 && drift <= 0.014) || (appliedRate < 1 && drift >= -0.014);
      if (absDrift <= 0.018 || crossedZero) {
        setRateOnce(1);
      } else if (now - lastRateChangeAt > 2400) {
        // 超过 2.4 秒仍相差较大时才允许换一次快慢档，绝不每帧改写
        const desiredStep = absDrift > 0.18 ? 0.04 : 0.022;
        const desiredRate = drift > 0 ? 1 + desiredStep : 1 - desiredStep;
        if (Math.abs(desiredRate - appliedRate) > 0.01) setRateOnce(desiredRate);
      }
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
      if (wsConnected) {
        // WebSocket 已连通时只发极轻量 WebSocket 对等对时帧，完全不轮询 HTTP 接口，省流且零抖动
        sendPeerPing();
      } else {
        // 仅在离线局域网（无外网 WebSocket）时轮询本地 /api/sync
        syncWithApi();
      }
    }, 5000);

    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (!active || !roomState) return;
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
    clearTimeout(joinDecisionTimer);
    clearInterval(pllTimer);
    clearInterval(pollTimer);
    clearInterval(heartbeatTimer);
    joinDecisionTimer = pllTimer = pollTimer = heartbeatTimer = 0;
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
    apiPeerCount = 0;
  }

  return {
    isActive: () => active,
    getRoom: () => room,
    getCodeVersion: () => SYNC_CODE_VERSION,
    getDiagnostics,
    recordMediaEvent(type, detail = {}) {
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
        mesh.publish(ctlTopic(), { type: 'bye', from: clientId }, false);
        roomState = null;
        peers.clear();
        apiPeerCount = 0;
        setRateOnce(1);
        mesh.resubscribe();
        syncWithApi();
        mesh.publish(ctlTopic(), { type: 'hello', from: clientId, t0: Date.now() }, false);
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
      return broadcastLocalSnapshot({ force: true, action: 'push' });
    },
    unlockAndJoin() {
      needsAudioUnlock = false;
      adapter.unlockAudio?.();
      if (roomState) applyRoomStateImmediate(roomState, { forceSeek: true });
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
      if (!snap.file) return;

      if (reason === 'state') {
        if (now < suppressStateUntil || snap.loading) return;
        if (snap.file === lastBroadcastTrack && Boolean(snap.playing) === lastBroadcastPlaying) return;
      } else if (reason !== 'track-manual' && now < suppressUntil) {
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
