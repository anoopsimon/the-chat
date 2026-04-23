const $ = (id) => document.getElementById(id);
const messagesEl = $("messages");
const emptyStateEl = $("emptyState");
const composerEl = $("composer");
const inputEl = $("messageInput");
const fileInput = $("fileInput");
const attachButton = $("attachButton");
const sendButtonEl = $("sendButton");
const recordButton = $("recordButton");
const starFilterBtn = $("starFilterBtn");
const clearStarsBtn = $("clearStarsBtn");
const clearChatBtn = $("clearChatBtn");
const statusEl = $("status");
const unreadEl = $("unread");
const toastEl = $("toast");
const chatEl = $("chat");

let socket = null;
let socketOpen = false;
let initLoaded = false;
let unreadCount = 0;
let reconnectDelay = 600;
let toastTimer = null;
let recording = false;
let recorder = null;
let stream = null;
let chunks = [];
let recordStart = 0;
let starredOnly = false;
let messages = [];
let actionMenu = null;
let longPressTimer = null;
let longPressTarget = null;
let longPressActive = false;
let ignoreNextClick = false;

const timeFmt = new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit" });
const sortMessages = (a, b) => (b.starred | 0) - (a.starred | 0) || a.id - b.id;
const visibleMessages = () => messages.filter((m) => !starredOnly || m.starred).sort(sortMessages);
const isVideoFile = (file) => file.type.startsWith("video/") || /\.(mp4|mov|m4v|mkv|webm|avi)$/i.test(file.name || "");
const formatBytes = (bytes) => {
  if (bytes == null) return "";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
};

