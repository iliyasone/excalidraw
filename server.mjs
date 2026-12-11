// Локальный Excalidraw: отдаёт сборку и держит сцены data/*.excalidraw в памяти.
// Вкладки и агенты присылают изменённые элементы, сервер сливает их по версиям
// (как reconcileElements в Excalidraw), рассылает остальным и пишет на диск.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import zlib from "node:zlib";
import { generateKeyBetween } from "fractional-indexing";

const root = path.dirname(new URL(import.meta.url).pathname);
const dataDir = path.join(root, "data");
const distDir = path.join(root, "dist");
const port = Number(process.env.PORT || 3010);
const hash = (s) => crypto.createHash("sha1").update(s).digest("hex");
// Порт смотрит в интернет — нужен пароль из файла. Человек вводит его на странице входа и получает
// cookie на 30 дней (она выводится из пароля: сменили пароль — все входы сброшены);
// скрипты и агенты шлют Basic auth (логин любой).
const password = fs.readFileSync(path.join(dataDir, "password"), "utf8").trim();
const session = "session=" + crypto.createHmac("sha256", password).update("excalidraw session").digest("hex");
const authorized = (req) => {
  if ((req.headers.cookie || "").split(/;\s*/).includes(session)) return true;
  const [, b64] = (req.headers.authorization || "").split(" ");
  return Buffer.from(b64 || "", "base64").toString().split(":").slice(1).join(":") === password;
};

// Доступ по ссылке: data/shares.json — {токен: {file, mode: "view" | "edit", created}}.
// У доски не больше одной ссылки; токен — 192 случайных бита, угадать его нельзя.
const sharesFile = path.join(dataDir, "shares.json");
const shares = new Map(fs.existsSync(sharesFile) ? Object.entries(JSON.parse(fs.readFileSync(sharesFile, "utf8"))) : []);
// Сначала диск, потом память: если запись упала, ссылки остаются как были.
const saveShares = (next) => {
  fs.writeFileSync(sharesFile + ".tmp", JSON.stringify(Object.fromEntries(next), null, 2));
  fs.renameSync(sharesFile + ".tmp", sharesFile);
  shares.clear();
  for (const [token, s] of next) shares.set(token, s);
};
const shareOf = (file) => [...shares].find(([, s]) => s.file === file);
// Ссылка действует, пока она есть в shares и доска на месте.
const liveShare = (token) => {
  const s = token && shares.get(token);
  return s && fs.existsSync(path.join(dataDir, s.file)) ? s : null;
};

// Закреплённые доски (наверху списка): data/pins.json — массив имён файлов.
const pinsFile = path.join(dataDir, "pins.json");
const readPins = () => (fs.existsSync(pinsFile) ? JSON.parse(fs.readFileSync(pinsFile, "utf8")) : []);
const savePins = (pins) => {
  fs.writeFileSync(pinsFile + ".tmp", JSON.stringify(pins));
  fs.renameSync(pinsFile + ".tmp", pinsFile);
};

const randomInt = () => crypto.randomInt(1, 2 ** 31);
const randomId = () => crypto.randomBytes(16).toString("base64url").slice(0, 21);
const cleanClient = (s) => (typeof s === "string" && /^[\w-]{1,64}$/.test(s) ? s : null);
const cleanName = (s) => String(s ?? "").replace(/[\x00-\x1f\x7f]/g, "").replace(/\s+/g, " ").trim().slice(0, 40);
const byIndex = (a, b) => {
  const x = a.index ?? "￿", y = b.index ?? "￿";
  return x < y ? -1 : x > y ? 1 : 0;
};
// Правило Excalidraw: побеждает большая version, при равной — меньший versionNonce.
const newer = (a, b) => !b || a.version > b.version || (a.version === b.version && a.versionNonce < b.versionNonce);

const ELEMENT_DEFAULTS = {
  angle: 0, strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid",
  strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [], frameId: null,
  roundness: null, boundElements: null, link: null, locked: false, isDeleted: false,
};

const TEXT_DEFAULTS = {
  fontSize: 20, fontFamily: 5, textAlign: "left", verticalAlign: "top", containerId: null,
  autoResize: true, lineHeight: 1.25,
};
// Примерный размер текста, если его не прислали: ~0.6·fontSize на символ.
const textBox = (e) => {
  const lines = String(e.text).split("\n");
  return {
    width: Math.max(...lines.map((l) => l.length)) * e.fontSize * 0.6,
    height: lines.length * e.fontSize * e.lineHeight,
  };
};

