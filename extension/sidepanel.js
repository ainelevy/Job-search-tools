import * as pdfjsLib from "./lib/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL(
  "lib/pdf.worker.min.mjs",
);

const STORAGE_KEY = "clientFolder";
const HANDLE_KEY = "dirHandle";
const SUPPORTED_EXT = new Set(["pdf", "docx", "txt", "md", "rtf"]);
const SKIP_DIRS = new Set([
  ".git",
  ".svn",
  ".hg",
  ".cache",
  ".idea",
  ".vscode",
  ".next",
  ".nuxt",
  "node_modules",
  "venv",
  ".venv",
  "__pycache__",
  "target",
  "dist",
  "build",
  "Library",
  "$RECYCLE.BIN",
  "System Volume Information",
]);
const MAX_FILES = 500;
const MAX_DEPTH = 8;
const MAX_SNIPPETS_PER_FILE = 3;
const SNIPPET_BEFORE = 40;
const SNIPPET_AFTER = 60;

const els = {
  folderName: document.getElementById("folder-name"),
  fileCount: document.getElementById("file-count"),
  loadBtn: document.getElementById("load-folder"),
  refreshBtn: document.getElementById("refresh-folder"),
  reconnectBtn: document.getElementById("reconnect-folder"),
  clearBtn: document.getElementById("clear-folder"),
  search: document.getElementById("search"),
  status: document.getElementById("status"),
  fileList: document.getElementById("file-list"),
  fileView: document.getElementById("file-view"),
  searchResults: document.getElementById("search-results"),
  backBtn: document.getElementById("back"),
  copyAllBtn: document.getElementById("copy-all"),
  currentFileName: document.getElementById("current-file-name"),
  fileContent: document.getElementById("file-content"),
};

let state = { folderName: null, files: [] };
let dirHandle = null;
let needsReconnect = false;

init();

async function init() {
  wireEvents();
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  if (stored[STORAGE_KEY]) {
    state = stored[STORAGE_KEY];
    render();
  } else {
    renderEmpty();
  }
  try {
    dirHandle = await idbGet(HANDLE_KEY);
    if (dirHandle) {
      const perm = await dirHandle.queryPermission({ mode: "read" });
      if (perm === "granted") {
        showRefresh();
      } else {
        needsReconnect = true;
        showReconnect();
      }
    }
  } catch (err) {
    console.warn("Could not restore directory handle", err);
  }
}

function wireEvents() {
  els.loadBtn.addEventListener("click", pickFolder);
  els.refreshBtn.addEventListener("click", refreshFolder);
  els.reconnectBtn.addEventListener("click", reconnectFolder);
  els.clearBtn.addEventListener("click", clearFolder);
  els.backBtn.addEventListener("click", () => {
    els.search.value = "";
    showList();
  });
  els.copyAllBtn.addEventListener("click", copyAll);
  els.search.addEventListener("input", scheduleSearch);
  els.fileList.addEventListener("click", handleFileClick);
  els.searchResults.addEventListener("click", handleResultClick);
}

async function pickFolder() {
  if (!window.showDirectoryPicker) {
    setStatus(
      "This browser doesn't support the directory picker. Use Chrome 86+.",
    );
    return;
  }
  let handle;
  try {
    handle = await window.showDirectoryPicker({ mode: "read" });
  } catch (err) {
    if (err.name === "AbortError") return;
    setStatus(`Could not open folder: ${err.message}`);
    return;
  }
  dirHandle = handle;
  needsReconnect = false;
  try {
    await idbSet(HANDLE_KEY, handle);
  } catch (err) {
    console.warn("Could not persist directory handle", err);
  }
  await loadFromHandle();
}

async function refreshFolder() {
  if (!dirHandle) return;
  const perm = await dirHandle.queryPermission({ mode: "read" });
  if (perm !== "granted") {
    const req = await dirHandle.requestPermission({ mode: "read" });
    if (req !== "granted") {
      setStatus("Permission denied. Pick the folder again.");
      return;
    }
  }
  await loadFromHandle();
}

async function reconnectFolder() {
  if (!dirHandle) return;
  const req = await dirHandle.requestPermission({ mode: "read" });
  if (req !== "granted") {
    setStatus("Permission not granted. Pick the folder again.");
    return;
  }
  needsReconnect = false;
  els.reconnectBtn.hidden = true;
  showRefresh();
  await loadFromHandle();
}

