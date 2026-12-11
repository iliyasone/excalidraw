import { useEffect, useRef, useState } from "react";
import { Excalidraw, MainMenu, Sidebar, restore, exportToSvg, reconcileElements, CaptureUpdateAction, zoomToFitBounds } from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import { fetchScene, fetchFiles } from "./scene.js";
import { share, boardQuery } from "./access.js";
import { ShareDialog, InlineName } from "./share.jsx";
import { useTheme, setChoice } from "./theme.js";
import { ThemeSwitch, DeleteDialog, boardUrl, title, thumbUrl, ago, plural } from "./home.jsx";
import { Icon } from "./icons.jsx";
import { loadUsername, saveUsername, cleanUsername, createPresence } from "./presence.js";

window.exportToSvg = exportToSvg; // для scripts/pdf.mjs и scripts/shot.mjs

const client = crypto.randomUUID?.() || (Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)); // id вкладки: сервер не шлёт ей её же записи и курсор

const gone = <p style={{ font: "16px system-ui", padding: 40, color: "#888" }}>This link no longer works: access to the board was closed.</p>;

// Доска по ссылке /s/<токен>: имя доски и права (просмотр или правка) знает только сервер.
export function Shared() {
  const [info, setInfo] = useState(); // undefined — грузится, null — ссылку отозвали
  useEffect(() => {
    fetch(`/api/shared?${boardQuery()}`).then((r) => (r.ok ? r.json() : null)).then(setInfo, () => setInfo(null));
  }, []);
  if (info === undefined) return null;
  return info ? <Editor file={info.file} mode={info.mode} /> : gone;
}