function escapeUrl(url) {
  const trimmed = url.replace(/[),.;!?]+$/g, "");
  return {
    text: trimmed,
    href: /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`,
    tail: url.slice(trimmed.length),
  };
}

function renderLinkedText(parent, text) {
  const re = /((?:https?:\/\/|www\.)[^\s<]+)/gi;
  let last = 0;
  let match;
  while ((match = re.exec(text))) {
    if (match.index > last) parent.append(document.createTextNode(text.slice(last, match.index)));
    const link = escapeUrl(match[0]);
    const a = document.createElement("a");
    a.href = link.href;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = link.text;
    parent.append(a);
    if (link.tail) parent.append(document.createTextNode(link.tail));
    last = match.index + match[0].length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

function ensureMenu() {
  if (actionMenu) return actionMenu;
  actionMenu = document.createElement("div");
  actionMenu.className = "action-menu hidden";
  document.body.append(actionMenu);
  return actionMenu;
}

function hideMenu() {
  if (actionMenu) actionMenu.classList.add("hidden");
  longPressTarget = null;
  longPressActive = false;
  clearTimeout(longPressTimer);
  longPressTimer = null;
}

function showMenu(message, x, y) {
  const menu = ensureMenu();
  menu.replaceChildren();
  const maskBtn = document.createElement("button");
  maskBtn.type = "button";
  maskBtn.textContent = message.masked ? "Unmask" : "Mask";
  maskBtn.addEventListener("click", () => {
    toggleMask(message.id, !message.masked);
    hideMenu();
  });
  menu.append(maskBtn);
  menu.style.left = `${Math.min(x, window.innerWidth - 140)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - 80)}px`;
  menu.classList.remove("hidden");
  longPressActive = true;
  ignoreNextClick = true;
  setTimeout(() => {
    ignoreNextClick = false;
  }, 350);
}

function isMenuTarget(target) {
  return !!target.closest(".bubble") && !target.closest(".star-btn, .delete-btn, .file-link, .voice-player, .action-menu");
}

function messageFromBubble(bubble) {
  return messages.find((m) => String(m.id) === String(bubble.dataset.id));
}

function syncButtons() {
  starFilterBtn.setAttribute("aria-pressed", String(starredOnly));
  starFilterBtn.textContent = starredOnly ? "Starred only: on" : "Starred only";
  recordButton.classList.toggle("recording", recording);
  recordButton.textContent = recording ? "Stop" : "Rec";
  recordButton.setAttribute("aria-pressed", String(recording));
  sendButtonEl.disabled = recording || !socketOpen;
}

function setStatus(label, live) {
  statusEl.textContent = label;
  statusEl.style.color = live ? "var(--accent)" : "var(--muted)";
  syncButtons();
}

function showToast(text) {
  toastEl.textContent = text;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), 1200);
}

function formatTime(timestamp) {
  return timeFmt.format(new Date(timestamp));
}

function scrollToBottom() {
  requestAnimationFrame(() => chatEl.scrollTo({ top: chatEl.scrollHeight, behavior: "smooth" }));
}

function autosize() {
  inputEl.style.height = "auto";
  inputEl.style.height = `${Math.min(inputEl.scrollHeight, 160)}px`;
}

function emptyText() {
  return starredOnly ? "No starred notes yet." : "No messages yet. Send one from any device.";
}

function updateEmptyState() {
  const list = visibleMessages();
  emptyStateEl.textContent = emptyText();
  emptyStateEl.classList.toggle("hidden", list.length !== 0);
}

function bubble(message) {
  const el = document.createElement("article");
  el.className = `bubble${message.starred ? " starred" : ""}`;
  el.tabIndex = 0;
  el.dataset.id = message.id;
  el.dataset.kind = message.kind || "text";
  el.dataset.masked = message.masked ? "1" : "0";
  el.dataset.text = message.text || "";

  const row = document.createElement("div");
  row.className = "bubble-row";

  const body = document.createElement("div");
  body.className = "bubble-body";

  if (message.masked) {
    const smoke = document.createElement("div");
    smoke.className = "masked-shell";
    smoke.innerHTML = `
      <div class="masked-label">Masked</div>
      <div class="smoke smoke-a"></div>
      <div class="smoke smoke-b"></div>
      <div class="smoke smoke-c"></div>
    `;
    body.append(smoke);
  } else if ((message.kind || "text") === "voice") {
    const label = document.createElement("div");
    label.className = "voice-label";
    label.textContent = "Voice clip";
    const audio = document.createElement("audio");
    audio.className = "voice-player";
    audio.controls = true;
    audio.preload = "none";
    audio.src = message.audio_url;
    body.append(label, audio);
  } else if ((message.kind || "text") === "file") {
    el.dataset.url = message.file_url;
    const card = document.createElement("div");
    card.className = "file-card";
    const name = document.createElement("div");
    name.className = "file-name";
    name.textContent = message.filename || "Attachment";
    const meta = document.createElement("div");
    meta.className = "file-meta";
    meta.textContent = [message.mime_type || "file", formatBytes(message.size_bytes)].filter(Boolean).join(" · ");
    const link = document.createElement("a");
    link.className = "file-link";
    link.href = message.file_url;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = "Open";
    card.append(name, meta, link);
    body.append(card);
  } else {
    const text = document.createElement("div");
    text.className = "bubble-text";
    renderLinkedText(text, message.text || "");
    body.append(text);
  }

  const star = document.createElement("button");
  star.className = "star-btn";
  star.type = "button";
  star.textContent = message.starred ? "★" : "☆";
  star.setAttribute("aria-pressed", message.starred ? "true" : "false");
  star.setAttribute("aria-label", message.starred ? "Unstar note" : "Star note");

  const del = document.createElement("button");
  del.className = "delete-btn";
  del.type = "button";
  del.textContent = "×";
  del.setAttribute("aria-label", "Delete message");

  const time = document.createElement("div");
  time.className = "bubble-time";
  time.textContent = formatTime(message.timestamp);

  row.append(body, star, del);
  el.append(row, time);
  return el;
}

function drawMessages() {
  const list = visibleMessages();
  messagesEl.replaceChildren(...list.map(bubble));
  updateEmptyState();
  scrollToBottom();
}

function renderMessages(list) {
  messages = list.slice().sort(sortMessages);
  initLoaded = true;
  drawMessages();
}

function insertBubble(message) {
  const list = visibleMessages();
  const idx = list.findIndex((m) => m.id === message.id);
  if (idx < 0) return;
  const node = bubble(message);
  const next = list[idx + 1];
  if (!next) {
    messagesEl.appendChild(node);
    return;
  }
  const ref = messagesEl.querySelector(`[data-id="${next.id}"]`);
  if (ref) messagesEl.insertBefore(node, ref);
  else messagesEl.appendChild(node);
}

function upsertMessage(message, incremental = false) {
  const idx = messages.findIndex((m) => m.id === message.id);
  if (idx >= 0) messages[idx] = message;
  else messages.push(message);
  messages.sort(sortMessages);
  if (!initLoaded) return;
  if (incremental && (!starredOnly || message.starred)) insertBubble(message);
  else drawMessages();
}

function removeMessage(id) {
  messages = messages.filter((m) => m.id !== id);
  if (!initLoaded) return;
  drawMessages();
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const t = document.createElement("textarea");
    t.value = text;
    t.readOnly = true;
    t.style.position = "fixed";
    t.style.left = "-9999px";
    document.body.appendChild(t);
    t.select();
    document.execCommand("copy");
    t.remove();
  }
  showToast("Copied");
}

function toggleStar(id, starred) {
  if (!socketOpen || socket.readyState !== WebSocket.OPEN) {
    showToast("Offline");
    return;
  }
  socket.send(`42${JSON.stringify(["toggle_star", { id, starred }])}`);
}

function toggleMask(id, masked) {
  if (!socketOpen || socket.readyState !== WebSocket.OPEN) {
    showToast("Offline");
    return;
  }
  socket.send(`42${JSON.stringify(["toggle_mask", { id, masked }])}`);
}

async function deleteMessage(id) {
  if (!confirm("Delete this message?")) return;
  try {
    const res = await fetch(`/messages/${id}`, { method: "DELETE" });
    if (!res.ok) throw new Error();
    removeMessage(id);
  } catch {
    showToast("Delete failed");
  }
}

async function clearStars() {
  try {
    const res = await fetch("/stars/clear", { method: "POST" });
    if (!res.ok) throw new Error();
    renderMessages(await res.json());
    showToast("Stars cleared");
  } catch {
    showToast("Clear failed");
  }
}

async function clearChat() {
  if (!confirm("Clear the whole chat?")) return;
  try {
    const res = await fetch("/chat/clear", { method: "POST" });
    if (!res.ok) throw new Error();
    renderMessages(await res.json());
    showToast("Chat cleared");
  } catch {
    showToast("Clear failed");
  }
}

async function uploadAttachment(file) {
  if (isVideoFile(file)) {
    showToast("Video not supported");
    return;
  }
  const fd = new FormData();
  fd.append("file", file, file.name);
  showToast("Uploading");
  try {
    const res = await fetch("/attachment", { method: "POST", body: fd });
    if (!res.ok) throw new Error();
    upsertMessage(await res.json(), true);
    showToast("File sent");
  } catch {
    showToast("Upload failed");
  }
}

function startRecording() {
  if (recording) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    showToast("Recording unsupported");
    return;
  }
  navigator.mediaDevices
    .getUserMedia({ audio: true })
    .then((s) => {
      stream = s;
      chunks = [];
      recordStart = Date.now();
      recorder = new MediaRecorder(s);
      recorder.ondataavailable = (e) => {
        if (e.data.size) chunks.push(e.data);
      };
      recorder.onstop = uploadVoice;
      recorder.start();
      recording = true;
      syncButtons();
      showToast("Recording");
    })
    .catch(() => showToast("Mic blocked"));
}

function stopRecording() {
  if (!recording) return;
  recording = false;
  syncButtons();
  if (recorder && recorder.state !== "inactive") recorder.stop();
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
}

async function uploadVoice() {
  const blob = new Blob(chunks, { type: recorder?.mimeType || "audio/webm" });
  chunks = [];
  recorder = null;
  if (!blob.size) {
    showToast("Empty clip");
    return;
  }
  const fd = new FormData();
  fd.append("clip", blob, "voice.webm");
  fd.append("duration_ms", String(Date.now() - recordStart));
  try {
    const res = await fetch("/voice", { method: "POST", body: fd });
    if (!res.ok) throw new Error();
    showToast("Voice sent");
  } catch {
    showToast("Upload failed");
  }
}

function connect() {
  setStatus("Connecting", false);
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  socket = new WebSocket(`${scheme}://${location.host}/socket.io/?EIO=4&transport=websocket`);
  socket.onopen = () => {
    reconnectDelay = 600;
  };
  socket.onmessage = (e) => {
    const p = e.data;
    if (p[0] === "0") {
      socket.send("40");
      return;
    }
    if (p.startsWith("40")) {
      socketOpen = true;
      setStatus("Live", true);
      return;
    }
    if (p === "2") {
      socket.send("3");
      return;
    }
    if (p.startsWith("42")) {
      const [name, payload] = JSON.parse(p.slice(2));
      if (name === "messages") renderMessages(payload);
      else if (name === "new_message") upsertMessage(payload, true);
      else if (name === "message_updated") upsertMessage(payload, false);
      else if (name === "message_deleted") removeMessage(payload.id);
    }
  };
  socket.onerror = () => {
    socketOpen = false;
    setStatus("Offline", false);
  };
  socket.onclose = () => {
    socketOpen = false;
    setStatus("Reconnecting", false);
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 1.7, 5000);
  };
}