class Scene {
  constructor(file) {
    this.file = file;
    this.clients = new Set(); // {res, client, share}
    this.presence = new Map(); // client -> {username, userState, pointer?, button?, selectedElementIds?, bounds?}
    this.load();
    // Файл поправили руками (не через сервер) — перечитываем и перезагружаем вкладки.
    this.watch = setInterval(() => {
      if (!fs.existsSync(this.file) || hash(fs.readFileSync(this.file)) === this.diskHash) return;
      this.load();
      this.broadcast({ type: "reload" });
    }, 1000);
    // Пингуем SSE-соединения, чтобы прокси не рвали тихие потоки и мёртвые вкладки отваливались сразу.
    this.ping = setInterval(() => {
      for (const c of [...this.clients]) {
        if (c.res.writableEnded || c.res.destroyed) { this.leaveClient(c); continue; }
        try { c.res.write(": ping\n\n"); } catch { this.leaveClient(c); }
      }
    }, 25000);
  }

  load() {
    const text = fs.readFileSync(this.file);
    const doc = JSON.parse(text);
    this.doc = doc;
    this.elements = new Map(doc.elements.map((e) => [e.id, e]));
    this.files = doc.files || {};
    this.diskHash = hash(text);
  }

  toJSON() {
    const elements = [...this.elements.values()].sort(byIndex);
    return { ...this.doc, elements, files: this.files };
  }

  merge(elements = [], files = {}) {
    const changed = [];
    for (const e of elements) {
      if (newer(e, this.elements.get(e.id))) {
        this.elements.set(e.id, e);
        changed.push(e);
      }
    }
    const newFiles = {};
    for (const [id, f] of Object.entries(files)) {
      if (!this.files[id]) newFiles[id] = this.files[id] = f;
    }
    if (changed.length || Object.keys(newFiles).length) this.persist();
    return { elements: changed, files: newFiles };
  }

  // Правка агентом: {add: [...], update: [{id, ...patch}], delete: [id]}.
  edit({ add = [], update = [], delete: del = [] }, files = {}) {
    const now = Date.now();
    const bump = (e) => ({ ...e, version: (e.version || 1) + 1, versionNonce: randomInt(), updated: now });
    const out = [];
    for (const patch of update) {
      const cur = this.elements.get(patch.id);
      if (!cur) throw new Error(`no element ${patch.id}`);
      const next = bump({ ...cur, ...patch });
      if (cur.type === "text" && "text" in patch) {
        if (!("originalText" in patch)) next.originalText = patch.text;
        if (!("width" in patch)) Object.assign(next, textBox(next));
      }
      out.push(next);
    }
    for (const id of del) {
      const cur = this.elements.get(id);
      if (cur) out.push(bump({ ...cur, isDeleted: true }));
    }
    let last = [...this.elements.values()].map((e) => e.index).filter(Boolean).sort().at(-1) ?? null;
    for (const a of add) {
      last = generateKeyBetween(last, null);
      let e = {
        ...ELEMENT_DEFAULTS, ...(a.type === "text" ? TEXT_DEFAULTS : {}), ...a,
        id: a.id || randomId(), seed: a.seed || randomInt(),
        version: 1, versionNonce: randomInt(), updated: now, index: a.index || last,
      };
      if (e.type === "text") e = { originalText: e.text, ...textBox(e), ...e };
      out.push(e);
    }
    return this.merge(out, files);
  }

