// Upload manager: a global drop target plus a tray that lives outside the
// view stack, so uploads survive navigation. Large files (≥20 MiB) use R2
// multipart in 10 MiB parts; pause/resume takes effect between parts and
// between attempts (an in-flight part cannot be paused mid-stream).

import { api, ApiError, friendlyMessage } from "./api.js";
import { icon, iconForName } from "./icons.js";
import { el, fmtSize, toast } from "./ui.js";
import { showModal, closeModal } from "./dialogs.js";

const PART_SIZE = 10 * 1024 * 1024;
const MULTIPART_THRESHOLD = 20 * 1024 * 1024;
const MAX_ATTEMPTS = 3;

const uploads = new Map();
let trayList = null;
let trayBadge = null;
let collapseTimer = null;
let getCurrentPath = () => "";
let getExistingNames = () => [];
let onUploadDone = null;

export function initUploads({ currentPathProvider, existingNamesProvider, onDone }) {
  getCurrentPath = currentPathProvider;
  getExistingNames = existingNamesProvider || getExistingNames;
  onUploadDone = onDone;

  trayList = document.getElementById("trayList");
  trayBadge = document.getElementById("trayBadge");
  document.getElementById("trayClose").addEventListener("click", () => toggleTray(false));
  document.getElementById("trayBtn").addEventListener("click", () => toggleTray());

  const fileInput = document.getElementById("fileInput");
  fileInput.addEventListener("change", () => {
    enqueueFiles(fileInput.files);
    fileInput.value = "";
  });

  wireDragAndDrop();
}

export function toggleTray(force) {
  const tray = document.getElementById("tray");
  const show = force !== undefined ? force : tray.classList.contains("hidden");
  tray.classList.toggle("hidden", !show);
}

export function openUploadPicker() {
  const input = document.getElementById("fileInput");
  input.click();
}

export function enqueueFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  const directory = getCurrentPath();

  // Overwrite guard: compare against the current directory listing. The
  // backend PUT silently replaces objects, so duplicates must be surfaced
  // before anything starts.
  const existing = new Set(getExistingNames());
  const duplicates = files.filter((file) => existing.has(file.name));
  if (!duplicates.length) {
    startAll(files, directory);
    return;
  }

  let decided = false;
  showModal({
    title: "覆盖已有文件？",
    danger: true,
    build: (container) => {
      container.append(el("p", "confirm-message",
        `当前目录已有 ${duplicates.length} 个同名文件，上传将覆盖原文件：`));
      const list = el("ul", "dup-list");
      duplicates.slice(0, 6).forEach((file) => list.append(el("li", null, file.name)));
      if (duplicates.length > 6) list.append(el("li", "muted", `…以及另外 ${duplicates.length - 6} 个文件`));
      container.append(list);
    },
    actions: [
      {
        label: "跳过已存在",
        onClick: () => {
          decided = true;
          startAll(files.filter((file) => !existing.has(file.name)), directory, true);
          closeModal();
        },
      },
      {
        label: "覆盖上传",
        kind: "danger",
        onClick: () => {
          decided = true;
          startAll(files, directory);
          closeModal();
        },
      },
    ],
    onClose: () => {
      if (!decided) toast("已取消上传", "info");
    },
  });
}

function startAll(files, directory, skippedSome = false) {
  if (!files.length) {
    toast("没有需要上传的新文件", "info");
    return;
  }
  for (const file of files) startUpload(file, directory);
  updateBadge();
  toggleTray(true);
  if (files.length > 1 || skippedSome) {
    toast(`开始上传 ${files.length} 个文件到 ${directory ? "/" + directory : "根目录"}${skippedSome ? "（已跳过同名文件）" : ""}`);
  }
}

function startUpload(file, directory) {
  const record = {
    id: crypto.randomUUID(),
    file,
    target: (directory ? directory + "/" : "") + file.name,
    status: "uploading", // uploading | paused | done | failed | cancelled
    paused: false,
    cancelled: false,
    running: false,
    xhr: null,
    uploadId: null,
    loadedBase: 0,
    partLabel: "",
    node: null,
    bar: null,
    statusText: null,
    actions: null,
  };
  uploads.set(record.id, record);
  record.node = renderTrayItem(record);
  trayList.prepend(record.node);
  updateBadge();
  void run(record);
}