function sendMessage(text) {
  if (!socketOpen || socket.readyState !== WebSocket.OPEN) {
    showToast("Offline");
    return;
  }
  socket.send(`42${JSON.stringify(["send_message", { text }])}`);
}

composerEl.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = inputEl.value;
  if (!text.trim() || recording) return;
  sendMessage(text);
  inputEl.value = "";
  autosize();
  inputEl.focus();
});

inputEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    composerEl.requestSubmit();
  }
});
inputEl.addEventListener("input", autosize);

recordButton.addEventListener("click", () => (recording ? stopRecording() : startRecording()));
attachButton.addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0];
  fileInput.value = "";
  if (file) uploadAttachment(file);
});
starFilterBtn.addEventListener("click", () => {
  starredOnly = !starredOnly;
  syncButtons();
  drawMessages();
});
clearStarsBtn.addEventListener("click", clearStars);
clearChatBtn.addEventListener("click", clearChat);

messagesEl.addEventListener("pointerdown", (e) => {
  const bubbleEl = e.target.closest(".bubble");
  if (!bubbleEl || !isMenuTarget(e.target) || e.pointerType === "mouse") return;
  clearTimeout(longPressTimer);
  longPressTarget = bubbleEl;
  longPressActive = false;
  const x = e.clientX;
  const y = e.clientY;
  longPressTimer = setTimeout(() => {
    const message = messageFromBubble(longPressTarget);
    if (message) showMenu(message, x, y);
  }, 550);
});