// mode: "edit" или "view" (тогда правки не отправляются, а сервер их и не примет).
export function Editor({ file, mode = "edit" }) {
  const url = `/api/scene?${boardQuery(file)}&client=${client}`;
  const [initial, setInitial] = useState(null);
  const [sharing, setSharing] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [slides, setSlides] = useState(0);
  const [collaboratorCount, setCollaboratorCount] = useState(0);
  const [nameDraft, setNameDraft] = useState(loadUsername);
  const usernameRef = useRef(nameDraft);
  useEffect(() => {
    if (share) return;
    fetch(`/api/boards?file=${encodeURIComponent(file)}`).then((r) => r.json()).then(([b]) => {
      setPinned(!!b?.pinned);
      setSlides(b?.slides || 0);
    });
  }, []);
  const pin = async () => {
    const r = await fetch(`/api/boards?file=${encodeURIComponent(file)}`, { method: "PATCH", body: JSON.stringify({ pinned: !pinned }) });
    if (r.ok) setPinned(!pinned);
  };
  const duplicate = async () => {
    const r = await fetch("/api/boards", { method: "POST", body: JSON.stringify({ name: `${title(file)} copy`, from: file }) });
    if (r.ok) open(boardUrl((await r.json()).file));
  };
  const [themeChoice, theme] = useTheme();
  const seenTheme = useRef(theme);
  const api = useRef(null);
  const synced = useRef(new Map()); // id -> version, которую сервер уже знает
  const sentFiles = useRef(new Set());
  const timer = useRef(null);
  const collaborators = useRef(new Map()); // socketId -> Collaborator (без bounds)
  const peerBounds = useRef(new Map()); // socketId -> [minX, minY, maxX, maxY]
  const following = useRef(null); // socketId участника, за которым сейчас следим
  const followUnsub = useRef(null);
  const presence = useRef(null);

  const flushCollaborators = () => {
    const a = api.current;
    if (!a) return;
    a.updateScene({ collaborators: new Map(collaborators.current), captureUpdate: CaptureUpdateAction.NEVER });
  };

  const followViewport = (bounds) => {
    const a = api.current;
    if (!a || !bounds) return;
    const appState = a.getAppState();
    if (!appState.width || !appState.height) return;
    const { appState: next } = zoomToFitBounds({ bounds, appState, fitToViewport: true, viewportZoomFactor: 1 });
    a.updateScene({
      appState: { scrollX: next.scrollX, scrollY: next.scrollY, zoom: next.zoom },
      captureUpdate: CaptureUpdateAction.NEVER,
    });
  };

  const applyPeer = (id, patch, replace = false) => {
    const { bounds, ...rest } = patch || {};
    if (Array.isArray(bounds) && bounds.length === 4) peerBounds.current.set(id, bounds);
    const prev = replace ? {} : (collaborators.current.get(id) || {});
    const next = { ...prev, ...rest, socketId: id };
    if (rest.pointer === null) delete next.pointer;
    collaborators.current.set(id, next);
    return { bounds, username: rest.username };
  };

  const onNameChange = (value) => {
    setNameDraft(value);
    const cleaned = cleanUsername(value);
    if (!cleaned) return;
    usernameRef.current = cleaned;
    saveUsername(cleaned);
    presence.current?.sendUsername(cleaned);
  };
  const onNameBlur = () => setNameDraft(usernameRef.current);

  const remember = (elements, files) => {
    for (const e of elements) synced.current.set(e.id, e.version);
    for (const id of Object.keys(files || {})) sentFiles.current.add(id);
  };

  const pendingFiles = useRef([]); // картинки, пришедшие раньше, чем готов редактор

  const load = async () => {
    const scene = await fetchScene(file, client);
    synced.current.clear();
    remember(scene.elements, scene.files);
    fetchFiles(file, scene, (f) => (api.current ? api.current.addFiles([f]) : pendingFiles.current.push(f)));
    const restored = restore({ ...scene, files: {} }, null, null);
    if (collaborators.current.size) {
      restored.appState = { ...restored.appState, collaborators: new Map(collaborators.current) };
    }
    return restored;
  };

  useEffect(() => {
    load().then((d) => setInitial(d));
    const q = boardQuery(file);
    const initialName = usernameRef.current;
    const p = createPresence({
      url: `/api/presence?${q}&client=${client}`,
      getUsername: () => usernameRef.current,
      getApi: () => api.current,
    });
    presence.current = p;

    let openedOnce = false;
    const es = new EventSource(`/api/events?${q}&client=${client}&name=${encodeURIComponent(initialName)}`);
    const syncCount = () => {
      const n = collaborators.current.size;
      setCollaboratorCount(n);
      p.setActive(n > 0);
    };
    es.onmessage = async (ev) => {
      const msg = JSON.parse(ev.data);
      // Ссылку отозвали или сменили ей права: перезагрузка откроет доску с новыми или покажет, что доступа нет.
      if (msg.type === "share-changed") return location.reload();
      // Доску переименовали или удалили из списка досок.
      if (msg.type === "renamed" && !share) return location.replace(`/?file=${encodeURIComponent(msg.file)}`);
      if (msg.type === "deleted" || msg.type === "renamed") return location.replace(share ? location.href : "/");
      // Присутствие (аватары, курсоры, выделение, следование) обновляем даже до готовности редактора.
      if (msg.type === "presence-init") {
        collaborators.current.clear();
        peerBounds.current.clear();
        for (const [id, user] of Object.entries(msg.users || {})) {
          if (id !== client) applyPeer(id, user, true);
        }
        syncCount();
        flushCollaborators();
        if (collaborators.current.size > 0) p.sendSnapshot();
        return;
      }
      if (msg.type === "presence") {
        if (!msg.client || msg.client === client) return;
        const wasNew = !collaborators.current.has(msg.client);
        const { bounds, username } = applyPeer(msg.client, msg.user || msg.patch, !!msg.user);
        syncCount();
        flushCollaborators();
        if (following.current === msg.client) {
          if (bounds) followViewport(bounds);
          if (username && api.current) {
            api.current.updateScene({
              appState: { userToFollow: { socketId: msg.client, username } },
              captureUpdate: CaptureUpdateAction.NEVER,
            });
          }
        }
        if (wasNew) p.sendSnapshot();
        return;
      }
      if (msg.type === "presence-leave") {
        collaborators.current.delete(msg.client);
        peerBounds.current.delete(msg.client);
        if (following.current === msg.client) following.current = null;
        syncCount();
        flushCollaborators();
        return;
      }
      const a = api.current;
      if (!a) return;
      if (msg.type === "reload") {
        const d = await load();
        a.updateScene({ elements: d.elements, captureUpdate: CaptureUpdateAction.NEVER });
        return;
      }
      // Чужие правки (другая вкладка, агент) — сливаем по версиям, свои незаконченные не теряем.
      remember(msg.elements, msg.files);
      if (Object.keys(msg.files || {}).length) a.addFiles(Object.values(msg.files));
      const elements = reconcileElements(a.getSceneElementsIncludingDeleted(), msg.elements, a.getAppState());
      a.updateScene({ elements, captureUpdate: CaptureUpdateAction.NEVER });
    };
    // Поток закрылся насовсем (сервер ответил 403 — ссылку отозвали): перезагрузка покажет это.
    es.onerror = () => share && es.readyState === EventSource.CLOSED && location.reload();
    // Пока поток не был подключён (при открытии или после обрыва), права ссылки могли смениться.
    es.onopen = async () => {
      if (openedOnce || usernameRef.current !== initialName) p.syncOnReconnect();
      openedOnce = true;
      if (!share) return;
      const r = await fetch(`/api/shared?${boardQuery(file)}`);
      if (!r.ok || (await r.json()).mode !== mode) location.reload();
    };
    const onUnload = () => es.close();
    const onPageShow = (e) => { if (e.persisted) location.reload(); };
    window.addEventListener("pagehide", onUnload);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      window.removeEventListener("pagehide", onUnload);
      window.removeEventListener("pageshow", onPageShow);
      clearTimeout(timer.current);
      timer.current = null;
      followUnsub.current?.();
      p.destroy();
      presence.current = null;
      es.close();
    };
  }, []);

  // Шлём только элементы, чья версия отличается от известной серверу.
  const onChange = (_elements, appState) => {
    // Тему переключили в меню Excalidraw — запоминаем для всех страниц.
    if (appState.theme !== seenTheme.current) {
      seenTheme.current = appState.theme;
      if (appState.theme !== theme) setChoice(appState.theme);
    }
    // Если initializeScene сбросил collaborators при монтировании — сразу возвращаем актуальных участников.
    if (collaborators.current.size > 0 && appState.collaborators.size === 0) flushCollaborators();
    presence.current?.sendSelection(appState.selectedElementIds);
    if (mode !== "edit" || timer.current) return;
    timer.current = setTimeout(async () => {
      timer.current = null;
      const a = api.current;
      if (!a) return;
      const elements = a.getSceneElementsIncludingDeleted().filter((e) => synced.current.get(e.id) !== e.version);
      const files = Object.fromEntries(Object.entries(a.getFiles()).filter(([id]) => !sentFiles.current.has(id)));
      if (!elements.length && !Object.keys(files).length) return;
      remember(elements, files);
      const r = await fetch(url, { method: "POST", body: JSON.stringify({ elements, files }) });
      if (share && r.status === 403) location.reload();
    }, 250);
  };

  const nameItem = (
    <MainMenu.ItemCustom>
      <div className="ui menu-name">
        <label htmlFor="collab-name">Your name</label>
        <input id="collab-name" value={nameDraft} maxLength={40} placeholder="Your name"
          onChange={(e) => onNameChange(e.target.value)} onBlur={onNameBlur}
          onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") e.target.blur(); }} />
      </div>
    </MainMenu.ItemCustom>
  );

  if (!initial) return null;
  return (<>
    <Excalidraw
      initialData={initial}
      isCollaborating={collaboratorCount > 0}
      excalidrawAPI={(a) => {
        if (api.current === a) return;
        api.current = window.excalidrawAPI = a;
        if (pendingFiles.current.length) a.addFiles(pendingFiles.current.splice(0));
        followUnsub.current?.();
        followUnsub.current = a.onUserFollow(({ userToFollow, action }) => {
          if (action === "FOLLOW") {
            following.current = userToFollow.socketId;
            followViewport(peerBounds.current.get(userToFollow.socketId));
          } else {
            following.current = null;
          }
        });
        setTimeout(() => {
          a.scrollToContent(undefined, { fitToContent: true });
          if (collaborators.current.size) {
            flushCollaborators();
            presence.current?.sendSnapshot();
          }
        }, 100);
      }}
      onChange={onChange}
      onPointerUpdate={({ pointer, button, pointersMap }) => {
        if (pointersMap.size > 1) return;
        presence.current?.sendPointer(pointer, button);
      }}
      onScrollChange={() => {
        if (following.current) return;
        presence.current?.sendBounds(api.current);
      }}
      viewModeEnabled={mode === "view" || undefined}
      renderTopRightUI={(isMobile) => share ? null : (
        <span className="ui top-right">
          <Sidebar.Trigger name="boards" icon={<Icon name="panel" size={16} />} title="Boards sidebar" />
          <button className={`btn btn-primary share-btn${isMobile ? " icon-btn" : ""}`} onClick={() => setSharing(true)} title="Share the board by link" aria-label="Share">
            <Icon name="link" size={17} />{!isMobile && "Share"}
          </button>
        </span>
      )}
      langCode="en"
      name={file.replace(/\.excalidraw$/, "")}
      theme={theme}
      UIOptions={{ canvasActions: { toggleTheme: true } }}
    >
      {share ? (
        // По ссылке — ни списка досок, ни показа, ни PDF: только эта доска.
        <MainMenu>
          <MainMenu.DefaultItems.SaveAsImage />
          <MainMenu.Separator />
          {nameItem}
          <MainMenu.ItemCustom><div className="ui menu-theme">Theme<ThemeSwitch choice={themeChoice} /></div></MainMenu.ItemCustom>
        </MainMenu>
      ) : (
        <MainMenu>
          <MainMenu.Item icon={<Icon name="boards" size={16} />} onSelect={() => (location.href = "/")}>All boards</MainMenu.Item>
          <MainMenu.Item icon={<Icon name="pencil" size={16} />} onSelect={() => setRenaming(true)}>Rename</MainMenu.Item>
          <MainMenu.Item icon={<Icon name="link" size={16} />} onSelect={() => setSharing(true)}>Share…</MainMenu.Item>
          <MainMenu.Item icon={<Icon name="pin" size={16} />} onSelect={pin}>{pinned ? "Unpin" : "Pin to top"}</MainMenu.Item>
          {slides > 0 && (
            <MainMenu.Item icon={<Icon name="play" size={16} />} onSelect={() => open(`/present?file=${encodeURIComponent(file)}`)}>
              Present slides
            </MainMenu.Item>
          )}
          <MainMenu.DefaultItems.SaveAsImage />
          {slides > 0 && (
            <MainMenu.Item icon={<Icon name="pdf" size={16} />} onSelect={() => open(`/api/pdf?file=${encodeURIComponent(file)}`)}>
              Download slides as PDF
            </MainMenu.Item>
          )}
          <MainMenu.Item icon={<Icon name="copy" size={16} />} onSelect={duplicate}>Duplicate</MainMenu.Item>
          <MainMenu.Separator />
          <MainMenu.Item icon={<Icon name="trash" size={16} />} onSelect={() => setDeleting(true)} className="danger-item">Delete…</MainMenu.Item>
          <MainMenu.Separator />
          <MainMenu.DefaultItems.Help />
          <MainMenu.Separator />
          {nameItem}
          <MainMenu.ItemCustom><div className="ui menu-theme">Theme<ThemeSwitch choice={themeChoice} /></div></MainMenu.ItemCustom>
          <MainMenu.DefaultItems.ChangeCanvasBackground />
        </MainMenu>
      )}
      {!share && <BoardsSidebar file={file} dark={theme === "dark"} />}
    </Excalidraw>
    <div className="ui editor-bar">
      {!share && <a className="btn btn-ghost" href="/" title="Go to all boards"><Icon name="back" size={16} />All boards</a>}
      {!share && <span className="divider" />}
      {share ? <span className="name">{file.replace(/\.excalidraw$/, "")}</span> : (
        renaming
          ? <InlineName file={file} className="name" onDone={(f) => (f ? location.replace(boardUrl(f)) : setRenaming(false))} onError={alert} />
          : <button className="btn btn-ghost name" onClick={() => setRenaming(true)} title="Rename">
              <span>{file.replace(/\.excalidraw$/, "")}</span><Icon name="pencil" size={14} className="edit-icon" />
            </button>
      )}
    </div>
    {sharing && <ShareDialog file={file} onClose={() => setSharing(false)} username={nameDraft} onUsernameChange={onNameChange} onUsernameBlur={onNameBlur} />}
    {deleting && <DeleteDialog board={{ file }} onClose={() => setDeleting(false)} onDone={() => location.replace("/")} />}
  </>);
}