async function loadFromHandle() {
  setStatus("Scanning folder…");
  const collected = [];
  try {
    await walk(dirHandle, "", 0, collected);
  } catch (err) {
    setStatus(`Error scanning folder: ${err.message}`);
    return;
  }

  if (collected.length === 0) {
    state = { folderName: dirHandle.name, files: [], loadedAt: Date.now() };
    await chrome.storage.local.set({ [STORAGE_KEY]: state });
    setStatus(
      `No supported files in "${dirHandle.name}". Supported: ${[...SUPPORTED_EXT].join(", ")}.`,
    );
    render();
    return;
  }

  collected.sort((a, b) => a.path.localeCompare(b.path));
  const parsed = [];
  for (let i = 0; i < collected.length; i++) {
    const entry = collected[i];
    setStatus(`Parsing ${i + 1} / ${collected.length}: ${entry.name}`);
    try {
      const file = await entry.handle.getFile();
      const text = await parseFile(file, entry.ext);
      parsed.push({
        name: entry.name,
        path: entry.path,
        ext: entry.ext,
        size: file.size,
        text: text || "",
      });
    } catch (err) {
      parsed.push({
        name: entry.name,
        path: entry.path,
        ext: entry.ext,
        size: 0,
        text: "",
        error: err && err.message ? err.message : String(err),
      });
    }
  }

  state = {
    folderName: dirHandle.name,
    files: parsed,
    loadedAt: Date.now(),
  };
  try {
    await chrome.storage.local.set({ [STORAGE_KEY]: state });
  } catch (err) {
    setStatus(
      `Could not save: ${err.message}. Folder loaded for this session only.`,
    );
  }
  setStatus("");
  render();
  showRefresh();
}

async function walk(handle, path, depth, out) {
  if (depth > MAX_DEPTH) return;
  if (out.length >= MAX_FILES) return;
  for await (const [name, child] of handle.entries()) {
    if (out.length >= MAX_FILES) {
      setStatus(`Hit ${MAX_FILES} file cap; stopping scan.`);
      return;
    }
    if (name.startsWith(".")) continue;
    if (child.kind === "directory") {
      if (SKIP_DIRS.has(name)) continue;
      await walk(child, path ? `${path}/${name}` : name, depth + 1, out);
      continue;
    }
    const ext = extOf(name);
    if (!SUPPORTED_EXT.has(ext)) continue;
    out.push({
      handle: child,
      name,
      path: path ? `${path}/${name}` : name,
      ext,
    });
  }
}

function extOf(name) {
  const i = name.lastIndexOf(".");
  return i === -1 ? "" : name.slice(i + 1).toLowerCase();
}

async function parseFile(file, ext) {
  if (ext === "pdf") return parsePdf(file);
  if (ext === "docx") return parseDocx(file);
  return file.text();
}

async function parsePdf(file) {
  const buf = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
  const pages = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    pages.push(content.items.map((it) => it.str).join(" "));
  }
  return pages.join("\n\n");
}

async function parseDocx(file) {
  const buf = await file.arrayBuffer();
  const result = await window.mammoth.extractRawText({ arrayBuffer: buf });
  return result.value;
}

async function clearFolder() {
  const label = state.folderName || "this folder";
  const ok = confirm(`Clear loaded folder "${label}"?`);
  if (!ok) return;
  await chrome.storage.local.remove(STORAGE_KEY);
  try {
    await idbDel(HANDLE_KEY);
  } catch (err) {
    console.warn("Could not delete stored handle", err);
  }
  dirHandle = null;
  needsReconnect = false;
  state = { folderName: null, files: [] };
  els.search.value = "";
  els.refreshBtn.hidden = true;
  els.reconnectBtn.hidden = true;
  setStatus("");
  renderEmpty();
}

function setStatus(msg) {
  els.status.textContent = msg || "";
}

function showRefresh() {
  els.refreshBtn.hidden = false;
  els.reconnectBtn.hidden = true;
}

function showReconnect() {
  els.reconnectBtn.hidden = false;
  els.refreshBtn.hidden = true;
  setStatus(`"${state.folderName}" needs to be reconnected.`);
}

function renderEmpty() {
  els.folderName.textContent = "No folder loaded";
  els.fileCount.textContent = "";
  els.clearBtn.hidden = true;
  els.refreshBtn.hidden = true;
  els.reconnectBtn.hidden = true;
  els.fileList.innerHTML = `<p class="hint">Click <strong>Load folder</strong> to pick a client's folder. Files (PDF, DOCX, TXT, MD, RTF) are parsed locally and stored only in this Chrome profile. Hidden folders, <code>node_modules</code>, <code>.git</code>, etc. are skipped.</p>`;
  els.fileView.hidden = true;
  els.searchResults.hidden = true;
  els.fileList.hidden = false;
}

function render() {
  els.folderName.textContent = state.folderName || "Folder";
  const n = state.files.length;
  els.fileCount.textContent = `${n} file${n === 1 ? "" : "s"}`;
  els.clearBtn.hidden = false;
  showList();
}