function renderTrayItem(record) {
  const node = el("div", "tray-item");
  const glyph = el("span", "tray-icon");
  glyph.innerHTML = icon(iconForName(record.file.name), 18);

  const main = el("div", "tray-main");
  const name = el("div", "tray-name", record.file.name);
  name.title = "目标：/" + record.target;
  const bar = el("div", "tray-bar");
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", "100");
  bar.setAttribute("aria-valuenow", "0");
  bar.setAttribute("aria-label", "上传进度：" + record.file.name);
  const fill = el("i");
  bar.append(fill);
  const status = el("div", "tray-status", "准备中…");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  main.append(name, bar, status);

  const actions = el("div", "tray-actions");
  node.append(glyph, main, actions);

  record.bar = fill;
  record.barBox = bar;
  record.statusText = status;
  record.actions = actions;
  renderActions(record);
  return node;
}

// Tray buttons change with status; rebuild on every transition.
function renderActions(record) {
  const actions = record.actions;
  actions.innerHTML = "";
  const add = (glyph, title, handler) => {
    const node = el("button", "icon-btn sm");
    node.innerHTML = icon(glyph, 15);
    node.title = title;
    node.addEventListener("click", handler);
    actions.append(node);
  };

  if (record.status === "uploading") {
    add("clock", "暂停", () => { record.paused = true; });
    add("x", "取消", () => cancelUpload(record));
  } else if (record.status === "paused") {
    add("upload", "继续", () => { record.paused = false; });
    add("x", "取消", () => cancelUpload(record));
  } else if (record.status === "failed" || record.status === "cancelled") {
    add("refresh", "重试", () => void retryUpload(record));
    add("x", "移除", () => removeRecord(record));
  } else if (record.status === "done") {
    add("check", "完成", () => removeRecord(record));
  }
}

function setTrayStatus(record, text, percent) {
  record.statusText.textContent = text;
  if (percent !== undefined) {
    const value = Math.min(100, Math.max(0, Math.round(percent)));
    record.bar.style.width = value + "%";
    record.barBox?.setAttribute("aria-valuenow", String(value));
  }
}