  persist() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.save(), 300);
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const text = JSON.stringify(this.toJSON());
    fs.writeFileSync(this.file + ".tmp", text);
    fs.renameSync(this.file + ".tmp", this.file);
    this.diskHash = hash(text);
  }

  // Доску переименовали или удалили: недописанное — на диск, открытым вкладкам — куда она делась.
  close(msg) {
    if (this.saveTimer) this.save();
    clearInterval(this.watch);
    clearInterval(this.ping);
    this.broadcast(msg);
    for (const c of this.clients) c.res.end();
    this.clients.clear();
    this.presence.clear();
  }

  // Ссылку отозвали или поменяли ей права: вкладки, открытые по ней, перезагружаются.
  dropShare(token) {
    const kicked = [];
    for (const c of this.clients) {
      if (c.share !== token) continue;
      try { c.res.end(`data: ${JSON.stringify({ type: "share-changed" })}\n\n`); } catch {}
      kicked.push(c);
    }
    for (const c of kicked) this.leaveClient(c);
  }

  broadcast(msg, exceptClient) {
    const data = `data: ${JSON.stringify(msg)}\n\n`;
    for (const c of this.clients) {
      if (exceptClient && c.client === exceptClient) continue;
      if (!c.res.writableEnded && !c.res.destroyed) try { c.res.write(data); } catch {}
    }
  }

  // Присутствие (курсоры, выделение, аватары) шлём только вкладкам редактора (у показа и скриптов нет client).
  broadcastPresence(msg, exceptClient) {
    const data = `data: ${JSON.stringify(msg)}\n\n`;
    for (const c of this.clients) {
      if (!c.client || (exceptClient && c.client === exceptClient)) continue;
      if (!c.res.writableEnded && !c.res.destroyed) try { c.res.write(data); } catch {}
    }
  }

  joinClient(c, name) {
    this.clients.add(c);
    if (!c.client) return;
    const prev = this.presence.get(c.client);
    const cleaned = cleanName(name);
    const entry = prev
      ? { ...prev, ...(cleaned ? { username: cleaned } : {}) }
      : { username: cleaned || "Guest", userState: "active" };
    this.presence.set(c.client, entry);
    const others = Object.fromEntries([...this.presence].filter(([id]) => id !== c.client));
    try { c.res.write(`data: ${JSON.stringify({ type: "presence-init", users: others })}\n\n`); } catch {}
    this.broadcastPresence({ type: "presence", client: c.client, user: entry }, c.client);
  }

  leaveClient(c) {
    if (!this.clients.delete(c) || !c.client) return;
    for (const other of this.clients) if (other.client === c.client) return;
    if (!this.presence.delete(c.client)) return;
    this.broadcastPresence({ type: "presence-leave", client: c.client }, c.client);
  }

  updatePresence(clientId, shareToken, patch) {
    let active = false;
    for (const c of this.clients) {
      if (c.client === clientId && (!shareToken || c.share === shareToken)) { active = true; break; }
    }
    if (!active) return false;
    const entry = this.presence.get(clientId) || { username: "Guest", userState: "active" };
    const next = { ...entry, ...patch };
    if (patch.pointer === null) delete next.pointer;
    this.presence.set(clientId, next);
    this.broadcastPresence({ type: "presence", client: clientId, patch }, clientId);
    return true;
  }
}

const scenes = new Map();
const sceneFor = (f) => {
  if (!scenes.has(f)) scenes.set(f, new Scene(f));
  return scenes.get(f);
};

const fileParam = (u) => path.join(dataDir, path.basename(u.searchParams.get("file") || ""));
const isScene = (f) => f.endsWith(".excalidraw");
const boardName = (name) => String(name || "").replace(/[\/\\:*?"<>|]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
// Превью: светлое и тёмное (тёмное рисует сам Excalidraw, картинки на доске не инвертируются).
const thumbPath = (file, dark) => path.join(dataDir, ".thumbs", file + (dark ? ".dark" : "") + ".png");

const readBody = (req, limit = Infinity, raw = false) => new Promise((resolve, reject) => {
  // Склеиваем буферы, а не строки: иначе символ UTF-8 на стыке чанков бьётся в «��».
  const chunks = [];
  let size = 0;
  req.on("data", (c) => {
    size += c.length;
    if (size > limit) return reject(Object.assign(new Error("request too large"), { status: 413 }));
    chunks.push(c);
  });
  req.on("end", () => resolve(raw ? Buffer.concat(chunks) : Buffer.concat(chunks).toString("utf8")));
  req.on("error", reject);
});

// Ответ со сжатием: brotli или gzip, если браузер умеет; несжимаемое (шрифты, картинки) — как есть.
const compressible = (type = "") => /json|javascript|css|html|svg|text/.test(type);
const send = (req, res, status, headers, body) => {
  const accept = req.headers["accept-encoding"] || "";
  const enc = body.length < 1024 || !compressible(headers["Content-Type"]) ? null
    : accept.includes("br") ? "br" : accept.includes("gzip") ? "gzip" : null;
  if (enc) {
    body = enc === "br"
      ? zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
      : zlib.gzipSync(body);
    headers = { ...headers, "Content-Encoding": enc, Vary: "Accept-Encoding" };
  }
  res.writeHead(status, { ...headers, "Content-Length": body.length });
  res.end(body);
};

// Файлы сборки сжимаем один раз и держим в памяти (ключ — путь, время изменения, кодировка).
const fileCache = new Map();
const sendFile = (req, res, p, headers = {}) => {
  let stat;
  try { stat = fs.statSync(p); } catch { return res.writeHead(404).end(); }
  const accept = req.headers["accept-encoding"] || "";
  const enc = !compressible(headers["Content-Type"]) ? "" : accept.includes("br") ? "br" : accept.includes("gzip") ? "gzip" : "";
  const key = `${p}|${stat.mtimeMs}|${enc}`;
  let body = fileCache.get(key);
  if (!body) {
    try { body = fs.readFileSync(p); } catch { return res.writeHead(503).end(); } // dist пересобирается
    // Промах кэша: быстрый brotli сейчас, максимальный — в фоне (warmCache).
    if (enc === "br") body = zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
    if (enc === "gzip") body = zlib.gzipSync(body, { level: 6 });
    fileCache.set(key, body);
    if (enc === "br") scheduleWarm();
  }
  if (enc) headers = { ...headers, "Content-Encoding": enc, Vary: "Accept-Encoding" };
  res.writeHead(200, { ...headers, "Content-Length": body.length });
  res.end(body);
};

const json = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
};

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".woff2": "font/woff2", ".json": "application/json", ".svg": "image/svg+xml" };

