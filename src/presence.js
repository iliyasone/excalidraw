// Присутствие на доске: имя участника, отслеживание активности (active / idle / away)
// и отправка курсора, выделения и видимой области экрана с троттлингом и склейкой пакетов.
import { UserIdleState, getVisibleSceneBounds } from "@excalidraw/excalidraw";

const NAME_KEY = "excalidraw:username";
const THROTTLE_MS = 50;
const IDLE_MS = 60_000;

const ADJECTIVES = [
  "Swift", "Calm", "Bright", "Bold", "Kind", "Quiet", "Warm", "Keen",
  "Clear", "Lively", "Gentle", "Nimble", "Brave", "Steady", "Crisp", "Sunny",
  "Silver", "Amber", "Coral", "Misty", "Lucky", "Witty", "Fresh", "Cozy",
];
const ANIMALS = [
  "Fox", "Owl", "Lynx", "Otter", "Panda", "Hawk", "Bear", "Wolf",
  "Crane", "Robin", "Koala", "Seal", "Falcon", "Badger", "Heron", "Hare",
  "Finch", "Tiger", "Swan", "Bison", "Puffin", "Gecko", "Lemur", "Wren",
];

const pick = (list) => list[Math.floor(Math.random() * list.length)];
export const randomUsername = () => `${pick(ADJECTIVES)} ${pick(ANIMALS)}`;
export const cleanUsername = (s) => String(s ?? "").replace(/[\x00-\x1f\x7f]/g, "").replace(/\s+/g, " ").trim().slice(0, 40);

export function loadUsername() {
  try {
    const saved = cleanUsername(localStorage.getItem(NAME_KEY));
    if (saved) return saved;
  } catch {}
  const generated = randomUsername();
  saveUsername(generated);
  return generated;
}

export function saveUsername(name) {
  const cleaned = cleanUsername(name);
  if (!cleaned) return "";
  try { localStorage.setItem(NAME_KEY, cleaned); } catch {}
  return cleaned;
}

export function sameSelection(a, b) {
  const ka = Object.keys(a || {});
  const kb = Object.keys(b || {});
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) if (!b[ka[i]]) return false;
  return true;
}

export function readBounds(api) {
  const appState = api?.getAppState?.();
  if (!appState || !appState.width || !appState.height) return null;
  const b = getVisibleSceneBounds(appState);
  return b.every(Number.isFinite) ? b.map((n) => Math.round(n * 10) / 10) : null;
}

export function createPresence({ url, getUsername, getApi }) {
  let active = false; // есть ли сейчас на доске другие участники
  let destroyed = false;
  let inFlight = false;
  let pending = null;
  let timer = null;
  let lastSent = 0;
  let idleTimer = null;

  let userState = document.visibilityState === "hidden" ? UserIdleState.AWAY : UserIdleState.ACTIVE;
  let lastPointer = null;
  let lastButton = "up";
  let lastSelection = {};
  let lastBounds = null;

  const schedule = (immediate) => {
    if (destroyed || inFlight || !pending) return;
    clearTimeout(timer);
    const wait = immediate ? 0 : Math.max(0, THROTTLE_MS - (performance.now() - lastSent));
    if (wait === 0) flush();
    else timer = setTimeout(flush, wait);
  };

  const flush = async () => {
    if (destroyed || inFlight || !pending) return;
    const payload = pending;
    pending = null;
    inFlight = true;
    lastSent = performance.now();
    try {
      await fetch(url, { method: "POST", body: JSON.stringify(payload) });
    } catch {} finally {
      inFlight = false;
      if (pending && !destroyed) schedule(false);
    }
  };

  const queue = (patch, { immediate = false, force = false } = {}) => {
    if (destroyed || (!active && !force)) return;
    pending = pending ? { ...pending, ...patch } : { ...patch };
    schedule(immediate);
  };

  const setUserState = (next) => {
    if (next === userState) return;
    userState = next;
    queue({ userState }, { immediate: true });
  };

  const bumpActivity = () => {
    clearTimeout(idleTimer);
    if (document.visibilityState !== "hidden") setUserState(UserIdleState.ACTIVE);
    idleTimer = setTimeout(() => {
      if (document.visibilityState !== "hidden") setUserState(UserIdleState.IDLE);
    }, IDLE_MS);
  };

  const onVisibility = () => {
    if (document.visibilityState === "hidden") {
      clearTimeout(idleTimer);
      setUserState(UserIdleState.AWAY);
    } else {
      bumpActivity();
    }
  };
  const onBlur = () => { clearTimeout(idleTimer); setUserState(UserIdleState.AWAY); };
  const onFocus = () => bumpActivity();

  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("blur", onBlur);
  window.addEventListener("focus", onFocus);
  window.addEventListener("keydown", bumpActivity, { passive: true });
  bumpActivity();

  return {
    setActive(next) {
      active = next;
    },
    sendSnapshot() {
      const api = getApi();
      const bounds = readBounds(api) || lastBounds;
      if (bounds) lastBounds = bounds;
      const sel = api?.getAppState?.().selectedElementIds || lastSelection;
      lastSelection = { ...sel };
      const patch = {
        username: getUsername(),
        userState,
        selectedElementIds: lastSelection,
        ...(bounds ? { bounds } : {}),
        ...(lastPointer ? { pointer: lastPointer, button: lastButton } : {}),
      };
      queue(patch, { immediate: true });
    },
    sendUsername(name) {
      const cleaned = cleanUsername(name);
      if (cleaned) queue({ username: cleaned }, { immediate: true, force: true });
    },
    sendPointer(pointer, button) {
      bumpActivity();
      const buttonChanged = button !== lastButton;
      lastPointer = pointer;
      lastButton = button;
      queue({ pointer, button }, { immediate: buttonChanged });
    },
    sendSelection(selectedElementIds) {
      if (sameSelection(selectedElementIds, lastSelection)) return;
      lastSelection = { ...selectedElementIds };
      queue({ selectedElementIds: lastSelection }, { immediate: true });
    },
    sendBounds(api) {
      const bounds = readBounds(api);
      if (!bounds) return;
      if (lastBounds && bounds.every((n, i) => n === lastBounds[i])) return;
      lastBounds = bounds;
      queue({ bounds });
    },
    syncOnReconnect() {
      queue({ username: getUsername(), userState }, { immediate: true, force: true });
    },
    destroy() {
      destroyed = true;
      clearTimeout(timer);
      clearTimeout(idleTimer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("keydown", bumpActivity);
    },
  };
}
