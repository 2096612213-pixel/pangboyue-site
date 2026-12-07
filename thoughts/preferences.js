// Shared site-local storage consent (aligned with favorsongs/preferences.js)
// and per-week journal reading state persistence.
export const STORAGE_CONSENT_KEY = 'favorite-playlist-storage-consent-v1';
export const THOUGHTS_STATE_KEY = 'thoughts-reading-state-v1';

const WEEK_ID_RE = /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/;
const MAX_POSITIONS = 200;

function sanitizePosition(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const scrollY = Number.isFinite(entry.scrollY) && entry.scrollY >= 0
    ? Math.min(Math.round(entry.scrollY), 1000000)
    : 0;
  const ratio = Number.isFinite(entry.ratio) && entry.ratio >= 0
    ? Math.min(Number(entry.ratio.toFixed(4)), 1)
    : 0;
  const updatedAt = Number.isFinite(entry.updatedAt) && entry.updatedAt > 0
    ? Math.round(entry.updatedAt)
    : 0;
  return { scrollY, ratio, updatedAt };
}

function sanitizePositions(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = [];
  for (const [key, value] of Object.entries(raw)) {
    if (key !== 'daily' && !WEEK_ID_RE.test(key)) continue;
    const clean = sanitizePosition(value);
    if (clean) entries.push([key, clean]);
  }
  entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
  return Object.fromEntries(entries.slice(0, MAX_POSITIONS));
}

export function createThoughtsPreferences(validWeeks = null, storage = globalThis.localStorage) {
  const allowedWeeks = validWeeks ? new Set(validWeeks) : null;

  function validateWeek(week) {
    if (typeof week !== 'string' || !WEEK_ID_RE.test(week)) return null;
    if (allowedWeeks && !allowedWeeks.has(week)) return null;
    return week;
  }

  function validate(value = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) value = {};
    return {
      version: 1,
      lastWeek: validateWeek(value.lastWeek),
      positions: sanitizePositions(value.positions),
    };
  }

  let consented = false;
  try {
    consented = storage?.getItem(STORAGE_CONSENT_KEY) === 'allowed';
  } catch {}

  function readSaved() {
    try {
      const saved = storage?.getItem(THOUGHTS_STATE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed?.version === 1) return validate(parsed);
      }
    } catch {
      /* Disabled storage or corrupted JSON must never break the page. */
    }
    return validate();
  }

  let current = consented ? readSaved() : validate();
  let pendingLastWeek = null;
  let pendingPositions = {};

  function persist() {
    if (!consented) return;
    try {
      storage?.setItem(THOUGHTS_STATE_KEY, JSON.stringify(current));
    } catch {}
  }

  return {
    get: () => ({
      version: current.version,
      lastWeek: current.lastWeek,
      positions: { ...current.positions },
    }),
    hasConsent: () => consented,
    getLastWeek: () => current.lastWeek,
    getPosition(pageKey) {
      return current.positions[pageKey] ? { ...current.positions[pageKey] } : null;
    },
    allowStorage() {
      if (!consented) {
        const base = readSaved();
        const mergedPositions = { ...base.positions, ...pendingPositions };
        const mergedLastWeek = pendingLastWeek || base.lastWeek;
        current = validate({
          version: 1,
          lastWeek: mergedLastWeek,
          positions: mergedPositions,
        });
        pendingLastWeek = null;
        pendingPositions = {};
        consented = true;
        try {
          storage?.setItem(STORAGE_CONSENT_KEY, 'allowed');
        } catch {}
        persist();
      }
      return this.get();
    },
    setLastWeek(week) {
      const clean = validateWeek(week);
      if (!clean) return current.lastWeek;
      current = validate({ ...current, lastWeek: clean });
      if (!consented) pendingLastWeek = clean;
      persist();
      return current.lastWeek;
    },
    savePosition(pageKey, scrollY, ratio = 0) {
      if (pageKey !== 'daily' && !WEEK_ID_RE.test(pageKey)) return null;
      const entry = sanitizePosition({
        scrollY,
        ratio,
        updatedAt: Date.now(),
      });
      if (!entry) return null;
      const nextPositions = { ...current.positions, [pageKey]: entry };
      current = validate({ ...current, positions: nextPositions });
      if (!consented) pendingPositions[pageKey] = entry;
      persist();
      return entry;
    },
  };
}

export function mountStorageConsent({ preferences, onAllow } = {}) {
  if (!preferences || preferences.hasConsent()) return null;

  const aside = document.createElement('aside');
  aside.className = 'thoughts-consent';
  aside.id = 'thoughts-storage-consent';
  aside.setAttribute('role', 'dialog');
  aside.setAttribute('aria-modal', 'false');
  aside.setAttribute('aria-labelledby', 'thoughts-consent-title');
  aside.setAttribute('aria-describedby', 'thoughts-consent-description');
  aside.innerHTML = `
    <button class="thoughts-consent-dismiss" type="button" aria-label="暂不存储" title="暂不存储">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
    </button>
    <svg class="thoughts-consent-cookie" viewBox="0 0 96 96" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M48 9a39 39 0 1 0 39 39 16 16 0 0 1-19-18 17 17 0 0 1-20-21Z"/>
      <circle cx="31" cy="42" r="6.5"/><circle cx="46" cy="65" r="6.5"/><circle cx="64" cy="49" r="4"/>
      <path d="m70 13 5 2 1 5-5 1-3-4ZM85 28l4 3-2 4-4-2Z"/>
      <circle cx="17" cy="14" r="1.4" fill="currentColor" stroke="none"/><circle cx="26" cy="10" r="1.2" fill="currentColor" stroke="none"/>
      <circle cx="24" cy="63" r="1.8" fill="currentColor" stroke="none"/><circle cx="48" cy="39" r="1.7" fill="currentColor" stroke="none"/>
      <circle cx="66" cy="70" r="1.7" fill="currentColor" stroke="none"/><circle cx="36" cy="25" r="1.6" fill="currentColor" stroke="none"/>
    </svg>
    <h2 id="thoughts-consent-title">保存你的阅读与播放设置</h2>
    <p id="thoughts-consent-description">允许在此浏览器保存上次阅读的周数、周记阅读位置及歌单播放设置，下次打开接着看。</p>
    <button class="thoughts-consent-allow" type="button">允许存储</button>
  `;

  document.body.append(aside);

  const dismissBtn = aside.querySelector('.thoughts-consent-dismiss');
  const allowBtn = aside.querySelector('.thoughts-consent-allow');

  dismissBtn.addEventListener('click', () => {
    aside.hidden = true;
  });

  allowBtn.addEventListener('click', () => {
    const state = preferences.allowStorage();
    aside.hidden = true;
    if (typeof onAllow === 'function') onAllow(state);
  });

  return aside;
}