// Файл сборки; страницы (.html) не кэшируем, иначе после пересборки браузер держит старый бандл;
// файлы из assets/ и fonts/ с хэшем или неизменны — кэш на год.
const distFile = (pathname) => {
  const p = path.join(distDir, path.normalize(pathname));
  return p.startsWith(distDir + path.sep) && fs.existsSync(p) && !fs.statSync(p).isDirectory() ? p : null;
};
const sendDist = (req, res, p, headers = {}) => sendFile(req, res, p, {
  "Content-Type": types[path.extname(p)] || "application/octet-stream",
  "Cache-Control": p.endsWith(".html") ? "no-cache" : "private, max-age=31536000, immutable",
  ...headers,
});

// Правка от гостя: только элементы и картинки той формы, которую merge, сортировка и /api/file
// переварят; иначе один кривой запрос уронит сервер при сохранении.
const plain = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
// Глубина вложенности: на слишком глубоком JSON.stringify падает с переполнением стека.
// Рекурсия не глубже max + 1 уровней и без промежуточных массивов: память не растёт с шириной.
const shallow = (x, max = 32) => {
  if (x === null || typeof x !== "object") return true;
  if (max < 0) return false;
  if (Array.isArray(x)) { for (let i = 0; i < x.length; i++) if (!shallow(x[i], max - 1)) return false; }
  else for (const k in x) if (!shallow(x[k], max - 1)) return false;
  return true;
};
const validGuestBody = (b) => plain(b) && shallow(b)
  && (b.elements === undefined || (Array.isArray(b.elements) && b.elements.every((e) => plain(e)
    && typeof e.id === "string" && Number.isFinite(e.version) && Number.isFinite(e.versionNonce)
    && (e.index == null || typeof e.index === "string"))))
  && (b.files === undefined || (plain(b.files) && Object.values(b.files).every((f) => plain(f) && typeof f.dataURL === "string")));

// Пакет присутствия: пропускаем только известные поля нужного типа (курсор, имя, выделение, область экрана).
const sanitizePresence = (b) => {
  if (!plain(b)) return null;
  const patch = {};
  if (typeof b.username === "string") {
    const name = cleanName(b.username);
    if (name) patch.username = name;
  }
  if (b.pointer === null) patch.pointer = null;
  else if (plain(b.pointer) && Number.isFinite(b.pointer.x) && Number.isFinite(b.pointer.y)) {
    patch.pointer = { x: b.pointer.x, y: b.pointer.y, tool: b.pointer.tool === "laser" ? "laser" : "pointer" };
  }
  if (b.button === "up" || b.button === "down") patch.button = b.button;
  if (b.userState === "active" || b.userState === "idle" || b.userState === "away") patch.userState = b.userState;
  if (plain(b.selectedElementIds)) {
    const sel = {};
    let n = 0;
    for (const [id, v] of Object.entries(b.selectedElementIds)) {
      if (v === true && id.length <= 64) { sel[id] = true; if (++n >= 200) break; }
    }
    patch.selectedElementIds = sel;
  }
  if (Array.isArray(b.bounds) && b.bounds.length === 4 && b.bounds.every(Number.isFinite)) {
    patch.bounds = [b.bounds[0], b.bounds[1], b.bounds[2], b.bounds[3]];
  }
  return Object.keys(patch).length ? patch : null;
};