messagesEl.addEventListener("pointerup", () => {
  if (!longPressActive) hideMenu();
  clearTimeout(longPressTimer);
  longPressTimer = null;
});
messagesEl.addEventListener("pointercancel", hideMenu);
messagesEl.addEventListener("pointermove", (e) => {
  if (!longPressTimer || !longPressTarget) return;
  const rect = longPressTarget.getBoundingClientRect();
  if (e.clientX < rect.left - 12 || e.clientX > rect.right + 12 || e.clientY < rect.top - 12 || e.clientY > rect.bottom + 12) hideMenu();
});
messagesEl.addEventListener("contextmenu", (e) => {
  const bubbleEl = e.target.closest(".bubble");
  if (!bubbleEl || !isMenuTarget(e.target)) return;
  e.preventDefault();
  const message = messageFromBubble(bubbleEl);
  if (message) showMenu(message, e.clientX, e.clientY);
});

messagesEl.addEventListener("click", (e) => {
  if (ignoreNextClick) {
    e.preventDefault();
    hideMenu();
    return;
  }
  if (actionMenu && !e.target.closest(".action-menu")) {
    hideMenu();
    return;
  }
  const star = e.target.closest(".star-btn");
  if (star) {
    e.stopPropagation();
    const bubbleEl = star.closest(".bubble");
    toggleStar(Number(bubbleEl.dataset.id), star.textContent !== "★");
    return;
  }
  const del = e.target.closest(".delete-btn");
  if (del) {
    e.stopPropagation();
    const bubbleEl = del.closest(".bubble");
    deleteMessage(Number(bubbleEl.dataset.id));
    return;
  }
  if (e.target.closest(".action-menu")) return;
  const bubbleEl = e.target.closest(".bubble");
  if (!bubbleEl) return;
  if (bubbleEl.dataset.masked === "1") return;
  if (bubbleEl.dataset.kind === "text") {
    if (e.target.closest("a")) return;
    copyText(bubbleEl.dataset.text || "");
  }
  else if (bubbleEl.dataset.kind === "file" && !e.target.closest(".file-link")) window.open(bubbleEl.dataset.url, "_blank", "noopener");
});

messagesEl.addEventListener("keydown", (e) => {
  const bubbleEl = e.target.closest(".bubble");
  if (!bubbleEl || e.target !== bubbleEl) return;
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    if (bubbleEl.dataset.masked === "1") return;
    if (bubbleEl.dataset.kind === "text") copyText(bubbleEl.dataset.text || "");
    else if (bubbleEl.dataset.kind === "file") window.open(bubbleEl.dataset.url, "_blank", "noopener");
  }
});

document.addEventListener("click", (e) => {
  if (actionMenu && !e.target.closest(".action-menu")) hideMenu();
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    unreadCount = 0;
    unreadEl.textContent = "0";
    unreadEl.classList.add("hidden");
  }
});

window.addEventListener("resize", scrollToBottom);

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/service-worker.js").catch(() => {});

autosize();
setStatus("Connecting", false);
connect();
syncButtons();
inputEl.focus();
