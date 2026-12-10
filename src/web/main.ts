// Browser editor: CodeMirror 6 bound to a Y.Text through y-codemirror.next, synced by CollabProvider.
import { basicSetup, EditorView } from "codemirror";
import { Compartment, EditorState } from "@codemirror/state";
import { yCollab } from "y-codemirror.next";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { CollabProvider } from "../client/provider.js";
import { ROLE_EDITOR } from "../protocol.js";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const COLORS = ["#ffb4a2", "#b5e48c", "#a0c4ff", "#ffd6a5", "#cdb4db", "#9bf6ff", "#fdffb6", "#ffc6ff"];
const store = (k: string, v?: string) => { try { if (v !== undefined) localStorage.setItem(k, v); return localStorage.getItem(k); } catch { return null; } };

const uid = store("collab.uid") ?? `u-${Math.random().toString(36).slice(2, 10)}`;
store("collab.uid", uid);
const nameInput = $<HTMLInputElement>("name");
nameInput.value = store("collab.name") ?? `guest-${uid.slice(2, 6)}`;

async function api(path: string, body?: unknown, token?: string) {
  const r = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json();
}
const getToken = async (): Promise<string> => (await api("/auth/dev-token", { sub: uid, name: nameInput.value || uid })).token;

async function main() {
  let docId = location.hash.slice(1);
  if (!docId) {
    const d = await api("/docs", { title: "Untitled", linkAccess: "edit" }, await getToken());
    docId = d.id;
    location.hash = docId;
  }
  const doc = new Y.Doc();
  const ytext = doc.getText("t");
  const awareness = new Awareness(doc);
  const color = COLORS[doc.clientID % COLORS.length];
  const setUser = () => awareness.setLocalStateField("user", { name: nameInput.value || uid, color, colorLight: color + "55" });
  setUser();

  const readOnly = new Compartment();
  const view = new EditorView({
    state: EditorState.create({ doc: ytext.toString(), extensions: [basicSetup, EditorView.lineWrapping, yCollab(ytext, awareness), readOnly.of([])] }),
    parent: $("editor"),
  });

  const provider = new CollabProvider({
    url: `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`,
    docId, doc, awareness, tokenProvider: getToken, tokenInQuery: true,
  });
  const status = $("status");
  provider.on("status", (s: string) => { status.textContent = s; status.dataset.state = s; });
  provider.on("pending", (n: number) => { $("unsaved").textContent = n ? `${n} unsaved` : ""; });
  provider.on("hello", (h: { role: number }) => {
    view.dispatch({ effects: readOnly.reconfigure(h.role === ROLE_EDITOR ? [] : [EditorState.readOnly.of(true), EditorView.editable.of(false)]) });
  });
  provider.on("close", (code: number) => {
    $("error").textContent = code === 4403 ? "No access to this document." : code === 4404 ? "Document not found." : "";
  });
  provider.connect();

  const renderUsers = () => {
    const box = $("users");
    box.replaceChildren();
    for (const [id, s] of awareness.getStates()) {
      const u = (s as { user?: { name: string; color: string } }).user;
      if (!u) continue;
      const el = document.createElement("span");
      el.className = "user";
      el.style.background = u.color;
      el.textContent = id === doc.clientID ? `${u.name} (you)` : u.name;
      box.append(el);
    }
  };
  awareness.on("change", renderUsers);
  renderUsers();

  nameInput.addEventListener("change", () => { store("collab.name", nameInput.value); setUser(); });
  $("new").addEventListener("click", async () => {
    const d = await api("/docs", { title: "Untitled", linkAccess: "edit" }, await getToken());
    location.hash = d.id;
    location.reload();
  });
  window.addEventListener("hashchange", () => location.reload());
  (window as unknown as { __collab: unknown }).__collab = { doc, provider, awareness }; // handle for the browser smoke test
}
main().catch((e) => { $("error").textContent = String(e); });