async function waitIfPaused(record) {
  while (record.paused && !record.cancelled) {
    record.status = "paused";
    renderActions(record);
    // Honest hint: pause holds between parts in this page only — progress
    // does not survive a reload, so say so instead of implying a resume
    // queue that does not exist.
    setTrayStatus(record, "已暂停 · 刷新页面后需重新上传", undefined);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (record.cancelled) throw Object.assign(new ApiError("已取消", 0), { cancelled: true });
}

async function run(record) {
  if (record.running) return;
  record.running = true;
  record.status = "uploading";
  renderActions(record);
  try {
    if (record.file.size >= MULTIPART_THRESHOLD) await multipartUpload(record);
    else await simpleUpload(record);
    record.status = "done";
    record.running = false;
    renderActions(record);
    setTrayStatus(record, "完成 · " + fmtSize(record.file.size), 100);
    updateBadge();
    onUploadDone?.();
    setTimeout(() => removeRecord(record), 8000);
  } catch (error) {
    record.running = false;
    if (error.cancelled || record.cancelled) {
      record.status = "cancelled";
      setTrayStatus(record, "已取消", 0);
    } else {
      record.status = "failed";
      setTrayStatus(record, "失败：" + error.message, undefined);
    }
    renderActions(record);
    updateBadge();
  }
}

async function simpleUpload(record) {
  let attempts = 0;
  while (attempts < MAX_ATTEMPTS) {
    await waitIfPaused(record);
    try {
      await xhrUpload(
        api.uploadUrl(record.target),
        "PUT",
        record.file,
        { "Content-Type": record.file.type || "application/octet-stream" },
        (loaded) => setTrayStatus(record, `${fmtSize(loaded)} / ${fmtSize(record.file.size)}`, (loaded / record.file.size) * 100),
        record,
      );
      return;
    } catch (error) {
      if (error.cancelled) throw error;
      attempts += 1;
      if (attempts >= MAX_ATTEMPTS) throw error;
      record.status = "retrying";
      setTrayStatus(record, `失败，重试 ${attempts}/${MAX_ATTEMPTS - 1}…`, undefined);
      await new Promise((resolve) => setTimeout(resolve, 600 * attempts));
    }
  }
}

async function multipartUpload(record) {
  const partCount = Math.ceil(record.file.size / PART_SIZE);
  if (record.uploadId) {
    // A failed earlier attempt must not leave orphaned parts behind.
    api.multipartAbort(record.target, record.uploadId).catch(() => {});
    record.uploadId = null;
  }

  const created = await api.multipartCreate(record.target, record.file.type || "application/octet-stream");
  record.uploadId = created.uploadId;

  const parts = [];
  let completedBytes = 0;
  for (let partNumber = 1; partNumber <= partCount; partNumber += 1) {
    await waitIfPaused(record);
    const start = (partNumber - 1) * PART_SIZE;
    const end = Math.min(start + PART_SIZE, record.file.size);
    let attempt = 0;
    let part = null;
    while (attempt < MAX_ATTEMPTS && !part) {
      await waitIfPaused(record);
      try {
        part = await xhrUpload(
          api.multipartPartUrl(record.target, record.uploadId, partNumber),
          "PUT",
          record.file.slice(start, end),
          { "Content-Type": "application/octet-stream" },
          (loaded) => {
            const overall = ((completedBytes + loaded) / record.file.size) * 100;
            setTrayStatus(record, `第 ${partNumber}/${partCount} 片 · ${fmtSize(completedBytes + loaded)} / ${fmtSize(record.file.size)}`, overall);
          },
          record,
        );
      } catch (error) {
        if (error.cancelled) throw error;
        attempt += 1;
        if (attempt >= MAX_ATTEMPTS) throw error;
        setTrayStatus(record, `第 ${partNumber} 片重试 ${attempt}/${MAX_ATTEMPTS - 1}…`, undefined);
        await new Promise((resolve) => setTimeout(resolve, 700 * attempt));
      }
    }
    parts.push({ partNumber: part.partNumber, etag: part.etag });
    completedBytes = end;
  }

  setTrayStatus(record, "合并分片…", 100);
  await waitIfPaused(record);
  await api.multipartComplete(record.target, record.uploadId, parts);
  record.uploadId = null;
}

function cancelUpload(record) {
  record.cancelled = true;
  record.paused = false;
  record.xhr?.abort();
  if (record.uploadId) {
    api.multipartAbort(record.target, record.uploadId).catch(() => {});
    record.uploadId = null;
  }
  if (!record.running) {
    record.status = "cancelled";
    renderActions(record);
    setTrayStatus(record, "已取消", 0);
    updateBadge();
  }
}

async function retryUpload(record) {
  if (record.running) return;
  record.cancelled = false;
  record.loadedBase = 0;
  record.partLabel = "";
  record.bar.style.width = "0%";
  await run(record);
}

function removeRecord(record) {
  uploads.delete(record.id);
  record.node?.remove();
  updateBadge();
}

function updateBadge() {
  if (!trayBadge) return;
  const items = [...uploads.values()];
  const active = items.filter((item) => ["uploading", "paused", "retrying"].includes(item.status)).length;
  trayBadge.textContent = String(active);
  trayBadge.classList.toggle("hidden", active === 0);
  // Auto-collapse once everything finished cleanly; keep the tray open when
  // anything failed or was cancelled so the retry/removal buttons stay visible.
  clearTimeout(collapseTimer);
  if (active === 0 && items.length && items.every((item) => item.status === "done")) {
    collapseTimer = setTimeout(() => toggleTray(false), 2500);
  }
}

function wireDragAndDrop() {
  const overlay = document.getElementById("dropOverlay");
  let depth = 0;
  const hasFiles = (event) => event.dataTransfer && [...event.dataTransfer.types].includes("Files");

  document.addEventListener("dragenter", (event) => {
    if (!hasFiles(event)) return;
    depth += 1;
    overlay.classList.remove("hidden");
  });
  document.addEventListener("dragover", (event) => {
    if (hasFiles(event)) event.preventDefault();
  });
  document.addEventListener("dragleave", (event) => {
    if (!hasFiles(event)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) overlay.classList.add("hidden");
  });
  document.addEventListener("drop", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    depth = 0;
    overlay.classList.add("hidden");
    enqueueFiles(event.dataTransfer.files);
  });
}

// ---- XHR plumbing: progress + abort, unlike fetch ---------------------------

function xhrUpload(url, method, body, headers, onProgress, record) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    record.xhr = xhr;
    xhr.open(method, url);
    Object.entries(headers || {}).forEach(([key, value]) => xhr.setRequestHeader(key, value));
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded, event.total);
    };
    xhr.onload = () => {
      record.xhr = null;
      if (xhr.status >= 200 && xhr.status < 300) {
        let data = null;
        try { data = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch { /* non-JSON */ }
        resolve(data);
      } else {
        const statusText = { 404: "文件或文件夹不存在", 409: "操作冲突：目标已存在或状态不允许", 413: "文件过大" }[xhr.status];
        reject(new ApiError(statusText || friendlyMessage("HTTP " + xhr.status), xhr.status, xhr.status === 401));
      }
    };
    xhr.onerror = () => { record.xhr = null; reject(new ApiError("网络错误", 0)); };
    xhr.onabort = () => { record.xhr = null; reject(Object.assign(new ApiError("已取消", 0), { cancelled: true })); };
    xhr.send(body);
  });
}
