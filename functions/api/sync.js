// 多设备同播房间状态与对时接口（Cloudflare Pages Function）。
// 同时提供毫秒级边缘服务器 UTC 时钟基准（供多端 NTP 消除设备系统时间差）与同节点/局域网状态中继。
const ROOM_TTL_MS = 6 * 3600 * 1000;
const PEER_TTL_MS = 28 * 1000;
const MAX_ROOMS = 256;
const MAX_BODY_BYTES = 4096;
const ROOM_PATTERN = /^[A-Z0-9]{3,12}$/;

const memoryRooms = globalThis.__FAVORSONGS_SYNC_ROOMS__ ||= new Map();

function pruneRooms(now) {
  for (const [key, entry] of memoryRooms) {
    if (now - entry.touchedAt > ROOM_TTL_MS) memoryRooms.delete(key);
  }
  while (memoryRooms.size > MAX_ROOMS) {
    const oldest = memoryRooms.keys().next().value;
    if (!oldest) break;
    memoryRooms.delete(oldest);
  }
}

function sanitizeState(raw, room, now) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const file = typeof raw.file === 'string' && /^[A-Za-z0-9._-]{3,160}\.(?:mp3|m4a)$/i.test(raw.file)
    ? raw.file
    : null;
  if (!file) return null;
  const seq = Number.isInteger(raw.seq) && raw.seq >= 0 ? Math.min(raw.seq, 1e9) : 1;
  const anchorPos = Number.isFinite(raw.anchorPos) && raw.anchorPos >= 0 ? Math.min(raw.anchorPos, 86400) : 0;
  const anchorTimeMs = Number.isFinite(raw.anchorTimeMs) && Math.abs(raw.anchorTimeMs - now) < 86400000
    ? Math.round(raw.anchorTimeMs)
    : now;
  const updatedAt = Number.isFinite(raw.updatedAt) && Math.abs(raw.updatedAt - now) < 86400000
    ? Math.round(raw.updatedAt)
    : now;
  const senderAnchorMs = Number.isFinite(raw.senderAnchorMs) ? Math.round(raw.senderAnchorMs) : anchorTimeMs;
  const action = typeof raw.action === 'string' ? raw.action.slice(0, 24) : 'change';
  const senderId = typeof raw.senderId === 'string' ? raw.senderId.slice(0, 32) : '';
  return {
    v: 1,
    room,
    seq,
    action,
    updatedAt,
    senderId,
    file,
    playing: raw.playing === true,
    anchorPos,
    anchorTimeMs,
    senderAnchorMs,
    repeatOne: raw.repeatOne === true,
  };
}

function isNewer(incoming, existing) {
  if (!existing) return true;
  if (incoming.seq !== existing.seq) return incoming.seq > existing.seq;
  return incoming.updatedAt >= existing.updatedAt;
}

async function readCachedRoom(room) {
  try {
    const cache = globalThis.caches?.default;
    if (!cache) return null;
    const hit = await cache.match(`https://sync.pangboyue.internal/favorsongs/${room}`);
    if (!hit) return null;
    return await hit.json();
  } catch {
    return null;
  }
}

async function writeCachedRoom(room, payload) {
  try {
    const cache = globalThis.caches?.default;
    if (!cache) return;
    await cache.put(
      `https://sync.pangboyue.internal/favorsongs/${room}`,
      new Response(JSON.stringify(payload), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=21600',
        },
      })
    );
  } catch {}
}

function touchPeer(peersObj, clientId, now, leave = false) {
  const next = {};
  if (peersObj && typeof peersObj === 'object') {
    for (const [id, ts] of Object.entries(peersObj)) {
      if (typeof ts === 'number' && now - ts <= PEER_TTL_MS && id !== clientId) {
        next[id.slice(0, 32)] = ts;
      }
    }
  }
  if (clientId && !leave) next[clientId.slice(0, 32)] = now;
  return next;
}

export async function onRequest({ request }) {
  const headers = {
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
  };
  const json = (body, status = 200) => Response.json(body, { status, headers });
  const now = Date.now();
  pruneRooms(now);

  if (request.method === 'GET') {
    const url = new URL(request.url);
    const room = (url.searchParams.get('room') || '').trim().toUpperCase();
    const clientId = (url.searchParams.get('client') || '').trim().slice(0, 32);
    if (!ROOM_PATTERN.test(room)) return json({ ok: false, error: '频道码格式无效', serverNow: now }, 400);

    let record = memoryRooms.get(room);
    const cached = await readCachedRoom(room);
    if (cached) {
      if (!record) {
        record = { state: cached.state || null, peers: cached.peers || {}, touchedAt: now };
      } else {
        if (cached.state && isNewer(cached.state, record.state)) record.state = cached.state;
        record.peers = { ...cached.peers, ...record.peers };
      }
    }
    record ||= { state: null, peers: {}, touchedAt: now };
    record.peers = touchPeer(record.peers, clientId, now, false);
    record.touchedAt = now;
    memoryRooms.set(room, record);
    if (clientId) await writeCachedRoom(room, { state: record.state, peers: record.peers });

    return json({
      ok: true,
      room,
      serverNow: Date.now(),
      peerCount: Object.keys(record.peers).length,
      state: record.state,
    });
  }

  if (request.method === 'POST') {
    let rawText = '';
    try {
      const buf = await request.arrayBuffer();
      if (buf.byteLength > MAX_BODY_BYTES) return json({ ok: false, error: '请求过大' }, 413);
      rawText = new TextDecoder().decode(buf);
    } catch {
      return json({ ok: false, error: '无法读取请求内容' }, 400);
    }
    let body;
    try { body = JSON.parse(rawText); } catch { return json({ ok: false, error: 'JSON 格式错误' }, 400); }

    const room = String(body?.room || '').trim().toUpperCase();
    const clientId = String(body?.clientId || '').trim().slice(0, 32);
    if (!ROOM_PATTERN.test(room)) return json({ ok: false, error: '频道码格式无效', serverNow: now }, 400);

    let record = memoryRooms.get(room);
    const cached = await readCachedRoom(room);
    if (cached) {
      if (!record) record = { state: cached.state || null, peers: cached.peers || {}, touchedAt: now };
      else {
        if (cached.state && isNewer(cached.state, record.state)) record.state = cached.state;
        record.peers = { ...cached.peers, ...record.peers };
      }
    }
    record ||= { state: null, peers: {}, touchedAt: now };
    record.peers = touchPeer(record.peers, clientId, now, body?.leave === true);
    record.touchedAt = now;

    if (body?.state) {
      const clean = sanitizeState(body.state, room, now);
      if (!clean) return json({ ok: false, error: '播放状态格式无效', serverNow: now }, 400);
      if (body?.force === true || isNewer(clean, record.state)) {
        record.state = clean;
      }
    }

    memoryRooms.set(room, record);
    await writeCachedRoom(room, { state: record.state, peers: record.peers });

    return json({
      ok: true,
      room,
      serverNow: Date.now(),
      peerCount: Object.keys(record.peers).length,
      state: record.state,
    });
  }

  return json({ ok: false, error: '不支持的请求方式' }, 405);
}
