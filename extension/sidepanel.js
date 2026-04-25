import * as pdfjsLib from "./lib/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL(
  "lib/pdf.worker.min.mjs",
);

const STORAGE_KEY = "clientFolder";
const SUPPORTED_EXT = new Set(["pdf", "docx", "txt", "md", "rtf"]);
const MAX_SNIPPETS_PER_FILE = 3;
const SNIPPET_BEFORE = 40;
const SNIPPET_AFTER = 60;

const els = {
  folderName: document.getElementById("folder-name"),
  fileCount: document.getElementById("file-count"),
  loadBtn: document.getElementById("load-folder"),
  clearBtn: document.getElementById("clear-folder"),
  folderInput: document.getElementById("folder-input"),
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

init();

async function init() {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  if (stored[STORAGE_KEY]) {
    state = stored[STORAGE_KEY];
    render();
  } else {
    renderEmpty();
  }
  wireEvents();
}

function wireEvents() {
  els.loadBtn.addEventListener("click", () => els.folderInput.click());
  els.folderInput.addEventListener("change", handleFolderPicked);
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

async function handleFolderPicked(ev) {
  const fileList = Array.from(ev.target.files);
  els.folderInput.value = "";
  if (!fileList.length) return;

  const folderName =
    (fileList[0].webkitRelativePath || fileList[0].name).split("/")[0] ||
    "Client folder";

  const supported = fileList.filter((f) => {
    if (f.name.startsWith(".")) return false;
    const ext = extOf(f.name);
    return SUPPORTED_EXT.has(ext);
  });

  if (!supported.length) {
    setStatus(
      `No supported files in "${folderName}". Supported: ${[...SUPPORTED_EXT].join(", ")}.`,
    );
    return;
  }

  const parsed = [];
  for (let i = 0; i < supported.length; i++) {
    const file = supported[i];
    setStatus(`Parsing ${i + 1} / ${supported.length}: ${file.name}`);
    const ext = extOf(file.name);
    try {
      const text = await parseFile(file, ext);
      parsed.push({
        name: file.name,
        path: file.webkitRelativePath || file.name,
        ext,
        size: file.size,
        text: text || "",
      });
    } catch (err) {
      parsed.push({
        name: file.name,
        path: file.webkitRelativePath || file.name,
        ext,
        size: file.size,
        text: "",
        error: err && err.message ? err.message : String(err),
      });
    }
  }

  parsed.sort((a, b) => a.path.localeCompare(b.path));
  state = { folderName, files: parsed, loadedAt: Date.now() };

  try {
    await chrome.storage.local.set({ [STORAGE_KEY]: state });
  } catch (err) {
    setStatus(`Could not save: ${err.message}. Folder loaded for this session only.`);
  }

  setStatus("");
  render();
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
  const ok = confirm(`Clear loaded folder "${state.folderName}"?`);
  if (!ok) return;
  await chrome.storage.local.remove(STORAGE_KEY);
  state = { folderName: null, files: [] };
  els.search.value = "";
  setStatus("");
  renderEmpty();
}

function setStatus(msg) {
  els.status.textContent = msg || "";
}

function renderEmpty() {
  els.folderName.textContent = "No folder loaded";
  els.fileCount.textContent = "";
  els.clearBtn.hidden = true;
  els.fileList.innerHTML = `<p class="hint">Click <strong>Load folder</strong> to pick a client's folder. Files (PDF, DOCX, TXT, MD, RTF) are parsed locally and stored only in this Chrome profile.</p>`;
  els.fileView.hidden = true;
  els.searchResults.hidden = true;
  els.fileList.hidden = false;
}

function render() {
  els.folderName.textContent = state.folderName;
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
