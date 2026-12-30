// 多设备同播同步引擎：
// 1. 实时层：原生轻量 MQTT-over-WebSocket（零外部依赖，支持 5G 蜂窝网 <-> 校园网/VPN 跨网低延迟推送与 Retained 状态保留）
// 2. 同源层：/api/sync（Cloudflare Pages 边缘 GPS/NTP 原子钟对时基准 + 局域网/离线预览自动回退）
// 3. 本机层：BroadcastChannel（同浏览器多标签页 0ms 同步）
// 4. 锁相层：基于 playbackRate (±4.5% 保调微调) 的平滑锁相环（PLL），避免唱针频繁抬落或声音卡顿，稳态对齐误差控制在 ~20ms 内。

const SYNC_ROOM_KEY = 'favorite-playlist-sync-room-v1';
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

  function scheduleReconnect(delay = 1800) {
    clearTimeout(reconnectTimer);
    if (!active) return;
    reconnectTimer = setTimeout(() => {
      brokerIndex = (brokerIndex + 1) % BROKERS.length;
      connect();
    }, delay);
  }

  function subscribeCurrentTopics() {
    if (!ws || ws.readyState !== WebSocket.OPEN || !connected) return;
    const topics = getTopics();
    for (const topic of topics) {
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
      scheduleReconnect(2200);
      return;
    }
    const connectWatch = setTimeout(() => {
      if (!connected) {
        cleanupSocket();
        scheduleReconnect(1200);
      }
    }, 5500);

    ws.onopen = () => {
      if (!ws) return;
      const cid = `${clientId}_${Math.random().toString(36).slice(2, 6)}`;
      // MQTT 3.1.1 CONNECT (Clean Session = 1, KeepAlive = 25s)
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
        if (type === 2) { // CONNACK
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
            scheduleReconnect(2000);
          }
        } else if (type === 3) { // PUBLISH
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

    ws.onerror = () => {
      clearTimeout(connectWatch);
    };

    ws.onclose = () => {
      clearTimeout(connectWatch);
      const wasConnected = connected;
      cleanupSocket();
      if (wasConnected) onStatus?.(false);
      scheduleReconnect(1600);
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
  let clockOffsetMs = 0;
  let bestClockRtt = Infinity;
  let peerOffsets = new Map(); // peerId -> { offset, rtt, seenAt }
  let apiPeerCount = 0;
  let suppressUntil = 0;
  let suppressStateUntil = 0;
  let pllTimer = 0;
  let pollTimer = 0;
  let heartbeatTimer = 0;
  let joinDecisionTimer = 0;
  let lastBroadcastTrack = '';
  let lastBroadcastPlaying = null;
  let lastExpectedPos = 0;
  let lastExpectedAt = 0;
  let broadcastChannel = null;

  const stateTopic = () => `pby-favorsongs-v1/${room}/state`;
  const ctlTopic = () => `pby-favorsongs-v1/${room}/ctl`;

  function roomNow() {
    if (bestClockRtt < Infinity) return Date.now() + clockOffsetMs;
    // 若尚未与 /api/sync 完成对时，回退到最小编号在线节点的对等时钟偏移
    const now = Date.now();
    let leaderId = clientId;
    let leaderOffset = 0;
    for (const [pid, info] of peerOffsets) {
      if (now - info.seenAt < 35000 && pid < leaderId) {
        leaderId = pid;
        leaderOffset = info.offset;
      }
    }
    return now + leaderOffset;
  }

  function prunePeers() {
    const now = Date.now();
    for (const [pid, info] of peerOffsets) {
      if (now - info.seenAt > 35000) peerOffsets.delete(pid);
    }
  }

  function onlineDeviceCount() {
    if (!active) return 0;
    prunePeers();
    return Math.max(1 + peerOffsets.size, apiPeerCount || 1);
  }

  let latestDriftMs = 0;
  function emitUI() {
    adapter.onStatusChange?.({
      active,
      room,
      wsConnected,
      devices: onlineDeviceCount(),
      driftMs: latestDriftMs,
      needsAudioUnlock,
      roomState,
    });
  }

  function isNewerState(incoming, current) {
    if (!incoming || incoming.room !== room || !adapter.hasSong(incoming.file)) return false;
    // 忽略超过 12 小时的陈旧保留状态
    if (Math.abs(roomNow() - (incoming.updatedAt || 0)) > 12 * 3600 * 1000) return false;
    if (!current) return true;
    if (incoming.seq !== current.seq) return incoming.seq > current.seq;
    return (incoming.updatedAt || 0) > (current.updatedAt || 0) + 40;
  }

  function computeTargetPos(state, duration) {
    if (!state) return 0;
    if (!state.playing) return Math.max(0, state.anchorPos || 0);
    const elapsed = Math.max(0, (roomNow() - state.anchorTimeMs) / 1000);
    const raw = (state.anchorPos || 0) + elapsed;
    if (state.repeatOne && Number.isFinite(duration) && duration > 0.5) {
      return raw % duration;
    }
    if (Number.isFinite(duration) && duration > 0.5) {
      return Math.min(raw, Math.max(0, duration - 0.05));
    }
    return raw;
  }

  function suppressLocalEcho(ms = 650, stateMs = 240) {
    const now = performance.now();
    suppressUntil = Math.max(suppressUntil, now + ms);
    suppressStateUntil = Math.max(suppressStateUntil, now + stateMs);
  }

  function applyRoomStateImmediate(incoming, { forceSeek = false } = {}) {
    if (!active || !incoming) return;
    localSeq = Math.max(localSeq, incoming.seq || 0);
    roomState = incoming;
    clearTimeout(joinDecisionTimer);
    joinDecisionTimer = 0;

    const snap = adapter.getSnapshot();
    const targetPos = computeTargetPos(incoming, snap.file === incoming.file ? snap.duration : 0);
    lastBroadcastTrack = incoming.file;
    lastBroadcastPlaying = incoming.playing;
    lastExpectedPos = targetPos;
    lastExpectedAt = performance.now();

    suppressLocalEcho(800, 260);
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
    emitUI();
  }

  const mesh = createMqttMesh({
    clientId,
    getTopics: () => [stateTopic(), ctlTopic()],
    onStatus(isUp) {
      wsConnected = isUp;
      if (isUp && active) {
        sendPeerPing();
      }
      emitUI();
    },
    onMessage(topic, msg, retained) {
      if (!active || !msg || typeof msg !== 'object') return;
      if (topic === stateTopic()) {
        if (msg.senderId === clientId && !retained) return;
        if (isNewerState(msg, roomState)) {
          applyRoomStateImmediate(msg, { forceSeek: true });
        }
        return;
      }
      if (topic === ctlTopic()) {
        if (!msg.from || msg.from === clientId) return;
        const existing = peerOffsets.get(msg.from) || { offset: 0, rtt: Infinity, seenAt: 0 };
        existing.seenAt = Date.now();
        peerOffsets.set(msg.from, existing);

        if (msg.type === 'ping') {
          mesh.publish(ctlTopic(), {
            type: 'pong',
            from: clientId,
            to: msg.from,
            t0: msg.t0,
            tPeer: Date.now(),
          }, false);
          emitUI();
        } else if (msg.type === 'pong' && msg.to === clientId && Number.isFinite(msg.t0) && Number.isFinite(msg.tPeer)) {
          const t1 = Date.now();
          const rtt = Math.max(0, t1 - msg.t0);
          if (rtt <= existing.rtt + 30) {
            existing.rtt = Math.min(existing.rtt, rtt);
            existing.offset = msg.tPeer - (msg.t0 + t1) / 2;
          }
          peerOffsets.set(msg.from, existing);
          emitUI();
        } else if (msg.type === 'bye') {
          peerOffsets.delete(msg.from);
          emitUI();
        } else if (msg.type === 'hello') {
          sendPeerPing();
          emitUI();
        }
      }
    },
  });

  function sendPeerPing() {
    if (!active) return;
    mesh.publish(ctlTopic(), { type: 'ping', from: clientId, t0: Date.now() }, false);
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
      if (Number.isFinite(data?.serverNow) && rtt < 2500) {
        if (rtt <= bestClockRtt + 25) {
          bestClockRtt = Math.min(bestClockRtt, rtt);
          clockOffsetMs = data.serverNow - (t0 + t1) / 2;
        } else if (bestClockRtt < Infinity) {
          // 平滑微调防止时钟漂移
          const sampleOffset = data.serverNow - (t0 + t1) / 2;
          clockOffsetMs = clockOffsetMs * 0.8 + sampleOffset * 0.2;
        }
      }
      if (Number.isFinite(data?.peerCount)) apiPeerCount = data.peerCount;
      if (active && !leave && data?.state && isNewerState(data.state, roomState)) {
        applyRoomStateImmediate(data.state, { forceSeek: true });
      }
      emitUI();
      return data;
    } catch {
      return null;
    }
  }

  async function calibrateClockBurst() {
    for (let i = 0; i < 3; i++) {
      if (!active) return;
      await syncWithApi();
      if (bestClockRtt <= 90) break;
      await new Promise(r => setTimeout(r, 140));
    }
  }

  function broadcastLocalSnapshot({ force = false } = {}) {
    if (!active) return false;
    const snap = adapter.getSnapshot();
    if (!snap.file) return false;
    const now = roomNow();
    localSeq = Math.max(localSeq, roomState?.seq || 0) + 1;
    const nextState = {
      v: 1,
      room,
      seq: localSeq,
      updatedAt: Math.round(now),
      senderId: clientId,
      file: snap.file,
      playing: Boolean(snap.playing),
      anchorPos: Math.max(0, Number.isFinite(snap.currentTime) ? snap.currentTime : 0),
      anchorTimeMs: Math.round(now),
      repeatOne: Boolean(snap.repeatOne),
    };
    roomState = nextState;
    lastBroadcastTrack = nextState.file;
    lastBroadcastPlaying = nextState.playing;
    lastExpectedPos = nextState.anchorPos;
    lastExpectedAt = performance.now();

    mesh.publish(stateTopic(), nextState, true);
    try { broadcastChannel?.postMessage({ type: 'state', state: nextState }); } catch {}
    syncWithApi(nextState, { force });
    emitUI();
    return true;
  }

  function runPllTick() {
    if (!active || !roomState) return;
    const snap = adapter.getSnapshot();

    // 1. 曲目尚未对齐时切换曲目
    if (snap.file !== roomState.file) {
      applyRoomStateImmediate(roomState, { forceSeek: true });
      return;
    }

    if (snap.repeatOne !== roomState.repeatOne) {
      suppressLocalEcho(500);
      adapter.setRepeatOne?.(roomState.repeatOne);
    }

    const targetPos = computeTargetPos(roomState, snap.duration);

    // 2. 房间处于暂停态
    if (!roomState.playing) {
      latestDriftMs = 0;
      adapter.setPlaybackRate(1);
      if (snap.playing) {
        suppressLocalEcho(900);
        adapter.pause();
      }
      if (!snap.busy && Math.abs((snap.currentTime || 0) - targetPos) > 0.35) {
        suppressLocalEcho(900);
        adapter.seek(targetPos, false, true);
      }
      emitUI();
      return;
    }

    // 3. 房间处于播放态，而本机尚未出声
    if (!snap.playing) {
      if (!needsAudioUnlock && !snap.loading && !snap.busy) {
        suppressLocalEcho(1300);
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

    // 唱针正在起落或流正在缓冲时不干扰物理动作
    if (!snap.audible || snap.busy || snap.loading) return;

    let drift = targetPos - (snap.currentTime || 0);
    if (roomState.repeatOne && Number.isFinite(snap.duration) && snap.duration > 4) {
      if (drift > snap.duration / 2) drift -= snap.duration;
      else if (drift < -snap.duration / 2) drift += snap.duration;
    }
    latestDriftMs = Math.round(drift * 1000);

    const absDrift = Math.abs(drift);
    if (absDrift <= 0.030) {
      // 30ms 哈斯融合区内：完全锁相，恢复原速 1.000x
      adapter.setPlaybackRate(1);
    } else if (absDrift <= 1.85) {
      // 30ms ~ 1.85s：平滑无感变速追赶（±4.5%，保持原音高，不抬唱针、不断音）
      const nudge = Math.max(-0.045, Math.min(0.045, drift * 0.15));
      adapter.setPlaybackRate(Number((1 + nudge).toFixed(4)));
    } else {
      // >1.85s 大跨度偏差：原地无感校准磁头/进度并恢复 1.0x
      adapter.setPlaybackRate(1);
      suppressLocalEcho(1200);
      adapter.seek(targetPos, true, absDrift <= 5.5);
    }
    lastExpectedPos = targetPos;
    lastExpectedAt = performance.now();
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
            applyRoomStateImmediate(st, { forceSeek: true });
          }
        };
      } catch {}
    }
    mesh.start();
    calibrateClockBurst().then(() => {
      if (!active) return;
      mesh.publish(ctlTopic(), { type: 'hello', from: clientId, t0: Date.now() }, false);
    });

    clearInterval(pllTimer);
    pllTimer = setInterval(runPllTick, 450);

    clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (!active) return;
      // WebSocket 在线时低频保活对时；离线/纯局域网时高频轮询同源 /api/sync
      syncWithApi();
      if (wsConnected) sendPeerPing();
    }, 3200);

    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (!active || !roomState) return;
      // 当前主控设备每 8 秒刷新一次权威时间锚点，确保新加入设备秒级对齐
      if (roomState.senderId === clientId && roomState.playing) {
        const snap = adapter.getSnapshot();
        if (snap.file === roomState.file && snap.playing && snap.audible) {
          broadcastLocalSnapshot();
        }
      }
    }, 8000);

    // 智能入会仲裁：若房间里已有其他设备正在播放，自动跟随房间；否则若本机正在放歌，380ms 后将本机进度作为房间广播源
    clearTimeout(joinDecisionTimer);
    joinDecisionTimer = setTimeout(() => {
      if (!active || roomState) return;
      const snap = adapter.getSnapshot();
      if (snap.file) broadcastLocalSnapshot();
    }, 420);
  }

  function closeChannels() {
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
    adapter.setPlaybackRate(1);
    wsConnected = false;
    needsAudioUnlock = false;
    latestDriftMs = 0;
    peerOffsets.clear();
    apiPeerCount = 0;
  }

  return {
    isActive: () => active,
    getRoom: () => room,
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
        peerOffsets.clear();
        apiPeerCount = 0;
        mesh.resubscribe();
        syncWithApi();
        mesh.publish(ctlTopic(), { type: 'hello', from: clientId, t0: Date.now() }, false);
        clearTimeout(joinDecisionTimer);
        joinDecisionTimer = setTimeout(() => {
          if (active && !roomState && adapter.getSnapshot().file) broadcastLocalSnapshot();
        }, 420);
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
      return broadcastLocalSnapshot({ force: true });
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

      if (reason === 'timeupdate') {
        // 检测用户原生进度条拖动（超出预期推进 >1.4s 才广播，防止常规走表刷屏）
        if (!snap.audible || snap.busy || snap.loading) return;
        const dt = Math.max(0, (performance.now() - lastExpectedAt) / 1000);
        const expected = lastExpectedPos + (lastBroadcastPlaying ? dt : 0);
        if (Math.abs((snap.currentTime || 0) - expected) < 1.45) return;
      } else if (reason === 'state') {
        if (snap.file === lastBroadcastTrack && Boolean(snap.playing) === lastBroadcastPlaying) return;
      }

      adapter.setPlaybackRate(1);
      broadcastLocalSnapshot();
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