// Что можно по ссылке: читать доску, её картинки и поток правок, слать свой курсор; править — только с правом "edit".
const shareAllows = (u, req, share) => req.method === "GET"
  ? ["/api/shared", "/api/scene", "/api/file", "/api/events"].includes(u.pathname)
  : req.method === "POST" && (u.pathname === "/api/presence" || (u.pathname === "/api/scene" && share.mode === "edit"));

async function handle(req, res) {
  // Адрес страницы (с токеном) не уходит чужим сайтам по ссылкам с доски.
  res.setHeader("Referrer-Policy", "no-referrer");
  // Иконка открыта: браузер показывает её во вкладке ещё до ввода пароля.
  if (req.url === "/favicon.svg") return sendFile(req, res, path.join(distDir, "favicon.svg"), { "Content-Type": "image/svg+xml" });
  const u = new URL(req.url, "http://x");
  const client = u.searchParams.get("client");

  // Страница по ссылке /s/<токен> открывается без пароля; отозванная — 404.
  const pageToken = /^\/s\/([\w-]+)$/.exec(u.pathname)?.[1];
  if (pageToken) {
    if (!liveShare(pageToken)) {
      return send(req, res, 404, { "Content-Type": "text/html; charset=utf-8" },
        Buffer.from('<!doctype html><meta charset="utf-8"><title>Excalidraw</title><p style="font:16px system-ui;padding:40px;color:#555">This link no longer works: access to the board was closed.</p>'));
    }
    return sendDist(req, res, path.join(distDir, "index.html"), { "X-Robots-Tag": "noindex" });
  }

  // API по ссылке (?share=<токен>) видит только свою доску, что бы ни пришло в ?file.
  let f, share = null;
  if (u.searchParams.has("share")) {
    share = liveShare(u.searchParams.get("share"));
    if (!share) return json(res, 403, { error: "link no longer works" });
    if (!shareAllows(u, req, share)) return json(res, 403, { error: "not allowed by link" });
    f = path.join(dataDir, share.file);
  } else if (u.pathname === "/api/login" && req.method === "POST") {
    if ((await readBody(req, 4096)) !== password) return json(res, 401, { error: "wrong password" });
    res.writeHead(204, { "Set-Cookie": `${session}; Path=/; Max-Age=${30 * 86400}; HttpOnly; Secure; SameSite=Lax` });
    return res.end();
  } else if (!authorized(req)) {
    // Без пароля отдаём только сборку (её видит и страница по ссылке): в ней нет данных.
    const p = /^\/(assets|fonts)\//.test(u.pathname) && distFile(u.pathname);
    if (p) return sendDist(req, res, p);
    if (u.pathname.startsWith("/api/")) return json(res, 401, { error: "password required" });
    // Страница — форма входа по тому же адресу: после входа она перезагружается в нужную страницу.
    return sendDist(req, res, path.join(distDir, "login.html"), { "X-Robots-Tag": "noindex" });
  } else f = fileParam(u);

  if (u.pathname === "/api/shared") return json(res, 200, { file: share.file, mode: share.mode });

  // Ссылки досок (только с паролем). GET без file — все: {файл: {token, mode, created}}.
  if (u.pathname === "/api/shares") {
    if (!u.searchParams.has("file")) {
      return json(res, 200, Object.fromEntries([...shares].map(([token, s]) => [s.file, { token, ...s }])));
    }
    const file = path.basename(f);
    if (!isScene(f) || !fs.existsSync(f)) return json(res, 404, { error: "no such board" });
    const out = (entry) => json(res, 200, entry ? { token: entry[0], ...entry[1] } : null);
    if (req.method === "GET") return out(shareOf(file));
    if (req.method !== "POST" && req.method !== "DELETE") return json(res, 405, { error: "GET, POST or DELETE" });
    const body = req.method === "POST" ? JSON.parse(await readBody(req)) : {};
    // Дальше без await: два одновременных запроса не создадут доске две ссылки.
    const cur = shareOf(file);
    const mode = body.mode ? (body.mode === "edit" ? "edit" : "view") : cur?.[1].mode ?? "view";
    if (cur && req.method === "POST" && !body.renew && mode === cur[1].mode) return out(cur);
    // Старая запись уходит сразу: ссылка перестаёт работать, открытые по ней вкладки отключаются
    // (при смене прав они перезагружаются и открываются уже с новыми).
    const next = new Map(shares);
    if (cur) next.delete(cur[0]);
    // POST {mode, renew}: создать ссылку или сменить права (токен тот же); renew — новый токен.
    const token = cur && !body.renew ? cur[0] : crypto.randomBytes(24).toString("base64url");
    if (req.method === "POST") next.set(token, { file, mode, created: cur && !body.renew ? cur[1].created : Date.now() });
    saveShares(next);
    if (cur) scenes.get(f)?.dropShare(cur[0]);
    return out(req.method === "POST" ? [token, shares.get(token)] : null);
  }

  if (u.pathname === "/api/boards") {
    if (req.method === "POST") {
      // Новая доска: имя файла = имя доски без символов, недопустимых в пути.
      // {name} — пустая; {name, scene} — импорт файла; {name, from} — копия доски from.
      const body = JSON.parse(await readBody(req));
      // Без имени — «Без названия <дата>», как у Excalidraw+.
      const base = boardName(body.name) || (body.from || body.scene ? "" : `Untitled ${new Date().toISOString().slice(0, 10)}`);
      if (!base) return json(res, 400, { error: "name required" });
      let doc = { type: "excalidraw", version: 2, source: "excalidraw-self-hosted", elements: [], appState: { viewBackgroundColor: "#ffffff" }, files: {} };
      if (body.from) {
        const src = path.join(dataDir, path.basename(body.from));
        if (!isScene(src) || !fs.existsSync(src)) return json(res, 404, { error: "no such board" });
        doc = scenes.has(src) ? scenes.get(src).toJSON() : JSON.parse(fs.readFileSync(src, "utf8"));
      } else if (body.scene) {
        if (!Array.isArray(body.scene.elements)) return json(res, 400, { error: "not an Excalidraw file" });
        doc = { ...doc, ...body.scene, files: body.scene.files || {} };
      }
      // Импорт и копия берут свободное имя («Имя (2)»), новая пустая доска с занятым именем — ошибка.
      let file = base + ".excalidraw";
      if (body.from || body.scene || !body.name) for (let n = 2; fs.existsSync(path.join(dataDir, file)); n++) file = `${base} (${n}).excalidraw`;
      else if (fs.existsSync(path.join(dataDir, file))) return json(res, 409, { error: "a board with this name already exists", file });
      fs.writeFileSync(path.join(dataDir, file), JSON.stringify(doc));
      return json(res, 201, { file });
    }
    if (req.method === "PATCH" || req.method === "DELETE") {
      if (!isScene(f) || !fs.existsSync(f)) return json(res, 404, { error: "no such board" });
      const file = path.basename(f);
      let to;
      if (req.method === "PATCH") {
        const body = JSON.parse(await readBody(req));
        // {pinned} — закрепить или открепить.
        if ("pinned" in body) {
          const pins = readPins().filter((p) => p !== file);
          savePins(body.pinned ? [file, ...pins] : pins);
          return json(res, 200, { file, pinned: !!body.pinned });
        }
        // {name} — переименование: файл доски, её превью и колоды (<имя>.deck.json, <имя>.<колода>.deck.json).
        const base = boardName(body.name);
        if (!base) return json(res, 400, { error: "name required" });
        to = path.join(dataDir, base + ".excalidraw");
        if (to === f) return json(res, 200, { file });
        if (fs.existsSync(to)) return json(res, 409, { error: "a board with this name already exists" });
      } else {
        // Удаление: доска уходит в data/backups/deleted, оттуда её можно вернуть.
        fs.mkdirSync(path.join(dataDir, "backups", "deleted"), { recursive: true });
        to = path.join(dataDir, "backups", "deleted", `${file.replace(/\.excalidraw$/, "")} ${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.excalidraw`);
      }
      const newFile = req.method === "PATCH" ? path.basename(to) : null;
      scenes.get(f)?.close({ type: newFile ? "renamed" : "deleted", file: newFile });
      scenes.delete(f);
      fs.renameSync(f, to);
      fs.rmSync(thumbPath(file), { force: true });
      fs.rmSync(thumbPath(file, true), { force: true });
      if (readPins().includes(file)) savePins(readPins().flatMap((p) => (p !== file ? [p] : newFile ? [newFile] : [])));
      const cur = shareOf(file);
      if (cur) {
        const next = new Map(shares);
        if (newFile) next.set(cur[0], { ...cur[1], file: newFile });
        else next.delete(cur[0]);
        saveShares(next);
      }
      if (newFile) {
        const oldBase = file.replace(/\.excalidraw$/, ""), newBase = newFile.replace(/\.excalidraw$/, "");
        for (const d of fs.readdirSync(dataDir)) {
          if (d === `${oldBase}.deck.json` || (d.startsWith(oldBase + ".") && d.endsWith(".deck.json") && !d.slice(oldBase.length + 1, -10).includes("."))) {
            fs.renameSync(path.join(dataDir, d), path.join(dataDir, newBase + d.slice(oldBase.length)));
          }
        }
      }
      return json(res, 200, { file: newFile });
    }
    const pins = readPins();
    // ?file= — только эта доска (редактору нужно знать, закреплена ли она и есть ли слайды).
    const only = u.searchParams.get("file");
    const boards = fs.readdirSync(dataDir).filter((file) => isScene(file) && (!only || file === path.basename(only))).map((file) => {
      const p = path.join(dataDir, file);
      const elements = scenes.has(p) ? [...scenes.get(p).elements.values()] : JSON.parse(fs.readFileSync(p, "utf8")).elements;
      const live = elements.filter((e) => !e.isDeleted);
      let thumb = 0;
      try { thumb = fs.statSync(thumbPath(file)).mtimeMs; } catch {}
      return { file, slides: live.filter((e) => e.type === "frame").length, elements: live.length, updated: fs.statSync(p).mtimeMs, thumb, pinned: pins.includes(file) };
    });
    return json(res, 200, boards.sort((a, b) => b.updated - a.updated));
  }

  // Превью доски для списка: PNG рисует браузер (тем же Excalidraw) и присылает сюда.
  if (u.pathname === "/api/thumb") {
    if (!isScene(f) || !fs.existsSync(f)) return json(res, 404, { error: "no such board" });
    const p = thumbPath(path.basename(f), u.searchParams.get("theme") === "dark");
    if (req.method === "POST") {
      const body = Buffer.from(await readBody(req, 4 * 2 ** 20, true));
      if (body.subarray(1, 4).toString() !== "PNG") return json(res, 400, { error: "PNG required" });
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p + ".tmp", body);
      fs.renameSync(p + ".tmp", p);
      return json(res, 200, { thumb: fs.statSync(p).mtimeMs });
    }
    if (!fs.existsSync(p)) return json(res, 404, { error: "no preview yet" });
    return sendFile(req, res, p, { "Content-Type": "image/png", "Cache-Control": "private, max-age=31536000, immutable" });
  }

  if (u.pathname === "/api/scene") {
    if (!isScene(f) && !f.endsWith(".deck.json")) return json(res, 404, { error: "no such board" });
    if (!fs.existsSync(f)) return json(res, 404, { error: "no file" });
    if (!isScene(f)) {
      // Колоды (*.deck.json) — обычные файлы.
      return send(req, res, 200, { "Content-Type": "application/json; charset=utf-8" }, fs.readFileSync(f));
    }
    const scene = sceneFor(f);
    if (req.method === "GET") {
      const doc = scene.toJSON();
      // ?lite=1 — без содержимого картинок: браузер берёт их из /api/file и кэширует.
      if (u.searchParams.get("lite")) {
        doc.files = Object.fromEntries(Object.entries(doc.files).map(([id, { dataURL, ...meta }]) => [id, meta]));
      }
      return send(req, res, 200, { "Content-Type": "application/json; charset=utf-8" }, Buffer.from(JSON.stringify(doc)));
    }
    // POST/PUT: элементы (целая сцена или только изменённые) — сливаем по версиям.
    const body = JSON.parse(await readBody(req, share ? 50 * 2 ** 20 : Infinity));
    // Пока тело шло, ссылку могли отозвать или лишить права правки.
    if (share && liveShare(u.searchParams.get("share"))?.mode !== "edit") return json(res, 403, { error: "link no longer works" });
    if (share && !validGuestBody(body)) return json(res, 400, { error: "invalid elements" });
    const changed = scene.merge(body.elements, body.files);
    if (changed.elements.length || Object.keys(changed.files).length) scene.broadcast({ type: "elements", ...changed }, client);
    return json(res, 200, { merged: changed.elements.length });
  }

  if (u.pathname === "/api/file") {
    // Картинка доски. Excalidraw не меняет файл под тем же id, поэтому кэш на год.
    const data = isScene(f) && fs.existsSync(f) && sceneFor(f).files[u.searchParams.get("id")];
    const m = data && /^data:([^;]+);base64,(.*)$/s.exec(data.dataURL);
    if (!m) return json(res, 404, { error: "no file" });
    // Картинку мог загрузить гость по ссылке: как страница она не исполняется (sandbox, nosniff).
    return send(req, res, 200, {
      "Content-Type": m[1], "Cache-Control": "private, max-age=31536000, immutable",
      "Content-Security-Policy": "sandbox", "X-Content-Type-Options": "nosniff",
    }, Buffer.from(m[2], "base64"));
  }

  if (u.pathname === "/api/edit" && req.method === "POST") {
    const scene = sceneFor(f);
    try {
      const body = JSON.parse(await readBody(req));
      const changed = scene.edit(body, body.files);
      scene.broadcast({ type: "elements", ...changed });
      return json(res, 200, { ids: changed.elements.map((e) => e.id) });
    } catch (e) {
      return json(res, 400, { error: String(e.message || e) });
    }
  }

  if (u.pathname === "/api/pdf") {
    const out = f.replace(/\.excalidraw$/, "") + ".pdf";
    execFile("node", [path.join(root, "scripts/pdf.mjs"), path.basename(f), out], { cwd: root, timeout: 300000 }, (err, _o, stderr) => {
      if (err) return res.writeHead(500).end(stderr || String(err));
      sendFile(req, res, out, { "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${path.basename(out)}"` });
    });
    return;
  }

  if (u.pathname === "/api/presence" && req.method === "POST") {
    const clientId = cleanClient(client);
    if (!clientId || !isScene(f)) return json(res, 400, { error: "invalid presence request" });
    const scene = scenes.get(f);
    if (!scene) return res.writeHead(204).end();
    const raw = await readBody(req, 16 * 1024);
    let body;
    try { body = JSON.parse(raw); } catch { return json(res, 400, { error: "invalid JSON" }); }
    const patch = sanitizePresence(body);
    if (!patch) return res.writeHead(204).end();
    if (!scene.updatePresence(clientId, share && u.searchParams.get("share"), patch)) return res.writeHead(404).end();
    return res.writeHead(204).end();
  }

  if (u.pathname === "/api/events") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
    res.write(": ok\n\n");
    if (isScene(f) && fs.existsSync(f)) {
      const scene = sceneFor(f);
      const c = { res, client: cleanClient(client), share: share && u.searchParams.get("share") };
      scene.joinClient(c, u.searchParams.get("name"));
      req.on("close", () => scene.leaveClient(c));
      return;
    }
    // Не сцена (колода) — следим за файлом.
    let last = fs.existsSync(f) ? hash(fs.readFileSync(f)) : "";
    const tick = setInterval(() => {
      const h = fs.existsSync(f) ? hash(fs.readFileSync(f)) : "";
      if (h === last) return;
      last = h;
      res.write(`data: ${JSON.stringify({ type: "reload" })}\n\n`);
    }, 700);
    req.on("close", () => clearInterval(tick));
    return;
  }

  sendDist(req, res, distFile(u.pathname) || path.join(distDir, "index.html"));
}

// Сжимаем сборку максимальным brotli в фоне: при старте и после каждой пересборки.
const maxBrotli = new Set(); // ключи, уже сжатые на максимум
async function warmCache() {
  const { promisify } = await import("node:util");
  const br = promisify(zlib.brotliCompress);
  for (const name of fs.readdirSync(distDir, { recursive: true })) {
    const p = path.join(distDir, name);
    if (!/\.(js|css|html|svg)$/.test(p)) continue;
    let key;
    try { key = `${p}|${fs.statSync(p).mtimeMs}|br`; } catch { continue; }
    if (maxBrotli.has(key)) continue;
    fileCache.set(key, await br(fs.readFileSync(p), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }));
    maxBrotli.add(key);
  }
  // Старые версии файлов из кэша убираем.
  for (const key of fileCache.keys()) {
    const [p, mtime] = key.split("|");
    let now;
    try { now = String(fs.statSync(p).mtimeMs); } catch { now = null; }
    if (now !== mtime) { fileCache.delete(key); maxBrotli.delete(key); }
  }
}
let warmTimer;
const scheduleWarm = () => {
  clearTimeout(warmTimer);
  warmTimer = setTimeout(() => warmCache().catch((e) => console.error("warmCache", e)), 1000);
};
scheduleWarm();
fs.watch(path.dirname(distDir), (_, name) => name === "dist" && scheduleWarm());

// HOSTS — адреса через запятую; по умолчанию все интерфейсы.
for (const host of (process.env.HOSTS || "0.0.0.0").split(",")) {
  http.createServer((req, res) => handle(req, res).catch((e) => {
    console.error(e);
    if (!res.headersSent) json(res, e.status || 500, { error: String(e.message || e) });
  })).listen(port, host, () => console.log(`http://${host}:${port}`));
}
