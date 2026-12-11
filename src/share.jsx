// Окна в стиле списка досок: общая рамка Dialog и «Доступ по ссылке» (включить, выбрать права,
// сменить или закрыть ссылку). ShareDialog открывается и из списка досок, и из меню редактора.
import { useEffect, useRef, useState } from "react";
import "./ui.css";
import { Icon } from "./icons.jsx";

const api = (file, method = "GET", body) =>
  fetch(`/api/shares?file=${encodeURIComponent(file)}`, { method, body: body && JSON.stringify(body) })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.statusText))));

export const shareUrl = (token) => `${location.origin}/s/${token}`;

export function Dialog({ onClose, label, wide, children }) {
  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="ui backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`dialog${wide ? " wide" : ""}`} role="dialog" aria-modal="true" aria-label={label}>
        {children}
        <button className="btn btn-ghost icon-btn close" onClick={onClose} aria-label="Close"><Icon name="x" /></button>
      </div>
    </div>
  );
}

// Окно «Новая доска»; пустое имя можно — сервер назовёт доску «Без названия <дата>».
export function NameDialog({ title: heading, action, initial, onSubmit, onClose }) {
  const [name, setName] = useState(initial);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    try { await onSubmit(name.trim()); } catch (err) { setError(err.message); setBusy(false); }
  };
  return (
    <Dialog onClose={onClose} label={heading}>
      <form onSubmit={submit}>
        <h2>{heading}</h2>
        <label className="field" htmlFor="board-name" style={{ marginTop: 16 }}>Name</label>
        <input id="board-name" className="input" autoFocus value={name} placeholder="Untitled"
          onFocus={(e) => e.target.select()} onChange={(e) => { setName(e.target.value); setError(""); }} />
        {error && <div className="error">{error[0].toUpperCase() + error.slice(1)}</div>}
        <div className="buttons">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy}>{action}</button>
        </div>
      </form>
    </Dialog>
  );
}

// Имя доски, которое правят прямо на месте (карточка, шапка редактора): Enter или уход из поля —
// сохранить, Esc — отменить. onDone(новый файл или null).
export function InlineName({ file, onDone, onError, className = "" }) {
  const initial = file.replace(/\.excalidraw$/, "");
  const [name, setName] = useState(initial);
  const done = useRef(false);
  const save = async () => {
    if (done.current) return;
    done.current = true;
    if (!name.trim() || name.trim() === initial) return onDone(null);
    const r = await fetch(`/api/boards?file=${encodeURIComponent(file)}`, { method: "PATCH", body: JSON.stringify({ name: name.trim() }) });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) onError?.(out.error ? out.error[0].toUpperCase() + out.error.slice(1) : "Could not rename");
    onDone(r.ok ? out.file : null);
  };
  return (
    <input className={`inline-name ${className}`} autoFocus value={name} aria-label="Board name"
      onFocus={(e) => e.target.select()} onChange={(e) => setName(e.target.value)} onBlur={save}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.target.blur();
        if (e.key === "Escape") { done.current = true; onDone(null); }
        e.stopPropagation();
      }} />
  );
}

export function ShareDialog({ file, onClose, username, onUsernameChange, onUsernameBlur }) {
  const [link, setLink] = useState(); // undefined — грузится, null — доступа по ссылке нет
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [renewing, setRenewing] = useState(false); // спрашиваем, точно ли менять ссылку

  useEffect(() => { api(file).then(setLink, () => setLink(null)); }, [file]);

  const run = (method, body) => async () => {
    setBusy(true);
    setCopied(false);
    setRenewing(false);
    try { setLink(await api(file, method, body)); } catch (e) { alert(`Failed: ${e.message}`); }
    setBusy(false);
  };
  const copy = async () => {
    await navigator.clipboard.writeText(shareUrl(link.token));
    setCopied(true);
  };

  return (
    <Dialog onClose={onClose} label="Share" wide>
      <h2>Share</h2>
      <p style={{ marginBottom: 4 }}>«{file.replace(/\.excalidraw$/, "")}»</p>
      {link !== undefined && (
        <>
          <div className="share-row">
            <div>
              <b>Share by link</b>
              <small>{link ? "Anyone with the link can open this board without the password" : "Only you can see this board now"}</small>
            </div>
            <button className="toggle" role="switch" aria-checked={!!link} aria-label="Share by link" disabled={busy}
              onClick={link ? run("DELETE") : run("POST", { mode: "view" })} />
          </div>
          {link && (
            <>
              <div className="link-box">
                <span className="link-text" title={shareUrl(link.token)}>{shareUrl(link.token)}</span>
                <button className="btn btn-ghost icon-btn" onClick={copy} title={copied ? "Copied" : "Copy link"} aria-label="Copy link">
                  <Icon name={copied ? "check" : "copy"} size={17} />
                </button>
              </div>
              {copied && <div className="copied" role="status"><Icon name="check" size={15} />Link copied</div>}
              {renewing && (
                <div className="renew">
                  <span>Create a new link? The old one stops working.</span>
                  <button className="btn btn-ghost" onClick={() => setRenewing(false)}>Cancel</button>
                  <button className="btn btn-danger" disabled={busy} onClick={run("POST", { renew: true })}>Create</button>
                </div>
              )}
              <div className="share-row mode-row" style={{ borderTop: 0, paddingTop: 0 }}>
                <b>People with the link can</b>
                <div className="seg" role="group" aria-label="Link access">
                  {[["view", "eye", "View"], ["edit", "pencil", "Edit"]].map(([m, icon, label]) => (
                    <button key={m} aria-pressed={link.mode === m} disabled={busy} onClick={run("POST", { mode: m })}>
                      <Icon name={icon} size={15} />{label}
                    </button>
                  ))}
                </div>
              </div>
              {!renewing && (
                <div className="share-row renew-row">
                  <div>
                    <b>Create a new link</b>
                    <small>The old one stops working at once, even in open tabs</small>
                  </div>
                  <button className="btn btn-secondary" onClick={() => setRenewing(true)} disabled={busy}><Icon name="renew" size={16} />Create</button>
                </div>
              )}
            </>
          )}
          {onUsernameChange && (
            <div className="share-row share-name">
              <label htmlFor="share-username">Your name</label>
              <input id="share-username" className="input" value={username} maxLength={40} placeholder="Your name"
                onChange={(e) => onUsernameChange(e.target.value)} onBlur={onUsernameBlur} />
            </div>
          )}
          {link && <div className="hint">The link does not show other boards or the board list.</div>}
        </>
      )}
    </Dialog>
  );
}