function showList() {
  els.fileView.hidden = true;
  els.searchResults.hidden = true;
  els.fileList.hidden = false;

  if (!state.files.length) {
    els.fileList.innerHTML = `<p class="hint">No supported files in folder.</p>`;
    return;
  }

  els.fileList.innerHTML = state.files
    .map((f, i) => {
      const errMark = f.error
        ? ` <span class="err" title="${escapeAttr(f.error)}">⚠</span>`
        : "";
      return `<button class="file-item" data-index="${i}">
        <span class="file-ext">${escapeHtml(f.ext)}</span>
        <span class="file-name">${escapeHtml(f.path)}${errMark}</span>
      </button>`;
    })
    .join("");
}

function handleFileClick(ev) {
  const item = ev.target.closest(".file-item");
  if (!item) return;
  showFile(Number(item.dataset.index));
}

function showFile(idx, highlight) {
  const f = state.files[idx];
  if (!f) return;
  els.fileList.hidden = true;
  els.searchResults.hidden = true;
  els.fileView.hidden = false;
  els.currentFileName.textContent = f.path;

  const text = f.text || (f.error ? `[Could not parse: ${f.error}]` : "[Empty]");
  if (highlight) {
    els.fileContent.innerHTML = highlightHtml(text, highlight);
    const first = els.fileContent.querySelector("mark");
    if (first) first.scrollIntoView({ block: "center" });
  } else {
    els.fileContent.textContent = text;
    els.fileContent.scrollTop = 0;
  }
}

function highlightHtml(text, needle) {
  const re = new RegExp(escapeRegex(needle), "gi");
  return escapeHtml(text).replace(re, (m) => `<mark>${escapeHtml(m)}</mark>`);
}

function copyAll() {
  const text = els.fileContent.innerText || els.fileContent.textContent;
  navigator.clipboard.writeText(text).then(() => {
    const original = els.copyAllBtn.textContent;
    els.copyAllBtn.textContent = "Copied!";
    setTimeout(() => (els.copyAllBtn.textContent = original), 1200);
  });
}

let searchTimer = null;
function scheduleSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 120);
}

function runSearch() {
  const q = els.search.value.trim();
  if (!q) {
    if (state.files.length) showList();
    else renderEmpty();
    return;
  }
  if (!state.files.length) return;

  const results = [];
  for (let idx = 0; idx < state.files.length; idx++) {
    const f = state.files[idx];
    if (!f.text) continue;
    const matches = findMatches(f.text, q);
    if (matches.length) results.push({ idx, file: f, matches });
  }

  els.fileList.hidden = true;
  els.fileView.hidden = true;
  els.searchResults.hidden = false;

  if (!results.length) {
    els.searchResults.innerHTML = `<p class="hint">No matches for “${escapeHtml(q)}”.</p>`;
    return;
  }

  els.searchResults.innerHTML = results
    .map((r) => {
      const snippets = r.matches
        .map((m) => {
          const before = escapeHtml(m.snippet.slice(0, m.matchStart));
          const hit = escapeHtml(
            m.snippet.slice(m.matchStart, m.matchEnd),
          );
          const after = escapeHtml(m.snippet.slice(m.matchEnd));
          return `<div class="snippet">…${before}<mark>${hit}</mark>${after}…</div>`;
        })
        .join("");
      return `<button class="result" data-index="${r.idx}" data-q="${escapeAttr(q)}">
        <div class="result-file">${escapeHtml(r.file.path)}</div>
        ${snippets}
      </button>`;
    })
    .join("");
}

function findMatches(text, q) {
  const re = new RegExp(escapeRegex(q), "gi");
  const out = [];
  let m;
  while ((m = re.exec(text)) && out.length < MAX_SNIPPETS_PER_FILE) {
    const start = Math.max(0, m.index - SNIPPET_BEFORE);
    const end = Math.min(text.length, m.index + q.length + SNIPPET_AFTER);
    out.push({
      snippet: text.slice(start, end),
      matchStart: m.index - start,
      matchEnd: m.index - start + q.length,
    });
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  return out;
}

function handleResultClick(ev) {
  const btn = ev.target.closest(".result");
  if (!btn) return;
  showFile(Number(btn.dataset.index), btn.dataset.q);
}

function escapeHtml(s) {
  return String(s).replace(
    /[&<>]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c],
  );
}

function escapeAttr(s) {
  return String(s).replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
  );
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const DB_NAME = "client-folder-db";
const DB_STORE = "handles";

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, "readonly");
    const req = tx.objectStore(DB_STORE).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, "readwrite");
    tx.objectStore(DB_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbDel(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, "readwrite");
    tx.objectStore(DB_STORE).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