// Боковая панель «Доски»: перейти на другую доску, не выходя на страницу всех досок.
// Порядок как на странице всех досок: закреплённые сверху, дальше — недавние.
function BoardsSidebar({ file, dark }) {
  const [boards, setBoards] = useState(null);
  const [query, setQuery] = useState("");
  const [docked, setDocked] = useState(false);
  const q = query.trim().toLowerCase();
  const list = (boards || []).filter((b) => title(b.file).toLowerCase().includes(q));
  return (
    <Sidebar name="boards" docked={docked} onDock={setDocked}
      onStateChange={(s) => s?.name === "boards" && fetch("/api/boards").then((r) => r.json()).then(setBoards)}>
      <Sidebar.Header><span className="ui boards-title">Boards</span></Sidebar.Header>
      <div className="ui boards-list">
        <label className="search">
          <Icon name="search" size={16} />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search boards" aria-label="Search boards" />
        </label>
        <a className="boards-item new" href="/?new=1"><span className="mini"><Icon name="plus" size={18} /></span><span className="text"><b>New board</b></span></a>
        {[...list.filter((b) => b.pinned), ...list.filter((b) => !b.pinned)].map((b) => (
          <a key={b.file} href={boardUrl(b.file)} aria-current={b.file === file} className="boards-item">
            <span className="mini">{b.thumb > 0 && <img src={thumbUrl(b, dark)} alt="" loading="lazy" />}</span>
            <span className="text">
              <b>{b.pinned && <Icon name="pin" size={13} className="pinned" />}{title(b.file)}</b>
              <small>{ago(b.updated)}{b.slides > 0 && ` · ${plural(b.slides, "slide", "slides")}`}</small>
            </span>
          </a>
        ))}
        {boards && !list.length && <p className="boards-empty">Nothing found</p>}
      </div>
    </Sidebar>
  );
}
